import fs from "fs";
import os from "os";
import path from "path";
import { randomUUID } from "crypto";
import MyDownloader from "../lib/download.js";
import { SOURCE_SEARCHERS } from "./metadataFetcherService.js";
import { DOWNLOADERS } from "./nextTrackFetcherService.js";
import { PROVIDERS } from "./metadataProviderService.js";
import commonConfigService from "./commonConfigService.js";
import { decodeHtmlEntities } from "../utils/utils.js";
import logger from "../utils/logger.js";

/**
 * Self-tests for download sources and metadata providers, so an admin can check from
 * the dashboard which integrations still work. Tests ignore the enabled/disabled flags:
 * a disabled source can be checked before it is switched back on.
 */

export const DEFAULT_TEST_QUERY = "Tum Hi Ho Arijit Singh";
const SEARCH_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 120_000;

const withTimeout = (promise, ms, label) => {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms / 1000}s`)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};

// Some clients (e.g. spotify-web-api-node) reject with objects whose useful text is nested.
const describeError = (error) => {
    if (!error) return "Unknown error";
    if (typeof error === "string") return error;
    if (error.code && error.syscall) {
        const target = path.basename(error.path || String(error.syscall).split(" ").pop() || "");
        if (error.code === "ENOENT") return `${target} is not installed on the radio server (ENOENT)`;
        return `${String(error.syscall).split(" ")[0]} ${target} failed (${error.code})`;
    }
    const nested = error.body?.error?.message || error.body?.error_description || error.body?.error;
    const message = typeof error.message === "string" && error.message !== "[object Object]" ? error.message : "";
    const detail = message || (typeof nested === "string" ? nested : "");
    if (error.statusCode) return detail ? `${detail} (HTTP ${error.statusCode})` : `Request rejected with HTTP ${error.statusCode}`;
    return detail || String(error);
};

const runStep = async (label, timeoutMs, fn) => {
    const startedAt = Date.now();
    try {
        const result = await withTimeout(Promise.resolve().then(fn), timeoutMs, label);
        return { ok: true, durationMs: Date.now() - startedAt, ...result };
    } catch (error) {
        return { ok: false, durationMs: Date.now() - startedAt, error: describeError(error) };
    }
};

const normalizeQuery = (query) => (typeof query === "string" && query.trim()) || DEFAULT_TEST_QUERY;

export const isKnownSource = (source) => Object.hasOwn(SOURCE_SEARCHERS, source);
export const isKnownMetadataProvider = (provider) => Object.hasOwn(PROVIDERS, provider);

/**
 * Searches one source, then downloads the top hit to a temp file and deletes it.
 */
export const testSource = async (source, rawQuery) => {
    const query = normalizeQuery(rawQuery);
    const testedAt = new Date().toISOString();
    let song = null;

    const search = await runStep("Search", SEARCH_TIMEOUT_MS, async () => {
        song = await SOURCE_SEARCHERS[source](query);
        if (!song?.url) {
            throw new Error(`No result for "${query}"`);
        }
        return { title: decodeHtmlEntities(song.title || ""), duration: song.duration ?? null };
    });

    let download;
    if (!search.ok) {
        download = { ok: false, skipped: true, durationMs: 0, error: "Skipped because search failed" };
    } else {
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "radio-source-test-"));
        const filePath = path.join(tempDir, `${randomUUID()}.mp3`);
        try {
            download = await runStep("Download", DOWNLOAD_TIMEOUT_MS, async () => {
                await DOWNLOADERS[source](new MyDownloader(), song, filePath);
                const bytes = fs.existsSync(filePath) ? fs.statSync(filePath).size : 0;
                if (bytes === 0) {
                    throw new Error("Download finished without producing audio");
                }
                return { bytes };
            });
        } finally {
            fs.rmSync(tempDir, { recursive: true, force: true });
        }
    }

    const ok = search.ok && download.ok;
    logger.info(`Source test '${source}' ${ok ? "passed" : "failed"}`, {
        query,
        searchError: search.error,
        downloadError: download.error,
    });

    return {
        source,
        query,
        ok,
        enabled: {
            search: commonConfigService.isSourceEnabled(source, "search"),
            download: commonConfigService.isSourceEnabled(source, "download"),
        },
        search,
        download,
        testedAt,
    };
};

/**
 * Asks one metadata provider to resolve a raw song request.
 */
export const testMetadataProvider = async (provider, rawQuery) => {
    const query = normalizeQuery(rawQuery);
    const testedAt = new Date().toISOString();
    const entry = PROVIDERS[provider];
    const configured = entry.isConfigured();

    const lookup = configured
        ? await runStep("Lookup", SEARCH_TIMEOUT_MS, async () => {
            const match = await entry.fetch(query);
            if (!match?.searchQuery) {
                throw new Error(`No match for "${query}"`);
            }
            return { title: match.title || "", artist: match.artist || "", searchQuery: match.searchQuery };
        })
        : { ok: false, durationMs: 0, error: "Not configured: API credentials are missing on the radio server" };

    logger.info(`Metadata provider test '${provider}' ${lookup.ok ? "passed" : "failed"}`, { query, error: lookup.error });

    return {
        provider,
        query,
        ok: lookup.ok,
        configured,
        enabled: commonConfigService.isMetadataProviderEnabled(provider),
        lookup,
        testedAt,
    };
};
