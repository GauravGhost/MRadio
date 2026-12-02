import { v4 as uuid } from "uuid";
import { PassThrough } from "stream";
import Throttle from "throttle";
import ffmpeg from "fluent-ffmpeg";
import { spawn } from "child_process";
import { fetchNextTrack } from "../services/nextTrackFetcherService.js";
import logger from "../utils/logger.js";
import { getFfmpegPath, durationFormatter, decodeHtmlEntities } from "../utils/utils.js";
import cacheManager from "./cacheManager.js";
import {
    DEFAULT_QUEUE_SIZE,
    RESUME_MAX_GAP_MS,
    RESUME_MIN_REMAINING_SECONDS,
} from "../utils/constant.js";
import socketManager from "./socketManager.js";
import IcecastStreamer from "./icecastStreamer.js";
import SilenceGenerator from "./silenceGenerator.js";
import SongQueueManager from "../utils/queue/songQueueManager.js";
import playbackStateStore from "./playbackStateStore.js";
import { decideResume, durationToSeconds } from "../utils/resumeDecision.js";

ffmpeg.setFfmpegPath(getFfmpegPath());

// Transitions fire in quick succession and always write live state, so debounce them.
const STATE_WRITE_DEBOUNCE_MS = 500;
// ~2 min of 128 kbps audio. A listener this far behind is gone or stuck: drop it.
const MAX_CLIENT_BUFFER_BYTES = 2 * 1024 * 1024;

// Periodic rewrite keeps savedAt fresh, which bounds the downtime estimate.
const STATE_HEARTBEAT_MS = 60000;

// While stalled on an empty queue, retry filling it this often.
const STALL_RETRY_MS = 30000;

export class Channel {
    constructor(id, name = "Radio Channel", genre = "all") {
        if (!id) throw new Error("A channel id is required");
        this.id = id;
        this.name = name;
        this.genre = genre;
        this.tracks = [];
        this.index = 0;
        this.clients = new Map();
        this.currentTrack = null;
        this.playing = false;
        this.stream = null;
        this.throttle = null;
        this.ffmpegProcess = null;
        this.ffmpegStartedAt = null;
        this.lastFfmpegExit = null;
        this.isDownloading = false;
        this.minQueueSize = DEFAULT_QUEUE_SIZE;
        this.previousTrack = null;
        this.startTime = null;
        this.progressInterval = null;
        this.icecastStreamer = null;
        this.useIcecast = false;
        this.isIdle = false;
        this.idleTimeout = null;
        this.virtualElapsedSeconds = 0;
        this.pendingResumeOffsetSeconds = 0;
        this.persistTimer = null;
        this.stateHeartbeatInterval = null;
        // True when playback stopped only because the queue ran dry (not a user pause).
        // The channel then restarts by itself as soon as a track is buffered.
        this.stalled = false;
        this.stallRetryTimer = null;
    }

    /**
     * Stop playback because there is nothing to play, and keep trying to refill the
     * queue. Without this the channel stays silent until someone restarts the server,
     * even after users add songs.
     */
    stallUntilTracksArrive(reason) {
        this.playing = false;
        if (!this.stalled) {
            logger.warn(`[Channel:${this.id}] Playback stalled (${reason}); will resume when a track is ready`);
        }
        this.stalled = true;
        this.ensureQueueSize();
    }

    /**
     * Start playing again if the channel stalled on an empty queue and a track is now ready.
     */
    resumeIfStalled() {
        if (!this.stalled || this.isTransitioning || this.tracks.length === 0) return;
        this.stalled = false;
        logger.warn(`[Channel:${this.id}] Track ready after stall; resuming playback`);
        this.play(true);
    }

    cancelStall() {
        this.stalled = false;
        if (this.stallRetryTimer) {
            clearTimeout(this.stallRetryTimer);
            this.stallRetryTimer = null;
        }
    }

    scheduleStallRetry() {
        if (!this.stalled || this.stallRetryTimer) return;
        this.stallRetryTimer = setTimeout(() => {
            this.stallRetryTimer = null;
            if (this.stalled) this.ensureQueueSize();
        }, STALL_RETRY_MS);
    }

    consumeResumeOffset() {
        const offset = this.pendingResumeOffsetSeconds || 0;
        this.pendingResumeOffsetSeconds = 0;
        return offset;
    }

