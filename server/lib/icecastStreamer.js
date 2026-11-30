import { spawn } from 'child_process';
import { PassThrough } from 'stream';
import logger from '../utils/logger.js';
import { getFfmpegPath } from '../utils/utils.js';
import SilenceGenerator from './silenceGenerator.js';
import { redactSecrets } from '../utils/redact.js';

// Icecast drops a source after `source-timeout` (10s by default) without data.
// Whenever the channel produces no audio for this long (pause, slow track
// download, transition), silence is fed so the mount never disappears.
const KEEPALIVE_IDLE_MS = 1500;
const KEEPALIVE_TICK_MS = 500;
// FFmpeg that stays alive this long after spawning is treated as connected.
const CONNECT_GRACE_MS = 3000;
const RECONNECT_BASE_MS = 2000;
const RECONNECT_MAX_MS = 30000;

class IcecastStreamer {
    constructor(config) {
        this.config = {
            host: config.host,
            port: config.port,
            password: config.password,
            mount: config.mount,
            name: config.name,
            description: config.description,
            genre: config.genre,
            bitrate: config.bitrate || '128',
            sampleRate: config.sampleRate || '44100',
            channels: config.channels || '2'
        };

        this.ffmpegProcess = null;
        this.inputStream = null;
        this.isConnected = false;
        this.isReconnecting = false;
        this.reconnectAttempts = 0;
        this.reconnectTimer = null;
        this.connectTimer = null;
        this.keepaliveTimer = null;
        this.lastWriteAt = 0;
        this.lastError = null;
        this.stopped = false;
        // Incremented per spawned FFmpeg; events from an older process are ignored
        // so killing a stale process never triggers a second, competing reconnect.
        this.generation = 0;
        this.buffer = [];
        this.bufferSize = 0;
        this.maxBufferSize = 256 * 1024;
    }

    connect() {
        this.stopped = false;
        if (this.ffmpegProcess || this.isReconnecting) {
            return Promise.resolve();
        }

        const generation = ++this.generation;
        const { host, port, mount, password } = this.config;
        const icecastUrl = `icecast://source:${encodeURIComponent(password)}@${host}:${port}${mount}`;

        logger.warn(`Connecting to Icecast server at ${host}:${port}${mount}`);

        const ffmpegArgs = [
            '-hide_banner',
            '-loglevel', 'warning',
            '-f', 'mp3',
            '-i', 'pipe:0',
            '-err_detect', 'ignore_err',
            '-fflags', '+genpts+discardcorrupt',
            '-max_error_rate', '1.0',
            '-acodec', 'libmp3lame',
            '-ab', `${this.config.bitrate}k`,
            '-ar', this.config.sampleRate,
            '-ac', this.config.channels,
            '-f', 'mp3',
            '-content_type', 'audio/mpeg',
            '-ice_name', this.config.name,
            '-ice_description', this.config.description,
            '-ice_genre', this.config.genre,
            '-ice_public', '1',
            icecastUrl
        ];

        const proc = spawn(getFfmpegPath(), ffmpegArgs, { windowsHide: true });
        this.ffmpegProcess = proc;

        const input = new PassThrough({ highWaterMark: 64 * 1024 });
        this.inputStream = input;
        input.pipe(proc.stdin);
        // EPIPE when Icecast drops us; the 'close' handler does the recovery.
        proc.stdin.on('error', () => {});
        input.on('error', () => {});

        this.flushBuffer();
        this.startKeepalive();

        proc.stderr.on('data', (data) => {
            if (generation !== this.generation) return;
            // FFmpeg echoes the icecast:// URL (with the source password) in its errors,
            // and lastError is also served by the status API.
            const message = redactSecrets(data.toString().trim());
            if (/Header missing|Invalid data found|Estimating duration/i.test(message)) {
                return;
            }
            if (/error|forbidden|refused|unauthorized|in use|broken pipe/i.test(message)) {
                this.lastError = message;
                logger.error(`[Icecast ${mount}] FFmpeg: ${message}`);
            } else {
                logger.debug(`[Icecast ${mount}] FFmpeg: ${message}`);
            }
        });

        proc.on('error', (error) => {
            if (generation !== this.generation) return;
            this.lastError = redactSecrets(error.message);
            logger.error(`[Icecast ${mount}] FFmpeg process error: ${error.message}`);
            this.handleProcessExit(generation);
        });

        proc.on('close', (code, signal) => {
            if (generation !== this.generation) return;
            logger.warn(`[Icecast ${mount}] FFmpeg source exited (code=${code}, signal=${signal ?? 'none'})${this.lastError ? `: ${this.lastError}` : ''}`);
            this.handleProcessExit(generation);
        });

        this.connectTimer = setTimeout(() => {
            this.connectTimer = null;
            if (generation !== this.generation || this.ffmpegProcess !== proc) return;
            this.isConnected = true;
            this.reconnectAttempts = 0;
            this.lastError = null;
            logger.warn(`[Icecast ${mount}] Source connected`);
        }, CONNECT_GRACE_MS);

        return Promise.resolve();
    }

