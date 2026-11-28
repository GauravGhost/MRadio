import fsHelper from "./helper/fs-helper.js";
import fs from 'fs';
import { token_set_ratio } from 'fuzzball';
import { AUTH_TOKEN_LOCATION, SONG_QUEUE_LOCATION, BLOCK_LIST_LOCATION, DEFAULT_PLAYLIST_METADATA_LOCATION, DEFAULT_PLAYLIST_LOCATION, DEFAULT_PLAYLIST_SEED_DATA, COMMON_CONFIG_LOCATION } from "./constant.js";
import logger from "./logger.js";
import secret from "./secret.js";
import ffmpegStatic from 'ffmpeg-static';
import pathHelper from "./helper/path-helper.js";
import { createDownloadLinks } from "./crypto.js";
import SoundCloud from "../lib/soundcloud.js";
/**
 * ====================
 * Common Utils
 * ====================
 */

export const getFfmpegPath = () => {
    const env = secret.FFMPEG_ENV;
    if (env === 'production') {
        return '/usr/bin/ffmpeg';
    } else if (env === 'development') {
        return ffmpegStatic;
    } else {
        throw new Error("Unknown environment");
    }
}

function calculateSimilarity(str1, str2) {
    const similarity = token_set_ratio(str1, str2);
    return similarity;
}
export const getCookiesPath = () => {
    logger.info("Fetching the cookies")
    const cookiesPath = pathHelper.join('config', 'cookies.txt');
    const isExist = fsHelper.exists(cookiesPath);
    
    if (!isExist) {
        const directoryPath = pathHelper.getDir(cookiesPath);
        if (!fsHelper.exists(directoryPath)) {
            fsHelper.createDirectory(directoryPath);
        }
        fs.writeFileSync(cookiesPath, '');
        logger.info('Created new empty cookies.txt file');
    }
    
    return cookiesPath;
}

export const getQueueListJson = () => {
    return fsHelper.readFromJson(SONG_QUEUE_LOCATION, []);
}
export const saveQueueListJson = (data) => {
    return fsHelper.writeToJson(SONG_QUEUE_LOCATION, data);
}

export const getTokenListJson = () => {
    return fsHelper.readFromJson(AUTH_TOKEN_LOCATION, []);
}

export const saveTokenListJson = (data) => {
    return fsHelper.writeToJson(AUTH_TOKEN_LOCATION, data);
}

export const getBlockListJson = () => {
    return fsHelper.readFromJson(BLOCK_LIST_LOCATION, []);
}

export const saveBlockListJson = (data) => {
    return fsHelper.writeToJson(BLOCK_LIST_LOCATION, data);
}

export const getDefaultPlaylistJson = () => {
    return fsHelper.readFromJson(DEFAULT_PLAYLIST_LOCATION, []);
}
export const saveDefaultPlaylistJson = (data) => {
    return fsHelper.writeToJson(DEFAULT_PLAYLIST_LOCATION, data);
}

export const getDefaultPlaylistMetadataJson = () => {
    return fsHelper.readFromJson(DEFAULT_PLAYLIST_METADATA_LOCATION, []);
}
export const saveDefaultPlaylistMetadataJson = (data) => {
    return fsHelper.writeToJson(DEFAULT_PLAYLIST_METADATA_LOCATION, data);
}

const NAMED_ENTITIES = { amp: "&", quot: "\"", apos: "'", lt: "<", gt: ">", nbsp: " " };

/**
 * Decodes HTML entities in a title. Some providers (e.g. JioSaavn) return
 * titles like `From &quot;Awarapan 2&quot;`.
 */
export const decodeHtmlEntities = (value) => {
    if (typeof value !== "string" || !value.includes("&")) return value;
    // Two passes handle double-encoded input such as `&amp;quot;`.
    let out = value;
    for (let i = 0; i < 2; i++) {
        out = out.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, code) => {
            if (code[0] === "#") {
                const num = code[1].toLowerCase() === "x" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
                return Number.isFinite(num) && num > 0 && num <= 0x10ffff ? String.fromCodePoint(num) : match;
            }
            return NAMED_ENTITIES[code.toLowerCase()] ?? match;
        });
    }
    return out;
};

export const getRandomNumber = (min, max) => {
    return Math.floor(Math.random() * (max - min + 1)) + min;
}
export const durationFormatter = (duration) => {
    if (typeof duration === "string" && duration.includes(":")) {
        return duration;
    }

    const numDuration = Number(duration);

    if (isNaN(numDuration)) {
        logger.info('Invalid duration, returning 00:00');
        return "00:00";
    }

    const minutes = Math.floor(numDuration / 60);
    const seconds = Math.floor(numDuration % 60);
    const formatted = `${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
    return formatted;
};

export const checkSimilarity = (original, found) => {
    const similarity = calculateSimilarity(original, found);
    return similarity;
};

export const isCleanMatch = (query, resultTitle) => {
    if (!resultTitle) return false;
    const queryLower = query.toLowerCase();
    const titleLower = resultTitle.toLowerCase();
    
    const unwantedKeywords = ['remix', 'mashup', 'cover', 'live', 'slowed', 'reverb', '8d', 'instrumental', 'karaoke', 'lofi', 'lo-fi', 'sped up', 'acoustic'];
    
    for (const keyword of unwantedKeywords) {
        // If the result title has the keyword, but the user DID NOT ask for it, it's a dirty match
        if (titleLower.includes(keyword) && !queryLower.includes(keyword)) {
            return false; 
        }
    }
    return true;
};

export const extractYoutubePlaylistId = (url) => {
    const urlParams = new URL(url).searchParams;
    const playlistId = urlParams.get('list');
    return playlistId;
}

export const addYoutubeVideoId = (videoId) => {
    const baseUrl = 'https://www.youtube.com/watch';
    const url = new URL(baseUrl);
    url.searchParams.set('v', videoId);
    return url.toString();
}

export const getCommonConfigJson = () => {
    return fsHelper.readFromJson(COMMON_CONFIG_LOCATION, {});
}

export const saveCommonConfigJson = (data) => {
    return fsHelper.writeToJson(COMMON_CONFIG_LOCATION, data);
}
