import winston from 'winston';
import DailyRotateFile from 'winston-daily-rotate-file';
import path from 'path';
import { redactValue } from './redact.js';

// Runs before every transport so no credential reaches a log file or the console.
const redactFormat = winston.format((info) => {
    for (const key of Object.keys(info)) {
        if (key === 'level' || key === 'timestamp') continue;
        info[key] = redactValue(info[key]);
    }
    return info;
});

const customFormat = winston.format.combine(
    winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }),
    winston.format.json(),
    winston.format.printf((info) => {
        const base = `${info.timestamp} [${info.level.toUpperCase()}]: ${info.message}`;

        if (Object.keys(info).length > 3) { 
            const meta = { ...info };
            delete meta.timestamp;
            delete meta.level;
            delete meta.message;

            // Handle circular references in metadata
            const getCircularReplacer = () => {
                const seen = new WeakSet();
                return (key, value) => {
                    if (typeof value === "object" && value !== null) {
                        if (seen.has(value)) {
                            return "[Circular]";
                        }
                        seen.add(value);
                    }
                    return value;
                };
            };
            return `${base} | metadata: ${JSON.stringify(meta, getCircularReplacer())}`;
        }

        return base;
    })
);

const consoleFormat = winston.format.combine(
    winston.format.colorize(),
    winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }),
    winston.format.printf((info) => {
        const base = `${info.timestamp} [${info.level}]: ${info.message}`;

        if (Object.keys(info).length > 3) {
            const meta = { ...info };
            delete meta.timestamp;
            delete meta.level;
            delete meta.message;
            // Handle circular references in metadata
            const getCircularReplacer = () => {
                const seen = new WeakSet();
                return (key, value) => {
                    if (typeof value === "object" && value !== null) {
                        if (seen.has(value)) {
                            return "[Circular]";
                        }
                        seen.add(value);
                    }
                    return value;
                };
            };
            return `${base} | metadata: ${JSON.stringify(meta, getCircularReplacer(), 2)}`;
        }

        return base;
    })
);

const logsDir = path.join(process.cwd(), 'logs');
const errorLogsDir = path.join(logsDir, 'errors');

const combinedFileTransport = new DailyRotateFile({
    dirname: logsDir,
    filename: '%DATE%-combined.log',
    datePattern: 'YYYY-MM-DD',
    zippedArchive: true,
    maxSize: '20m',
    maxFiles: '4d',
    format: customFormat
});

const errorFileTransport = new DailyRotateFile({
    dirname: errorLogsDir,
    filename: '%DATE%-error.log',
    datePattern: 'YYYY-MM-DD',
    zippedArchive: true,
    maxSize: '20m',
    maxFiles: '4d',
    level: 'error',
    format: customFormat
});

const consoleTransport = new winston.transports.Console({
    format: consoleFormat
});

const getTransports = () => {
    const transports = [];

    if (process.env.NODE_ENV === 'production') {
        transports.push(combinedFileTransport);
        transports.push(errorFileTransport);
    }
    else {
        transports.push(consoleTransport);
        transports.push(combinedFileTransport);
        transports.push(errorFileTransport);
    }

    return transports;
};

const logger = winston.createLogger({
    level: process.env.LOG_LEVEL || 'info',
    format: redactFormat(),
    transports: getTransports()
});

[combinedFileTransport, errorFileTransport].forEach(transport => {
    transport.on('error', (error) => {
        console.error('Error writing to log file:', error);
    });
});

process.on('uncaughtException', (error) => {
    logger.error('Uncaught Exception:', error);
    process.exit(1);
});

process.on('unhandledRejection', (reason, promise) => {
    logger.error('Unhandled Rejection at:', promise, 'reason:', reason);
});

export default logger;