    /**
     * Snapshot the session for the next boot.
     */
    persistState() {
        if (this.persistTimer) return;
        this.persistTimer = setTimeout(() => {
            this.persistTimer = null;
            this.writeStateNow();
        }, STATE_WRITE_DEBOUNCE_MS);
    }

    writeStateNow() {
        if (this.persistTimer) {
            clearTimeout(this.persistTimer);
            this.persistTimer = null;
        }

        playbackStateStore.write(this.id, {
            savedAt: Date.now(),
            startTime: this.startTime,
            playing: this.playing,
            index: this.index,
            currentTrack: this.currentTrack,
            tracks: this.tracks,
            previousTrack: this.previousTrack,
        });
    }

    /**
     * Resolve a persisted track back to a playable local file.
     */
    resolveTrack(track) {
        if (!track?.title) return null;

        const playablePath = cacheManager.resolveTrackPath(track);
        return playablePath ? { ...track, url: playablePath } : null;
    }

    /**
     * Every file this channel still needs: the playing track, the queue, and the
     * previous track (for "previous"). The library never deletes these.
     */
    getTrackPathsInUse() {
        return [this.currentTrack, this.previousTrack, ...this.tracks]
            .map((track) => track?.url)
            .filter(Boolean);
    }

    /**
     * Point the track at wherever its file lives now. False if it is gone entirely.
     */
    ensureTrackFile(track) {
        const playablePath = cacheManager.resolveTrackPath(track);
        if (!playablePath) return false;

        if (playablePath !== track.url) {
            logger.info(`[Channel:${this.id}] "${track.title}" moved from ${track.url} to ${playablePath}`);
            track.url = playablePath;
        }
        return true;
    }

