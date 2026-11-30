import path from 'path';
import { Channel } from './channel.js';
import cacheManager from './cacheManager.js';
import fsHelper from '../utils/helper/fs-helper.js';
import logger from '../utils/logger.js';
import TokenManager from '../utils/queue/tokenManager.js';

const DATA_FILE = path.join(process.cwd(), 'data', 'channels.json');

class ChannelManager {
    constructor() {
        this.channels = new Map();
        this.initialized = false;
        this.icecastConfig = null;
        this.registerShutdownFlush();
    }

    /**
     * Flush pending session writes on shutdown so a redeploy resumes exactly
     */
    registerShutdownFlush() {
        const flush = () => {
            for (const channel of this.channels.values()) {
                try {
                    channel.writeStateNow();
                } catch (error) {
                    logger.error(`[ChannelManager] Failed to flush state for channel "${channel.id}":`, error);
                }
            }
            process.exit(0);
        };

        process.on('SIGTERM', flush);
        process.on('SIGINT', flush);
    }

    setIcecastConfig(config) {
        this.icecastConfig = config;
        for (const channel of this.channels.values()) {
            this.attachIcecastToChannel(channel);
        }
    }

    attachIcecastToChannel(channel) {
        if (!this.icecastConfig || !this.icecastConfig.host || !this.icecastConfig.port || !this.icecastConfig.password) {
            return;
        }
        if (channel.useIcecast && channel.icecastStreamer) {
            return;
        }

        const mount = `/${channel.id}.mp3`;

        const channelConfig = {
            ...this.icecastConfig,
            mount,
            name: `${channel.name} Radio`,
            description: `${channel.name} - Multi-channel stream`,
            genre: channel.genre || 'Various',
        };

        const success = channel.initializeIcecast(channelConfig);
        if (success) {
            logger.info(`[ChannelManager] Attached Icecast to channel "${channel.id}" at mount "${mount}"`);
        }
    }

    async init() {
        if (this.initialized) return;

        this.loadChannelsFromDisk();

        // There is no default channel: every channel is created (and can be deleted) through the API.
        if (this.channels.size === 0) {
            logger.info('[ChannelManager] No channels configured. Create one via POST /api/channels.');
        }

        const starts = [];
        for (const channel of this.channels.values()) {
            this.attachIcecastToChannel(channel);
            starts.push(this.startChannel(channel));
        }

        // Library cleanup may only run once every channel has restored its session,
        // or it could delete the files a session is about to resume.
        Promise.allSettled(starts).then(() => {
            cacheManager.setPinnedPathsProvider(() => this.getTrackPathsInUse());
            cacheManager.scheduleCleanup();
        });

        this.initialized = true;
    }

    getTrackPathsInUse() {
        const paths = [];
        for (const channel of this.channels.values()) {
            paths.push(...channel.getTrackPathsInUse());
        }
        return paths;
    }

    /**
     * Resume the persisted session.
     */
    async startChannel(channel) {
        try {
            const resumed = await channel.restoreSession();

            if (resumed) {
                logger.warn(`[ChannelManager] Resumed previous session for channel "${channel.id}"`);
            } else {
                await channel.loadTracks();
                logger.warn(`[ChannelManager] Started a fresh session for channel "${channel.id}" with "${channel.tracks[0]?.title || 'Unknown'}"`);
            }

            channel.play();
        } catch (err) {
            logger.error(`[ChannelManager] Failed to start channel "${channel.id}":`, err);
        }
    }

    /**
     * Liveness of every channel's stream engine for health check. 
     */
    getHealthReport() {
        const channels = [];
        const unhealthy = [];

        for (const channel of this.channels.values()) {
            const engine = channel.getStreamEngineStatus();
            channels.push({
                id: channel.id,
                playing: channel.playing,
                isIdle: channel.isIdle,
                listeners: channel.clients.size,
                streamAlive: engine.alive,
                icecastConnected: engine.icecastConnected,
                engine,
            });
            if (!engine.alive) {
                unhealthy.push(channel.id);
            }
        }

        return { channels, unhealthy, healthy: unhealthy.length === 0 };
    }

    loadChannelsFromDisk() {
        try {
            if (fsHelper.exists(DATA_FILE)) {
                const data = fsHelper.readFromJson(DATA_FILE, []);
                if (Array.isArray(data)) {
                    for (const item of data) {
                        if (item.id && !this.channels.has(item.id)) {
                            const channel = new Channel(item.id, item.name || item.id, item.genre || 'all');
                            this.channels.set(item.id, channel);
                        }
                    }
                }
            }
        } catch (error) {
            logger.error('[ChannelManager] Error loading channels from disk:', error);
        }
    }

    saveChannelsToDisk() {
        try {
            const list = [];
            for (const [id, ch] of this.channels.entries()) {
                list.push({
                    id: ch.id,
                    name: ch.name,
                    genre: ch.genre
                });
            }
            fsHelper.writeToJson(DATA_FILE, list);
        } catch (error) {
            logger.error('[ChannelManager] Error saving channels to disk:', error);
        }
    }


    getChannel(id) {
        return this.channels.get(id) || null;
    }

    async createChannel({ id, name, genre }) {
        if (!id) throw new Error('Channel ID is required');
        const cleanId = id.toLowerCase().trim().replace(/[^a-z0-9_-]/g, '');
        if (!cleanId) throw new Error('Invalid Channel ID');
        if (this.channels.has(cleanId)) throw new Error(`Channel '${cleanId}' already exists`);

        const channel = new Channel(cleanId, name || cleanId, genre || 'all');
        this.channels.set(cleanId, channel);
        this.saveChannelsToDisk();

        // Attach Icecast relay stream if Icecast is configured
        this.attachIcecastToChannel(channel);

        await channel.loadTracks();
        channel.play();

        logger.info(`[ChannelManager] Created new channel: ${cleanId}`);
        return channel.getStatus();
    }

    async deleteChannel(id) {
        const channel = this.channels.get(id);
        if (!channel) throw new Error(`Channel '${id}' not found`);

        if (channel.icecastStreamer) {
            try {
                channel.icecastStreamer.disconnect();
            } catch (err) {
                logger.warn(`[ChannelManager] Error disconnecting Icecast for channel ${id}:`, err);
            }
        }

        channel.cancelStall();
        await channel.cleanupCurrentStream();
        this.channels.delete(id);
        this.saveChannelsToDisk();

        try {
            const pruned = new TokenManager().removeChannelFromAllTokens(id);
            if (pruned > 0) {
                logger.info(`[ChannelManager] Removed channel "${id}" from ${pruned} token(s)`);
            }
        } catch (err) {
            logger.warn(`[ChannelManager] Failed to prune channel "${id}" from tokens:`, err);
        }

        logger.info(`[ChannelManager] Deleted channel: ${id}`);
        return { deleted: true, id };
    }


    async updateChannel(id, { name, genre }) {
        const channel = this.channels.get(id);
        if (!channel) throw new Error(`Channel '${id}' not found`);
        if (name) channel.name = name;
        if (genre) channel.genre = genre;
        this.saveChannelsToDisk();
        logger.info(`[ChannelManager] Updated channel: ${id}`);
        return channel.getStatus();
    }

    async restartChannel(id) {
        const channel = this.channels.get(id);
        if (!channel) throw new Error(`Channel '${id}' not found`);
        await channel.restart();
        return channel.getStatus();
    }

    getAllChannels() {
        const result = [];
        for (const ch of this.channels.values()) {
            result.push(ch.getStatus());
        }
        return result;
    }
}

const channelManager = new ChannelManager();
export default channelManager;
