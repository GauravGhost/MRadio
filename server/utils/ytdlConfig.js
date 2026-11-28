import { getCookiesPath } from './utils.js';
import fs from 'fs';

/**
 * Shared yt-dlp options.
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