    /**
     * Drop the current track because its file no longer exists, and move on, instead of
     * handing FFmpeg a missing path (which fails and restarts the same track).
     */
    async skipUnplayableTrack() {
        const track = this.currentTrack;
        logger.error(`[Channel:${this.id}] File for "${track?.title || 'Unknown'}" is missing (${track?.url}); skipping it`);

        this.consumeResumeOffset();
        const position = this.tracks.indexOf(track);
        if (position !== -1) {
            this.tracks.splice(position, 1);
        }
        this.index = 0;
        this.currentTrack = null;
        this.ensureQueueSize();

        const deadline = Date.now() + 5000;
        while (this.tracks.length === 0 && Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 100));
        }

        if (this.tracks.length > 0) {
            return this.play(true);
        }
        this.stallUntilTracksArrive('no playable track after a missing file');
    }

    buildRestorableTracks(state) {
        const savedTracks = Array.isArray(state.tracks) && state.tracks.length > 0
            ? state.tracks
            : (state.currentTrack ? [state.currentTrack] : []);

        return savedTracks.map((saved) => {
            const track = this.resolveTrack(saved);
            return {
                track: track || saved,
                durationSeconds: durationToSeconds(saved?.duration),
                available: !!track,
            };
        });
    }

    async restoreSession() {
        const state = playbackStateStore.read(this.id);
        if (!state) return false;

        const restorableTracks = this.buildRestorableTracks(state);
        const decision = decideResume(state, {
            now: Date.now(),
            maxGapMs: RESUME_MAX_GAP_MS,
            minRemainingSeconds: RESUME_MIN_REMAINING_SECONDS,
            tracks: restorableTracks,
        });

        if (decision.action !== 'resume') {
            logger.warn(`[Channel:${this.id}] Not resuming previous session (${decision.reason})`);
            return false;
        }

        this.tracks = restorableTracks
            .slice(decision.index)
            .filter((entry) => entry.available)
            .map((entry) => entry.track);
        this.index = 0;
        this.currentTrack = this.tracks[0];
        this.previousTrack = state.previousTrack ? this.resolveTrack(state.previousTrack) : null;
        this.pendingResumeOffsetSeconds = decision.seekSeconds;
        this.playing = true;

        logger.warn(`[Channel:${this.id}] Resuming "${this.currentTrack.title}" at ${decision.seekSeconds}s (skipped ${decision.skipped} track(s) while down)`);

        this.ensureQueueSize();
        return true;
    }

    isStreamAlive() {
        if (!this.playing || this.isIdle) return true;
        return this.isFfmpegRunning() || this.isDrainingFinishedTrack();
    }

    /**
     * FFmpeg transcodes faster than real time, so it exits cleanly while the throttle
     * is still playing out the end of the track. That is healthy, not a dead engine.
     */
    isDrainingFinishedTrack() {
        const throttle = this.throttle;
        return this.ffmpegProcess?.exitCode === 0
            && !!throttle && !throttle.destroyed && !throttle.readableEnded;
    }

    isFfmpegRunning() {
        const proc = this.ffmpegProcess;
        return !!(proc && proc.exitCode === null && !proc.killed);
    }

    /**
     * Structured snapshot of the stream engine. Health checks and logs use this so
     * a failure explains *why* audio stopped (dead FFmpeg, why it died, when and on
     * which track) instead of only reporting that it did.
     */
    getStreamEngineStatus() {
        const proc = this.ffmpegProcess;

        return {
            alive: this.isStreamAlive(),
            playing: this.playing,
            isIdle: this.isIdle,
            isTransitioning: this.isTransitioning,
            ffmpeg: {
                running: this.isFfmpegRunning(),
                pid: proc?.pid ?? null,
                exitCode: proc?.exitCode ?? null,
                killed: proc?.killed ?? null,
                startedAt: this.ffmpegStartedAt,
            },
            lastFfmpegExit: this.lastFfmpegExit,
            hasOutputStream: !!this.stream,
            listeners: this.clients.size,
            useIcecast: this.useIcecast,
            icecastConnected: !!this.getIcecastStatus().connected,
            currentTrack: this.currentTrack?.title ?? null,
            elapsedSeconds: this.startTime ? Math.floor((Date.now() - this.startTime) / 1000) : null,
        };
    }

    /**
     * Human-readable reason an FFmpeg process was not restarted after exiting.
     */
    describeFfmpegExitReason(code) {
        if (code === 0) return 'track finished normally';
        if (this.isTransitioning) return 'track transition in progress';
        if (!this.playing) return 'channel is not playing';
        if (this.tracks.length === 0) return 'queue is empty';
        if (this.tracks[0]?.url !== this.currentTrack?.url) return 'current track is no longer at the head of the queue';
        return `FFmpeg process exited with code ${code}`;
    }

    emitSongUpdate(songData) {
        try {
            socketManager.emitToRoom(`channel:${this.id}`, 'newSong', songData);
            socketManager.emit('newSong', songData); // Also emit globally for dashboard listeners
        } catch (error) {
            // Socket.io may not be ready during boot; never let it break playback state.
            logger.warn(`[Channel:${this.id}] Could not emit newSong event: ${error.message}`);
        }
    }

    initializeIcecast(config) {
        if (!config || !config.host || !config.port || !config.password) {
            logger.error(`[Channel:${this.id}] Invalid Icecast configuration`);
            return false;
        }

        try {
            this.icecastStreamer = new IcecastStreamer(config);
            this.useIcecast = true;
            
            this.icecastStreamer.connect().then(() => {
                logger.info(`[Channel:${this.id}] Successfully initialized Icecast streaming`);
            }).catch(err => {
                logger.error(`[Channel:${this.id}] Failed to connect to Icecast on initialization:`, err);
            });
            
            return true;
        } catch (error) {
            logger.error(`[Channel:${this.id}] Failed to initialize Icecast streamer:`, error);
            this.useIcecast = false;
            return false;
        }
    }

    async previous() {
        if (!this.previousTrack || this.isTransitioning) {
            logger.info(`[Channel:${this.id}] No previous track available`);
            return;
        }

        // Check before stopping the current track, so a missing file never leaves silence.
        if (!this.ensureTrackFile(this.previousTrack)) {
            logger.info(`[Channel:${this.id}] Previous track ${this.previousTrack?.title || 'Unknown'} is no longer available`);
            return;
        }

        this.isTransitioning = true;

        try {
            this.playing = false;
            logger.info(`[Channel:${this.id}] Going to previous track:`, this.previousTrack?.title || 'Unknown');

            await this.cleanupCurrentStream();

            const temp = this.currentTrack;
            this.currentTrack = this.previousTrack;
            this.previousTrack = temp;
            // Keep the queue in sync with what is playing.
            this.tracks.unshift(this.currentTrack);
            this.index = 0;

            this.playing = true;
            await this.play(false);

        } catch (error) {
            logger.error(`[Channel:${this.id}] Error during previous:`, { error });
            this.playing = false;
        } finally {
            this.isTransitioning = false;
            this.persistState();
        }
    }

    async ensureQueueSize() {
        if (this.isDownloading) {
            return;
        }
        this.isDownloading = true;

        Promise.resolve().then(async () => {
            try {
                while (this.tracks.length < this.minQueueSize) {
                    const song = await fetchNextTrack(this.id, this.genre);
                    
                    if (['auto', 'fallback', 'system'].includes(song.requestedBy)) {
                        const songQueue = new SongQueueManager(this.id);
                        if (songQueue.getLength() > 0) {
                            logger.info(`[Channel:${this.id}] Discarding downloaded system track '${song.title}' because user queue has items.`);
                            continue; 
                        }
                    }

                    if (this.tracks.length < this.minQueueSize) {
                        const songBitrate = await this.getTrackBitrate(song.url);
                        this.tracks.push({
                            url: song.url,
                            bitrate: songBitrate,
                            title: song.title,
                            duration: song?.duration ? durationFormatter(song.duration) : "00:00",
                            requestedBy: song?.requestedBy ?? "anonymous",
                            urlType: song?.urlType
                        });
                        logger.info(`[Channel:${this.id}] Added track: ${song.title}`);
                        this.resumeIfStalled();
                    }
                }
            } catch (error) {
                logger.error(`[Channel:${this.id}] Error ensuring queue size:`, { error });
            } finally {
                this.isDownloading = false;
                if (this.tracks.length === 0) {
                    this.scheduleStallRetry();
                }
            }
        });
    }

    current() {
        return this.tracks[this.index];
    }

    broadcast(chunk) {
        if (this.useIcecast && this.icecastStreamer) {
            this.icecastStreamer.write(chunk);
        }
        
        for (const [id, client] of this.clients) {
            if (client.destroyed) continue;
            // A stalled listener (half-open TCP, frozen player) stops draining its
            // PassThrough; without this cap every chunk would pile up in memory forever.
            if (client.writableLength > MAX_CLIENT_BUFFER_BYTES) {
                logger.warn(`[Channel:${this.id}] Dropping slow listener ${id} (${Math.round(client.writableLength / 1024)} KB behind)`);
                this.removeClient(id);
                continue;
            }
            client.write(chunk);
        }
    }

    addClient() {
        const id = uuid();
        const client = new PassThrough();

        if (this.idleTimeout) {
            clearTimeout(this.idleTimeout);
            this.idleTimeout = null;
        }

        client.on('error', (err) => {
            logger.error(`[Channel:${this.id}] Client ${id} disconnected: ${err.message}`);
            this.removeClient(id);
        });

        // Raw MP3 only: track metadata reaches listeners through Socket.IO.

        this.clients.set(id, client);

        // Resume active FFmpeg stream if coming out of idle
        if (this.isIdle && this.playing) {
            logger.info(`[Channel:${this.id}] Listener connected. Waking channel from idle mode...`);
            this.isIdle = false;
            const currentElapsed = Math.floor((Date.now() - this.startTime) / 1000);
            this.loadTrackStream(currentElapsed);
            this.start();
        }

        return { id, client };
    }

    removeClient(id) {
        const client = this.clients.get(id);
        if (client) {
            client.end();
            client.destroy();
            this.clients.delete(id);
        }

        // On-demand RAM optimization: If 0 listeners and no Icecast, go idle after 5s
        if (this.clients.size === 0 && !this.useIcecast && this.playing && !this.isIdle) {
            if (this.idleTimeout) clearTimeout(this.idleTimeout);
            this.idleTimeout = setTimeout(() => {
                this.idleTimeout = null;
                if (this.clients.size === 0 && !this.useIcecast && this.playing) {
                    logger.info(`[Channel:${this.id}] 0 listeners active. Pausing FFmpeg to save RAM & CPU.`);
                    this.isIdle = true;
                    if (this.ffmpegProcess) {
                        this.cleanupFFmpegOnly();
                    }
                }
            }, 5000);
        }
    }

    cleanupFFmpegOnly() {
        if (this.ffmpegProcess) {
            this.ffmpegProcess.removeAllListeners();
            try {
                process.kill(this.ffmpegProcess.pid, 'SIGKILL');
            } catch (e) {}
            this.ffmpegProcess = null;
        }
        if (this.stream) {
            this.stream.removeAllListeners();
            this.stream.destroy();
            this.stream = null;
        }
        if (this.throttle) {
            this.throttle.removeAllListeners();
            this.throttle.destroy();
            this.throttle = null;
        }
    }

    getAllQueueList() {
        return this.tracks;
    }

    dropCurrentFromQueue() {
        const position = this.tracks.indexOf(this.currentTrack);
        if (position !== -1) {
            this.tracks.splice(position, 1);
        }
    }

    clearQueue() {
        // Keep the currently playing track.
        this.tracks = this.tracks.filter((track) => track === this.currentTrack);
        cacheManager.scheduleCleanup();
        this.persistState();
        logger.info(`[Channel:${this.id}] Cleared queue`);
        return true;
    }

    clearSystemTracksFromBuffer() {
        if (this.tracks.length > 1) {
            let removedCount = 0;
            const newTracks = [this.tracks[0]]; 
            for (let i = 1; i < this.tracks.length; i++) {
                const track = this.tracks[i];
                if (track.requestedBy !== 'auto' && track.requestedBy !== 'fallback' && track.requestedBy !== 'system') {
                    newTracks.push(track);
                } else {
                    logger.info(`[Channel:${this.id}] Removing system-buffered track: ${track.title}`);
                    removedCount++;
                }
            }
            if (removedCount > 0) {
                this.tracks = newTracks;
                cacheManager.scheduleCleanup();
            }
        }
        // Always top up: when the buffer is empty (e.g. playback stalled), this is what
        // pulls a newly requested song in and restarts the channel.
        if (this.tracks.length < this.minQueueSize) {
            this.ensureQueueSize();
        }
    }

    async loadTracks() {
        try {
            this.tracks = [];
            this.index = 0;
            this.currentTrack = null;
            this.isDownloading = false;

            logger.info(`[Channel:${this.id}] Loading initial tracks...`);

            const song = await fetchNextTrack(this.id, this.genre);
            const songBitrate = await this.getTrackBitrate(song.url);
            this.tracks.push({ 
                url: song.url, 
                bitrate: songBitrate, 
                title: song.title, 
                duration: song?.duration ? durationFormatter(song.duration) : "00:00", 
                requestedBy: song?.requestedBy ?? "anonymous",
                urlType: song?.urlType
            });

            this.ensureQueueSize();
        } catch (error) {
            logger.error(`[Channel:${this.id}] Error loading tracks: ${error.message}`);
            this.tracks = [];
            throw error;
        }
    }

    async getTrackBitrate(url) {
        return new Promise((resolve) => {
            ffmpeg.ffprobe(url, (err, metadata) => {
                if (err || !metadata?.format?.bit_rate) {
                    return resolve(128000);
                }
                resolve(metadata.format.bit_rate);
            });
        });
    }

    async cleanupCurrentStream() {
        this.playing = false;
        this.startTime = null;
        if (this.progressInterval) {
            clearInterval(this.progressInterval);
            this.progressInterval = null;
        }
        if (this.stateHeartbeatInterval) {
            clearInterval(this.stateHeartbeatInterval);
            this.stateHeartbeatInterval = null;
        }

        return new Promise((resolve) => {
            if (this.useIcecast && this.icecastStreamer && this.icecastStreamer.isConnected) {
                const silence = SilenceGenerator.generateSilence(50);
                this.broadcast(silence);
            }

            const cleanup = () => {
                this.cleanupFFmpegOnly();
                resolve();
            };

            setTimeout(cleanup, 10);
        });
    }

    getNextTrack() {
        if (this.tracks.length === 0) return null;

        this.index = Math.min(this.index, this.tracks.length - 1);
        this.currentTrack = this.tracks[this.index];

        // Track changes reach clients via emitSongUpdate (Socket.IO). Never write
        // non-audio bytes into broadcast(): it is the raw MP3 stream that feeds
        // Icecast and every direct listener.

        logger.info(`[Channel:${this.id}] Now playing: ${this.currentTrack?.title || 'Unknown'}`);
        return this.currentTrack;
    }

    async skip() {
        if (this.tracks.length === 0) {
            // Nothing buffered to skip to: make sure a refill is under way.
            this.ensureQueueSize();
            return;
        }
        if (this.isTransitioning) {
            return;
        }

        this.isTransitioning = true;

        try {
            this.playing = false;
            logger.info(`[Channel:${this.id}] Skipping song:`, this.currentTrack?.title || 'Unknown');

            await this.cleanupCurrentStream();

            if (this.currentTrack) {
                this.previousTrack = { ...this.currentTrack };
            }

            this.dropCurrentFromQueue();
            const hasNextTrack = this.tracks.length > 0;
            cacheManager.scheduleCleanup();
            this.index = 0;

            if (hasNextTrack) {
                this.playing = true;
                await this.play(true);
            } else {
                const maxWaitTime = 2000;
                const startTime = Date.now();

                while (this.tracks.length === 0) {
                    if (Date.now() - startTime > maxWaitTime) {
                        break;
                    }
                    await new Promise(resolve => setTimeout(resolve, 100));
                }

                if (this.tracks.length > 0) {
                    this.playing = true;
                    await this.play(true);
                } else {
                    this.stallUntilTracksArrive('queue empty after skip');
                }
            }
            this.ensureQueueSize();
        } catch (error) {
            logger.error(`[Channel:${this.id}] Error during skip:`, { error });
            this.playing = false;
        } finally {
            this.isTransitioning = false;
            this.persistState();
            // A track may have been buffered while the transition lock was held.
            this.resumeIfStalled();
        }
    }

    pause() {
        if (!this.started() || !this.playing) return;
        this.playing = false;
        this.cleanupCurrentStream();
        logger.info(`[Channel:${this.id}] Paused`);
        this.persistState();
    }

    resume() {
        if (!this.started() || this.playing) return;
        logger.info(`[Channel:${this.id}] Resumed`);
        this.play(false);
    }

    async restart() {
        logger.info(`[Channel:${this.id}] Restarting channel stream`);
        await this.cleanupCurrentStream();
        if (this.tracks.length > 0) {
            await this.play(true);
        } else {
            await this.ensureQueueSize();
            await this.play(true);
        }
        return true;
    }

    started() {
        return this.currentTrack !== null;
    }

    async play(useNewTrack = false) {
        if (this.tracks.length === 0) {
            logger.error(`[Channel:${this.id}] No tracks in queue`);
            this.stallUntilTracksArrive('play requested with an empty queue');
            this.persistState();
            return;
        }

        this.stalled = false;
        try {
            if (useNewTrack || !this.currentTrack) {
                this.getNextTrack();
            }

            if (!this.ensureTrackFile(this.currentTrack)) {
                return this.skipUnplayableTrack();
            }

            // Offset into the track to start from - non-zero only when resuming.
            const resumeOffsetSeconds = this.consumeResumeOffset();

            await this.cleanupCurrentStream();
            await new Promise(resolve => setTimeout(resolve, 50));
            
            // Anchor the position so elapsed time reflects the resume point.
            this.startTime = Date.now() - (resumeOffsetSeconds * 1000);

            // Check if active listeners exist or icecast is enabled
            if (this.clients.size === 0 && !this.useIcecast) {
                logger.info(`[Channel:${this.id}] Starting track in idle mode (0 listeners, FFmpeg delayed until connection)`);
                this.isIdle = true;
                this.playing = true;
                this.setupProgressTimer();
            } else {
                this.isIdle = false;
                this.loadTrackStream(resumeOffsetSeconds);
                this.start();
            }

            this.startStateHeartbeat();

            const songData = {
                channelId: this.id,
                title: decodeHtmlEntities(this.currentTrack?.title) || 'Unknown',
                duration: this.currentTrack?.duration || '00:00',
                requestedBy: this.currentTrack?.requestedBy || 'anonymous'
            };
            this.emitSongUpdate(songData);
        } catch (error) {
            logger.error(`[Channel:${this.id}] Error during play:`, { error });
            this.playing = false;
        } finally {
            this.persistState();
        }
    }

    loadTrackStream(seekTime = 0) {
        const track = this.currentTrack;
        if (!track) return;

        if (this.ffmpegProcess) {
            this.cleanupFFmpegOnly();
        }

        const ffmpegArgs = [
            '-hide_banner',
            '-loglevel', 'error',
            '-ss', Math.max(0, seekTime).toString(),
            '-i', track.url,
            '-vn',
            '-acodec', 'libmp3lame',
            '-ab', '128k',
            '-ac', '2',
            '-ar', '44100',
            '-f', 'mp3',
            '-fflags', '+nobuffer+genpts',
            '-flags', '+low_delay',
            '-err_detect', 'ignore_err',
            '-max_error_rate', '1.0',
            'pipe:1'
        ];

        const trackLabel = track.title || track.url || 'Unknown';

        this.ffmpegProcess = spawn(getFfmpegPath(), ffmpegArgs, {
            windowsHide: true
        });
        this.ffmpegStartedAt = new Date().toISOString();
        this.lastFfmpegExit = null;

        logger.info(`[Channel:${this.id}] FFmpeg started for "${trackLabel}" (seek=${Math.max(0, seekTime)}s, pid=${this.ffmpegProcess.pid})`);

        this.stream = this.ffmpegProcess.stdout;

        this.ffmpegProcess.stderr.on('data', (data) => {
            const errorMsg = data.toString().toLowerCase();
            if (!errorMsg.includes('config') && !errorMsg.includes('version')) {
                logger.error(`[Channel:${this.id}] FFmpeg error while playing "${trackLabel}": ${data.toString().trim()}`);
            }
        });

        // A spawn failure (missing binary, bad args) leaves the engine dead without
        // ever emitting 'close', so it must be logged and tracked explicitly.
        this.ffmpegProcess.once('error', (error) => {
            this.lastFfmpegExit = {
                code: null,
                signal: null,
                at: new Date().toISOString(),
                track: trackLabel,
                reason: `spawn failed: ${error.message}`,
            };
            logger.error(`[Channel:${this.id}] FFmpeg failed to start for "${trackLabel}": ${error.message}`, {
                engine: this.getStreamEngineStatus(),
            });
        });

        this.ffmpegProcess.once('close', (code, signal) => {
            const trackMatches = this.tracks.length > 0 && this.tracks[0]?.url === this.currentTrack?.url;
            const shouldRestart = code !== 0 && this.playing && !this.isTransitioning && trackMatches;

            this.lastFfmpegExit = {
                code,
                signal: signal || null,
                at: new Date().toISOString(),
                track: trackLabel,
                reason: shouldRestart ? 'unexpected exit, restarting track' : this.describeFfmpegExitReason(code),
            };

            if (shouldRestart) {
                logger.error(`[Channel:${this.id}] FFmpeg exited unexpectedly for "${trackLabel}" (code=${code}, signal=${signal ?? 'none'}); restarting track`);
                this.play(true);
                return;
            }

            if (code === 0 || this.isTransitioning) {
                logger.info(`[Channel:${this.id}] FFmpeg finished "${trackLabel}" (code=${code}, signal=${signal ?? 'none'})`);
                return;
            }

            // This is the state a failed health check reports: playing, not idle, yet
            // no FFmpeg engine running. Log the full snapshot so the cause is visible
            // rather than just the symptom.
            logger.error(`[Channel:${this.id}] FFmpeg exited and will NOT be restarted for "${trackLabel}" (code=${code}, signal=${signal ?? 'none'})`, {
                reason: this.describeFfmpegExitReason(code),
                engine: this.getStreamEngineStatus(),
            });
        });

        this.stream.on('error', (error) => {
            logger.error(`[Channel:${this.id}] Stream error for "${trackLabel}":`, { error });
            if (this.playing && !this.isTransitioning) {
                this.play(true);
            }
        });
    }

    async handleTrackEnd() {
        if (!this.playing || this.isTransitioning) return;

        logger.info(`[Channel:${this.id}] Track ended, managing queue...`);
        this.isTransitioning = true;

        try {
            if (this.currentTrack) {
                this.previousTrack = { ...this.currentTrack };
            }

            this.dropCurrentFromQueue();
            cacheManager.scheduleCleanup();
            this.index = 0;
            await this.ensureQueueSize();

            const maxWaitTime = 5000;
            const startTime = Date.now();

            while (this.tracks.length === 0) {
                if (Date.now() - startTime > maxWaitTime) {
                    break;
                }
                await new Promise(resolve => setTimeout(resolve, 100));
            }

            if (this.tracks.length > 0) {
                this.play(true);
            } else {
                this.stallUntilTracksArrive('queue empty at track end');
            }
        } catch (error) {
            logger.error(`[Channel:${this.id}] Error handling track end:`, { error });
            this.playing = false;
        } finally {
            this.isTransitioning = false;
            this.persistState();
            // A track may have been buffered while the transition lock was held.
            this.resumeIfStalled();
        }
    }

    async seek(seconds) {
        if (!this.currentTrack || !this.playing || this.isTransitioning) {
            return;
        }

        this.isTransitioning = true;

        try {
            const seekOffset = parseInt(seconds, 10);
            const elapsed = Math.floor((Date.now() - this.startTime) / 1000);
            const [totalMinutes, totalSeconds] = this.currentTrack.duration.split(':').map(Number);
            const totalInSeconds = (totalMinutes * 60) + totalSeconds;
            
            const newPosition = Math.max(0, Math.min(totalInSeconds, elapsed + seekOffset));
            
            if (newPosition >= totalInSeconds) {
                await this.handleTrackEnd();
                return;
            }

            if (!this.isIdle) {
                await this.cleanupCurrentStream();
                this.loadTrackStream(newPosition);
            }

            this.startTime = Date.now() - (newPosition * 1000);
            this.playing = true;
            if (!this.isIdle) {
                this.start();
            }

            const seekPayload = {
                channelId: this.id,
                position: newPosition,
                duration: totalInSeconds
            };
            socketManager.emitToRoom(`channel:${this.id}`, 'seeked', seekPayload);

        } catch (error) {
            logger.error(`[Channel:${this.id}] Error during seek:`, { error });
            this.play(false);
        } finally {
            this.isTransitioning = false;
            this.persistState();
        }
    }

    calculateProgress() {
        if (!this.startTime || !this.playing || !this.currentTrack?.duration) {
            return { elapsed: "00:00", total: this.currentTrack?.duration || "00:00", percent: 0 };
        }

        const elapsed = Math.floor((Date.now() - this.startTime) / 1000);
        const [totalMinutes, totalSeconds] = this.currentTrack.duration.split(':').map(Number);
        const totalInSeconds = (totalMinutes * 60) + totalSeconds;
        
        if (totalInSeconds > 0 && elapsed >= totalInSeconds && this.isIdle) {
            // Track finished while idle - trigger track transition
            this.handleTrackEnd();
        }

        const percent = Math.min((elapsed / totalInSeconds) * 100, 100);
        const elapsedMinutes = Math.floor(elapsed / 60);
        const elapsedSeconds = elapsed % 60;
        
        return {
            channelId: this.id,
            elapsed: `${String(elapsedMinutes).padStart(2, '0')}:${String(elapsedSeconds).padStart(2, '0')}`,
            total: this.currentTrack.duration,
            percent: Math.round(percent)
        };
    }

    setupProgressTimer() {
        if (this.progressInterval) {
            clearInterval(this.progressInterval);
        }
        this.progressInterval = setInterval(() => {
            const progress = this.calculateProgress();
            socketManager.emitToRoom(`channel:${this.id}`, 'playbackProgress', progress);
        }, 10000);
    }

    /**
     * Keeps savedAt fresh so the downtime estimate stays accurate even after an unclean shutdown.
     */
    startStateHeartbeat() {
        if (this.stateHeartbeatInterval) return;
        this.stateHeartbeatInterval = setInterval(() => {
            this.persistState();
        }, STATE_HEARTBEAT_MS);
    }

    start() {
        const track = this.currentTrack;
        if (!track) return;

        const bitrate = 128000;
        this.playing = true;
        if (!this.startTime) {
            this.startTime = Date.now();
        }
        this.throttle = new Throttle(bitrate / 8);

        this.setupProgressTimer();

        if (this.stream) {
            const pipeline = this.stream.pipe(this.throttle);

            pipeline.on("data", (chunk) => {
                if (this.playing) {
                    try {
                        this.broadcast(chunk);
                    } catch (error) {
                        logger.error(`[Channel:${this.id}] Broadcast error:`, { error });
                    }
                }
            });

            pipeline.on("end", () => this.handleTrackEnd());

            pipeline.on("error", (err) => {
                logger.error(`[Channel:${this.id}] Stream error:`, { err });
                if (this.playing && !this.isTransitioning) {
                    this.play(true);
                }
            });
        }
    }

    getIcecastStatus() {
        if (!this.useIcecast || !this.icecastStreamer) {
            return { enabled: false };
        }
        return {
            enabled: true,
            ...this.icecastStreamer.getStatus()
        };
    }

    getStatus() {
        const icecast = this.getIcecastStatus();
        return {
            id: this.id,
            name: this.name,
            genre: this.genre,
            playing: this.playing,
            isIdle: this.isIdle,
            listeners: this.clients.size,
            currentTrack: this.currentTrack ? {
                title: decodeHtmlEntities(this.currentTrack.title),
                duration: this.currentTrack.duration,
                requestedBy: this.currentTrack.requestedBy
            } : null,
            queueLength: this.tracks.length,
            useIcecast: this.useIcecast,
            icecast: icecast.enabled ? {
                connected: !!icecast.connected,
                mount: icecast.config?.mount || `/${this.id}.mp3`,
                streamUrl: icecast.config?.host ? `http://${icecast.config.host}:${icecast.config.port}${icecast.config.mount}` : null,
                name: icecast.config?.name || `${this.name} Radio`,
            } : null,
        };
    }

}
