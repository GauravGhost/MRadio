import fs from "node:fs";
import path from "node:path";
import logger from "../utils/logger.js";
import fsHelper from "../utils/helper/fs-helper.js";
import { CACHE_POPULARITY_HALF_LIFE_MS, TRACK_STATS_LOCATION } from "../utils/constant.js";

// Entries this faint (and with no file kept for them) are forgotten to keep the file small.
const FORGET_BELOW_SCORE = 0.05;

/**
 * Remembers how popular each song is, so the cache keeps only songs that get
 * played again. Popularity is a decaying play count: every play adds 1, and the
 * total halves every CACHE_POPULARITY_HALF_LIFE_MS. Recent repeats therefore
 * count for more than a burst of plays months ago.
 */
class TrackStatsStore {
    constructor(filePath = TRACK_STATS_LOCATION, halfLifeMs = CACHE_POPULARITY_HALF_LIFE_MS) {
        this.filePath = path.join(process.cwd(), filePath);
        this.halfLifeMs = halfLifeMs;
        this.entries = this.load();
    }

    load() {
        try {
            if (!fsHelper.exists(this.filePath)) return {};
            const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
            return parsed && typeof parsed === "object" ? parsed : {};
        } catch (error) {
            logger.warn(`[TrackStats] Ignoring unreadable stats file: ${error.message}`);
            return {};
        }
    }

    save() {
        try {
            fsHelper.createDirectory(path.dirname(this.filePath));
            const tempPath = `${this.filePath}.tmp`;
            fs.writeFileSync(tempPath, JSON.stringify(this.entries), "utf8");
            fs.renameSync(tempPath, this.filePath);
        } catch (error) {
            logger.error(`[TrackStats] Failed to save stats: ${error.message}`);
        }
    }

    decayed(entry, now) {
        const age = Math.max(0, now - entry.updatedAt);
        return entry.score * 0.5 ** (age / this.halfLifeMs);
    }

    has(key) {
        return Object.hasOwn(this.entries, key);
    }

    score(key, now = Date.now()) {
        const entry = this.entries[key];
        return entry ? this.decayed(entry, now) : 0;
    }

    recordPlay(key, now = Date.now()) {
        const entry = this.entries[key];
        const score = (entry ? this.decayed(entry, now) : 0) + 1;
        this.entries[key] = {
            score,
            updatedAt: now,
            plays: (entry?.plays ?? 0) + 1,
        };
        this.save();
        return score;
    }

    /**
     * Drop faded entries for songs no longer on disk.
     */
    prune(keepKeys, now = Date.now()) {
        let changed = false;
        for (const [key, entry] of Object.entries(this.entries)) {
            if (!keepKeys.has(key) && this.decayed(entry, now) < FORGET_BELOW_SCORE) {
                delete this.entries[key];
                changed = true;
            }
        }
        if (changed) this.save();
    }
}

export default TrackStatsStore;
