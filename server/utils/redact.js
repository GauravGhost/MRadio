/**
 * Scrubs credentials out of text before it reaches a log file or an API response.
 */

const REDACTED = "***";

// `scheme://user:password@host` -> `scheme://user:***@host`
const URL_CREDENTIALS = /([a-z][a-z0-9+.-]*:\/\/[^\s:/@]*:)[^\s@/]+@/gi;

// Env vars whose values must never appear in output, wherever they are embedded.
const SECRET_ENV_KEYS = [
    "ICECAST_PASSWORD",
    "X_ADMIN_API_KEY",
    "X_ADMIN_TOKEN_KEY",
    "SPOTIFY_CLIEND_SECRET_ID",
    "SOUNDCLOUD_API_KEY",
];

// Shorter values are too likely to match ordinary text.
const MIN_SECRET_LENGTH = 6;

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

let cachedKey = null;
let cachedPattern = null;

const getSecretPattern = () => {
    const values = SECRET_ENV_KEYS
        .map((key) => process.env[key])
        .filter((value) => typeof value === "string" && value.length >= MIN_SECRET_LENGTH);

    const key = values.join("\u0000");
    if (key === cachedKey) return cachedPattern;

    // Match both the raw value and its URL-encoded form (as used in icecast:// URLs).
    const variants = new Set();
    for (const value of values) {
        variants.add(value);
        variants.add(encodeURIComponent(value));
    }

    cachedKey = key;
    cachedPattern = variants.size > 0
        ? new RegExp([...variants].sort((a, b) => b.length - a.length).map(escapeRegExp).join("|"), "g")
        : null;
    return cachedPattern;
};

export const redactSecrets = (text) => {
    if (typeof text !== "string" || text.length === 0) return text;

    let out = text.replace(URL_CREDENTIALS, `$1${REDACTED}@`);
    const secretPattern = getSecretPattern();
    if (secretPattern) {
        out = out.replace(secretPattern, REDACTED);
    }
    return out;
};

/**
 * Deep-copies a log value with every string redacted.
 */
export const redactValue = (value, seen = new WeakSet()) => {
    if (typeof value === "string") return redactSecrets(value);
    if (value === null || typeof value !== "object") return value;
    if (seen.has(value)) return "[Circular]";
    seen.add(value);

    if (Array.isArray(value)) {
        return value.map((item) => redactValue(item, seen));
    }

    const out = {};
    if (value instanceof Error) {
        // Own props of an Error are non-enumerable, so they are copied explicitly.
        out.name = value.name;
        out.message = redactSecrets(value.message);
        if (value.stack) out.stack = redactSecrets(value.stack);
    }
    for (const [key, item] of Object.entries(value)) {
        out[key] = redactValue(item, seen);
    }
    return out;
};