    handleProcessExit(generation) {
        if (generation !== this.generation) return;
        // Invalidate this process so its remaining events are ignored.
        this.generation++;
        this.teardownProcess();
        this.isConnected = false;
        if (!this.stopped) {
            this.scheduleReconnect();
        }
    }

    scheduleReconnect() {
        if (this.isReconnecting || this.stopped) return;

        this.isReconnecting = true;
        this.reconnectAttempts++;
        const delay = Math.min(RECONNECT_BASE_MS * 2 ** Math.min(this.reconnectAttempts - 1, 5), RECONNECT_MAX_MS);

        logger.warn(`[Icecast ${this.config.mount}] Reconnecting in ${delay}ms (attempt ${this.reconnectAttempts})`);

        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            this.isReconnecting = false;
            this.connect();
        }, delay);
    }

    startKeepalive() {
        if (this.keepaliveTimer) return;
        this.lastWriteAt = Date.now();
        this.keepaliveTimer = setInterval(() => {
            if (!this.inputStream || this.inputStream.destroyed) return;
            const idleFor = Date.now() - this.lastWriteAt;
            if (idleFor < KEEPALIVE_IDLE_MS) return;
            // Fill exactly the elapsed gap so the source stays real-time.
            this.writeToInput(SilenceGenerator.generateSilence(Math.min(idleFor, 2000)));
        }, KEEPALIVE_TICK_MS);
        this.keepaliveTimer.unref?.();
    }

    stopKeepalive() {
        clearInterval(this.keepaliveTimer);
        this.keepaliveTimer = null;
    }

    writeToInput(chunk) {
        this.lastWriteAt = Date.now();
        try {
            this.inputStream.write(chunk);
        } catch (error) {
            logger.debug(`[Icecast ${this.config.mount}] write failed: ${error.message}`);
        }
    }

    flushBuffer() {
        if (this.buffer.length === 0 || !this.inputStream || this.inputStream.destroyed) return;
        for (const chunk of this.buffer) {
            this.writeToInput(chunk);
        }
        this.buffer = [];
        this.bufferSize = 0;
    }

    write(chunk) {
        if (!chunk || chunk.length === 0) return;

        if (this.inputStream && !this.inputStream.destroyed) {
            if (this.buffer.length > 0) this.flushBuffer();
            this.writeToInput(chunk);
            return;
        }

        this.addToBuffer(chunk);
        if (!this.ffmpegProcess && !this.isReconnecting && !this.stopped) {
            this.connect();
        }
    }

    addToBuffer(chunk) {
        while (this.bufferSize + chunk.length > this.maxBufferSize && this.buffer.length > 0) {
            const removed = this.buffer.shift();
            this.bufferSize -= removed.length;
        }
        this.buffer.push(chunk);
        this.bufferSize += chunk.length;
    }

    teardownProcess() {
        clearTimeout(this.connectTimer);
        this.connectTimer = null;
        this.stopKeepalive();

        if (this.inputStream) {
            try {
                this.inputStream.unpipe();
                this.inputStream.destroy();
            } catch (error) {
                logger.debug('Error cleaning up Icecast input stream:', error);
            }
            this.inputStream = null;
        }

        if (this.ffmpegProcess) {
            const proc = this.ffmpegProcess;
            this.ffmpegProcess = null;
            try {
                proc.stdin.end();
                proc.kill('SIGTERM');
            } catch (error) {
                logger.debug('Error cleaning up Icecast FFmpeg process:', error);
            }
        }
    }

    disconnect() {
        this.stopped = true;
        this.generation++;
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
        this.teardownProcess();

        this.isConnected = false;
        this.isReconnecting = false;
        this.reconnectAttempts = 0;
        this.buffer = [];
        this.bufferSize = 0;

        logger.warn(`Disconnected from Icecast server (${this.config.mount})`);
    }

    getStatus() {
        return {
            connected: this.isConnected,
            reconnecting: this.isReconnecting,
            reconnectAttempts: this.reconnectAttempts,
            bufferSize: this.bufferSize,
            lastError: this.lastError,
            config: {
                host: this.config.host,
                port: this.config.port,
                mount: this.config.mount,
                name: this.config.name
            }
        };
    }
}

export default IcecastStreamer;
