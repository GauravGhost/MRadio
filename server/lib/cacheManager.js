import fs from 'fs';
import path from 'path';
import logger from '../utils/logger.js';
import fsHelper from '../utils/helper/fs-helper.js';
import TrackStatsStore from './trackStatsStore.js';
import {
    CACHE_INCOMING_STALE_MS,
    CACHE_KEEP_MIN_SCORE,
    CACHE_SIZE,
    DEFAULT_CACHE_LOCATION,
} from '../utils/constant.js';

const CLEANUP_DEBOUNCE_MS = 1000;
// A fetched song is protected this long, covering the gap before a channel queues it.
const ACQUIRE_LEASE_MS = 10 * 60 * 1000;

/**
 * The song library: every downloaded track lives here and is played in place.
 *
 * - Downloads land in `<cache>/.incoming` and are renamed into the library only once
 *   complete, so a half-written file is never picked up as playable.
 * - A song is kept after it has played only while it is popular (decayed play score
 *   >= CACHE_KEEP_MIN_SCORE, i.e. played about twice within the half-life); one-off
 *   requests are deleted once no channel needs them any more.
 * - Files any channel is playing, has queued or can go back to are never deleted.
 * - Concurrent requests for the same song share one download.
 */
class CacheManager {
    constructor(cacheDir = DEFAULT_CACHE_LOCATION, maxCacheSize = CACHE_SIZE) {
        this.cacheDir = cacheDir.replace(/\\/g, '/');
        this.incomingDir = `${this.cacheDir}/.incoming`;
        this.maxCacheSize = maxCacheSize;
        this.stats = new TrackStatsStore();
        this.inFlight = new Map();
        // Unset until every channel has started: before that, restored sessions are
        // not yet known, so nothing may be deleted.
        this.pinnedPathsProvider = null;
        this.leases = new Map();
        this.cleanupTimer = null;
        this.ensureCacheDirectory();
    }

    ensureCacheDirectory() {
        if (!fsHelper.exists(this.incomingDir)) {
            fsHelper.createDirectory(this.incomingDir);
            logger.info(`Created cache directory at ${this.cacheDir}`);
        }
    }

    /**
     * Supplies every file path the channels still need (playing, queued, previous).
     */
    setPinnedPathsProvider(provider) {
        this.pinnedPathsProvider = provider;
    }

