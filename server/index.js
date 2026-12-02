import express from "express";
import http from "http";
import socketManager from "./lib/socketManager.js";
import channelManager from "./lib/channelManager.js";
import router from "./api/router.js";
import Initializer from "./services/initializer.js";
import secret from "./utils/secret.js";
import logger from "./utils/logger.js";

const PORT = 9126;
const app = express();
const server = http.createServer(app);

// Behind a reverse proxy, set TRUST_PROXY (e.g. 1) so req.ip is the listener, not the proxy.
if (secret.TRUST_PROXY) {
    const hops = Number(secret.TRUST_PROXY);
    app.set("trust proxy", Number.isInteger(hops) ? hops : secret.TRUST_PROXY);
}

app.use(express.json());

app.get("/", function (req, res) {
    res.redirect('/api/channels');
});

(async () => {
    // 1. Initialize Initial Data
    await Initializer.init();

    // 2. Initialize Channel Manager & Persisted Channels
    await channelManager.init();

    // 3. Initialize Icecast streaming across all channels if configured
    const icecastConfig = {
        host: secret.ICECAST_HOST,
        port: secret.ICECAST_PORT,
        password: secret.ICECAST_PASSWORD,
        bitrate: secret.ICECAST_BITRATE || '128'
    };

    if (icecastConfig.host && icecastConfig.port && icecastConfig.password) {
        channelManager.setIcecastConfig(icecastConfig);
        logger.info(`Icecast multi-channel streaming enabled (host: ${icecastConfig.host}:${icecastConfig.port})`);
    } else {
        logger.info('Icecast not configured, direct HTTP streaming active for all channels');
    }


    // 4. Initialize socket.io
    socketManager.initialize(server);

    // 5. Mount API Routes
    app.use("/api", router);

    // Health check route alias
    app.get("/health", (req, res) => {
        res.redirect("/api/health");
    });

    // 6. Direct HTTP Audio Stream Handler
    // Open streams per client IP, so one client can't open hundreds of listeners.
    const streamsPerIp = new Map();
    const handleChannelStream = (req, res, channelId) => {
        const targetChannel = channelManager.getChannel(channelId);
        if (!targetChannel) {
            return res.status(404).json({ success: false, message: `Channel '${channelId}' not found` });
        }

        const ip = req.ip || req.socket.remoteAddress || "unknown";
        const open = streamsPerIp.get(ip) ?? 0;
        if (open >= secret.STREAM_MAX_PER_IP) {
            logger.warn(`Stream refused for ${ip}: ${open} streams already open`);
            return res.status(429).json({ success: false, message: "Too many open streams from this address" });
        }
        streamsPerIp.set(ip, open + 1);

        const { id, client } = targetChannel.addClient();

        res.set({
            "Content-Type": "audio/mp3",
            "Transfer-Encoding": "chunked",
        }).status(200);

        client.pipe(res);

        let released = false;
        const release = () => {
            if (released) return;
            released = true;
            const left = (streamsPerIp.get(ip) ?? 1) - 1;
            if (left > 0) streamsPerIp.set(ip, left);
            else streamsPerIp.delete(ip);
            targetChannel.removeClient(id);
        };
        req.on("close", release);
        // The channel dropped this listener (too slow, channel stopped): close the socket too.
        client.on("close", () => {
            release();
            if (!res.destroyed) res.destroy();
        });
    };

    // Named channel stream
    app.get("/stream/:channelId", (req, res) => handleChannelStream(req, res, req.params.channelId));

    // API channel stream alias
    app.get("/api/channels/:channelId/stream", (req, res) => handleChannelStream(req, res, req.params.channelId));


    server.listen(PORT, () => {
        console.log(`Radio Broadcast Server listening on port ${PORT}`);
        console.log(`Channel Stream Endpoint: http://localhost:${PORT}/stream/:channelId`);
    });
})();

export { };
