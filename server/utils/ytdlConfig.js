import { getCookiesPath } from './utils.js';
import fs from 'fs';

/**
 * Shared yt-dlp options. YouTube client selection is left to yt-dlp's defaults:
 * forcing a single client (e.g. ios) breaks whenever YouTube gates it behind PO
 * tokens, which surfaces as "Requested format is not available".
 */
export function getYtDlpOptions(extraOptions = {}) {
    const baseOptions = {
        noCheckCertificates: true,
        noWarnings: true,
        retries: 3,
        fragmentRetries: 3,
        jsRuntimes: 'node',
        ...extraOptions
    };

    // Check if we have cookies
    const cookiesPath = getCookiesPath();
    if (fs.existsSync(cookiesPath)) {
        const cookiesContent = fs.readFileSync(cookiesPath, 'utf8');
        const cookieLines = cookiesContent.split('\n').filter(line => 
            line.trim() && !line.startsWith('#') && line.includes('.youtube.com')
        );

        if (cookieLines.length > 0) {
            baseOptions.cookies = cookiesPath;
        }
    }

    return baseOptions;
}
