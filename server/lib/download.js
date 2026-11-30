import ytdl from 'youtube-dl-exec';
import yts from 'yt-search'
import fs from 'fs';
import path from 'path';
import logger from '../utils/logger.js';
import ffmpeg from 'fluent-ffmpeg';
import { getFfmpegPath, getCookiesPath } from '../utils/utils.js';
import axios from 'axios';
import fsHelper from '../utils/helper/fs-helper.js';
import { GANAA_REQUEST_HEADERS } from '../utils/constant.js';
import { createDownloadLinks } from '../utils/crypto.js';

ffmpeg.setFfmpegPath(getFfmpegPath());
class MyDownloader {
    
    async testCookies() {
        try {
            const cookiesPath = getCookiesPath();
            logger.info('Testing YouTube cookies...');
            
            // Test with a known age-restricted video that requires authentication
            const testUrl = 'https://www.youtube.com/watch?v=tPx-7Grk_UY';
            const result = await ytdl(testUrl, {
                dumpSingleJson: true,
                cookies: cookiesPath,
                verbose: true
            });
            
            logger.info('YouTube cookies are working correctly');
            return true;
        } catch (error) {
            logger.error('YouTube cookie test failed:', error);
            return false;
        }
    }

    async getVideoDetail(name, artistName) {
        try {
            const r = await yts({ query: `${name} - ${artistName} official audio song music`, category: 'music' });
            if (r.videos?.length === 0) {
                throw new Error('No video found for the given name and artist');
            }

            return r.videos[0];
        } catch (error) {
            logger.error("Error getting details: " + error.message);
            throw error;
        }
    }

    // Download methods write a finished mp3 to outputFilePath. Library lookups,
    // de-duplication and the final move are handled by CacheManager.acquire().

    async downloadVideo(url, title, outputFilePath) {
        logger.info(`Downloading ${title} to ${outputFilePath}`);
        try {
            const { getYtDlpOptions } = await import('../utils/ytdlConfig.js');
            const options = getYtDlpOptions({
                output: outputFilePath,
                extractAudio: true,
                audioFormat: 'mp3',
                audioQuality: 6,
                preferFreeFormats: true,
                // Don't pass `verbose: false`: youtube-dl-exec turns it into
                // `--no-verbose`, which yt-dlp rejects. Non-verbose is the default.
                ffmpegLocation: getFfmpegPath()
            });

            try {
                logger.info(`Attempting download of ${title} using yt-dlp config`);
                await ytdl(url, options);
                logger.info(`Successfully downloaded ${title}`);
            } catch (error) {
                logger.warn(`Download failed: ${error.message}`);
                throw new Error(`Download method failed. Last error: ${error.message}`);
            }

            return { url: outputFilePath }

        } catch (error) {
            logger.error(`Error downloading ${title}:`, error);
            throw error;
        }
    }

    async downloadFromUrl(url, title, outputFilePath) {
        const tempFile = path.join(path.dirname(outputFilePath), `temp_${path.basename(outputFilePath)}`);

        try {
            logger.info(`Downloading ${title} from URL to ${outputFilePath}`);
            const response = await axios({
                method: 'get',
                url: url,
                responseType: 'stream'
            });

            const writer = fs.createWriteStream(tempFile);
            response.data.pipe(writer);

            await new Promise((resolve, reject) => {
                writer.on('finish', resolve);
                writer.on('error', reject);
            });

            await new Promise((resolve, reject) => {
                ffmpeg(tempFile)
                    .toFormat('mp3')
                    .audioQuality(6)
                    .on('end', () => {
                        fs.unlink(tempFile, (err) => {
                            if (err) logger.error('Error deleting temp file:', err);
                        });
                        logger.info(`Successfully downloaded ${title} to ${outputFilePath}`);
                        resolve();
                    })
                    .on('error', (err) => {
                        fs.unlink(tempFile, () => {
                            reject(err);
                        });
                    })
                    .save(outputFilePath);
            });

            return { url: outputFilePath };
        } catch (error) {
            logger.error(`Error downloading ${title}:`, error);
            if (fsHelper.exists(tempFile)) {
                fsHelper.delete(tempFile);
                logger.info(`Cleaned up temp file: ${tempFile}`);
            }
            throw error;
        }
    }

    // The "soundcloud" search runs through YouTube (ytsearch), so these URLs are
    // usually youtube.com. Let yt-dlp download them itself: a googlevideo URL from
    // --get-url is tied to yt-dlp's client/headers and returns 403 when fetched by axios.
    async downloadSoundCloud(url, title, outputFilePath){
        return await this.downloadVideo(url, title, outputFilePath)
    }

    async downloadJioSaavn(url, title, outputFilePath){
        const streamUrl = createDownloadLinks(url)[3].url;
        return await this.downloadFromUrl(streamUrl, title, outputFilePath)
    }

    async downloadGaana(url, title, outputFilePath) {
        logger.info(`Downloading ${title} from Gaana HLS to ${outputFilePath}`);

        try {
            await new Promise((resolve, reject) => {
                ffmpeg(url)
                    .inputOptions(['-user_agent', GANAA_REQUEST_HEADERS['User-Agent']])
                    .noVideo()
                    .audioCodec('libmp3lame')
                    .audioBitrate('128k')
                    .audioChannels(2)
                    .audioFrequency(44100)
                    .format('mp3')
                    .on('end', () => {
                        logger.info(`Successfully downloaded ${title} to ${outputFilePath}`);
                        resolve();
                    })
                    .on('error', (err) => {
                        reject(err);
                    })
                    .save(outputFilePath);
            });

            return { url: outputFilePath };
        } catch (error) {
            logger.error(`Error downloading ${title}:`, error.message);
            if (fsHelper.exists(outputFilePath)) {
                fsHelper.delete(outputFilePath);
            }
            throw error;
        }
    }
}

export default MyDownloader;