    keyFromTitle(title) {
        return String(title).replace(/[<>:"/\\|?*]/g, '');
    }

    cacheKeyFromPath(filePath) {
        return path.basename(String(filePath).replace(/\\/g, '/'), '.mp3');
    }

    getCachedPath(title) {
        return `${this.cacheDir}/${this.keyFromTitle(title)}.mp3`;
    }

    getIncomingPath(title) {
        return `${this.incomingDir}/${this.keyFromTitle(title)}.mp3`;
    }

    isCached(title) {
        return fsHelper.exists(this.getCachedPath(title));
    }

    getFromCache(title) {
        if (this.isCached(title)) {
            logger.info(`Using cached version of ${title}`);
            return this.getCachedPath(title);
        }
        return null;
    }

    /**
     * Path of the song in the library, downloading it first if needed.
     *
     * @param {string} title Raw source title; it names the file.
     * @param {(destinationPath: string) => Promise<void>} download Writes the mp3 to destinationPath.
     */
    async acquire(title, download) {
        const key = this.keyFromTitle(title);
        const filePath = await this.acquireFile(title, key, download);
        this.leases.set(key, Date.now() + ACQUIRE_LEASE_MS);
        return filePath;
    }

    async acquireFile(title, key, download) {

        const pending = this.inFlight.get(key);
        if (pending) {
            logger.info(`Waiting for the download of ${title} already in progress`);
            return pending;
        }

        const cachedPath = this.getFromCache(title);
        if (cachedPath) return cachedPath;

        const task = this.downloadIntoLibrary(title, download).finally(() => {
            this.inFlight.delete(key);
            this.scheduleCleanup();
        });
        this.inFlight.set(key, task);
        return task;
    }

    async downloadIntoLibrary(title, download) {
        this.ensureCacheDirectory();
        const incomingPath = this.getIncomingPath(title);
        const finalPath = this.getCachedPath(title);

        this.removeQuietly(incomingPath);
        await download(incomingPath);

        if (!fsHelper.exists(incomingPath)) {
            throw new Error(`Download finished without producing a file for ${title}`);
        }

        // Same directory tree, so this is an atomic rename.
        fs.renameSync(incomingPath, finalPath);
        logger.info(`Added ${title} to the library`);
        return finalPath;
    }

    /**
     * Count a play towards the song's popularity.
     */
    recordPlay(title) {
        const score = this.stats.recordPlay(this.keyFromTitle(title));
        logger.info(`Popularity of ${title}: ${score.toFixed(2)} (kept from ${CACHE_KEEP_MIN_SCORE})`);
    }

    /**
     * Path a track can play from right now, or null if its file is gone.
     */
    resolveTrackPath(track) {
        if (!track?.url) return null;
        if (fsHelper.exists(track.url)) return track.url;
        if (track.urlType === 'fallback') return null;

        const candidates = [this.getCachedPath(this.cacheKeyFromPath(track.url))];
        if (track.title) candidates.push(this.getCachedPath(track.title));
        return candidates.find((candidate) => fsHelper.exists(candidate)) ?? null;
    }

    scheduleCleanup() {
        if (this.cleanupTimer) return;
        this.cleanupTimer = setTimeout(() => {
            this.cleanupTimer = null;
            this.cleanup();
        }, CLEANUP_DEBOUNCE_MS);
        this.cleanupTimer.unref?.();
    }

    getPinnedKeys() {
        if (!this.pinnedPathsProvider) return null;

        const now = Date.now();
        const keys = new Set(this.inFlight.keys());
        for (const [key, expiresAt] of this.leases) {
            if (expiresAt > now) keys.add(key);
            else this.leases.delete(key);
        }
        try {
            for (const filePath of this.pinnedPathsProvider()) {
                if (filePath) keys.add(this.cacheKeyFromPath(filePath));
            }
        } catch (error) {
            logger.error(`Could not list tracks in use; skipping cleanup: ${error.message}`);
            return null;
        }
        return keys;
    }

    listLibrary() {
        return fs.readdirSync(this.cacheDir, { withFileTypes: true })
            .filter((entry) => entry.isFile() && entry.name.endsWith('.mp3'))
            .map((entry) => {
                const filePath = `${this.cacheDir}/${entry.name}`;
                const stat = fs.statSync(filePath);
                return {
                    path: filePath,
                    key: this.cacheKeyFromPath(entry.name),
                    size: stat.size,
                    modifiedAt: stat.mtimeMs,
                };
            });
    }

    cleanup() {
        try {
            this.ensureCacheDirectory();
            this.cleanupIncoming();

            const pinned = this.getPinnedKeys();
            if (!pinned) return;

            const now = Date.now();
            const remaining = [];

            for (const file of this.listLibrary()) {
                const score = this.stats.score(file.key, now);

                if (!pinned.has(file.key) && score < CACHE_KEEP_MIN_SCORE) {
                    this.removeFromLibrary(file, `not popular enough (score ${score.toFixed(2)})`);
                    continue;
                }
                remaining.push({ ...file, score, pinned: pinned.has(file.key) });
            }

            // Only songs kept for replay count against the limit; songs in use are
            // needed regardless, so a limit of 0 simply keeps nothing extra.
            const evictable = remaining
                .filter((file) => !file.pinned)
                .sort((a, b) => a.score - b.score || a.modifiedAt - b.modifiedAt);
            let keptSize = evictable.reduce((sum, file) => sum + file.size, 0);

            while (keptSize > this.maxCacheSize && evictable.length > 0) {
                const file = evictable.shift();
                if (this.removeFromLibrary(file, `kept songs over ${(this.maxCacheSize / 1024 / 1024).toFixed(0)}MB`)) {
                    keptSize -= file.size;
                    remaining.splice(remaining.indexOf(file), 1);
                }
            }

            this.stats.prune(new Set([...remaining.map((file) => file.key), ...pinned]), now);
            const inUse = remaining.filter((file) => file.pinned).length;
            logger.info(`Library: ${remaining.length - inUse} kept songs (${(keptSize / 1024 / 1024).toFixed(2)}MB of ${(this.maxCacheSize / 1024 / 1024).toFixed(0)}MB), ${inUse} in use`);
        } catch (error) {
            logger.error(`Error cleaning cache: ${error.message}`);
        }
    }

    /**
     * Leftovers of downloads that died midway. Partial files are named after the
     * download tool's own scheme, so with nothing in flight the folder is simply
     * emptied; otherwise only entries too old to belong to a live download go.
     */
    cleanupIncoming() {
        const now = Date.now();
        for (const name of fs.readdirSync(this.incomingDir)) {
            const filePath = `${this.incomingDir}/${name}`;
            try {
                const stale = now - fs.statSync(filePath).mtimeMs > CACHE_INCOMING_STALE_MS;
                if (this.inFlight.size === 0 || stale) {
                    fs.rmSync(filePath, { recursive: true, force: true });
                }
            } catch (error) {
                logger.warn(`Could not remove partial download ${filePath}: ${error.message}`);
            }
        }
    }

    removeFromLibrary(file, reason) {
        try {
            fsHelper.delete(file.path);
            logger.info(`Removed ${path.basename(file.path)} from the library: ${reason}`);
            return true;
        } catch (error) {
            logger.error(`Failed to remove ${file.path}: ${error.message}`);
            return false;
        }
    }

    removeQuietly(filePath) {
        try {
            if (fsHelper.exists(filePath)) fsHelper.delete(filePath);
        } catch {
            // A stale partial file that cannot be removed is overwritten by the download.
        }
    }
}

const cacheManager = new CacheManager();
export default cacheManager;
