import { getBlockListJson, saveBlockListJson, checkSimilarity } from "../utils.js";
import BaseQueueManager from "./baseQueueManager.js";
import logger from "../logger.js";

/**
 * Blocked songs. An entry with a `channelId` blocks the song on that channel only; an entry
 * without one (older entries, or blocked by an admin) blocks it on every channel.
 *
 * Every method takes a `channelId`:
 *  - a channel id → that channel's view: its own entries first, then the global ones (read-only).
 *  - null → the admin view: every entry, global ones created by default.
 */
export class BlockListError extends Error {
    constructor(message, status = 400) {
        super(message);
        this.status = status;
    }
}

const isGlobal = (item) => !item.channelId;

class BlockListManager extends BaseQueueManager {
    constructor() {
        super({
            readFunction: getBlockListJson,
            saveFunction: saveBlockListJson,
            validateFunction: (item) => {
                return typeof item === "object" && item.songName;
            },
            formatFunction: (item) => ({
                ...item,
                channelId: item.channelId || null,
                blockedAt: item.blockedAt || new Date().toISOString()
            })
        });
    }

    #isSimilarSong(songName1, songName2) {
        const similarity = checkSimilarity(songName1, songName2);
        return similarity >= 85;
    }

    /** Entries in the order the given view numbers them (1-based in the API). */
    #view(channelId) {
        if (!channelId) return this.items;
        return [
            ...this.items.filter(item => item.channelId === channelId),
            ...this.items.filter(isGlobal)
        ];
    }

    #remove(entry) {
        const index = this.items.indexOf(entry);
        if (index === -1) return null;
        return this.removeAtIndex(index + 1); // removeAtIndex is 1-based
    }

    #assertCanRemove(entry, channelId) {
        if (channelId && isGlobal(entry)) {
            throw new BlockListError(`'${entry.songName}' is blocked on every channel; only an admin can unblock it.`, 403);
        }
    }

    async blockSong(songName, requestedBy, channelId = null) {
        if (!songName) {
            throw new BlockListError("Song name is required");
        }
        if (this.isSongBlocked(songName, channelId)) {
            logger.warn(`Song already blocked: ${songName}`, { channelId });
            return "Song is already in block list.";
        }
        if (!channelId) {
            // A global block covers every channel: drop the per-channel copies.
            this.removeWhere(item => !isGlobal(item) && this.#isSimilarSong(item.songName, songName));
        }
        this.add({ songName, requestedBy, channelId, blockedAt: new Date().toISOString() });
        logger.info(`Blocked song: ${songName}`, { channelId: channelId ?? "all" });
        return "Blocked the song.";
    }

    async unblockSongBySongName(songName, channelId = null) {
        if (!songName) {
            throw new BlockListError("Song name is required");
        }
        const entry = this.#view(channelId).find(item => this.#isSimilarSong(item.songName, songName));
        if (!entry) {
            throw new BlockListError("Song not found in block list", 404);
        }
        this.#assertCanRemove(entry, channelId);
        this.#remove(entry);
        logger.info(`Unblocked song: ${entry.songName}`, { channelId: channelId ?? "admin" });
        return "Unblock Successful";
    }

    async unblockSongByIndex(index, channelId = null) {
        const entry = this.#view(channelId)[index - 1];
        if (!entry) {
            throw new BlockListError("Invalid index", 404);
        }
        this.#assertCanRemove(entry, channelId);
        this.#remove(entry);
        logger.info(`Unblocked song at index ${index}: ${entry.songName}`, { channelId: channelId ?? "admin" });
        return "Unblock Successful.";
    }

    /** Channel: clears that channel's own entries. Admin: clears everything. */
    async clearBlockList(channelId = null) {
        if (channelId) {
            this.removeWhere(item => item.channelId === channelId);
        } else {
            this.clear();
        }
        logger.info("Cleared block list", { channelId: channelId ?? "all" });
        return "Cleared the block list.";
    }

    async getAllBlockList(channelId = null) {
        return this.#view(channelId).map(item => ({ ...item, global: isGlobal(item) }));
    }

    /** Channel: blocked there or everywhere. No channel: blocked everywhere. */
    isSongBlocked(songName, channelId = null) {
        return this.items.some(item =>
            (isGlobal(item) || item.channelId === channelId) && this.#isSimilarSong(item.songName, songName)
        );
    }
}

export default BlockListManager;
