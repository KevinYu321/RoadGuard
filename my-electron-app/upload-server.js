const http = require("node:http");
const fs = require("node:fs/promises");
const path = require("node:path");

const chunkSize = 4 * 1024 * 1024;
const directory = path.join(__dirname, "uploads");
const busy = new Set();

async function sizeOf(file) {
    try {
        return (await fs.stat(file)).size;
    } catch (error) {
        if (error.code === "ENOENT") return 0;
        throw error;
    }
}

async function receive(req, file, offset, total) {
    const expected = Math.min(chunkSize, total - offset);
    const buffers = [];
    let length = 0;
    for await (const part of req) {
        length += part.length;
        if (length > expected) return 413;
        buffers.push(part);
    }
    if (length !== expected) return 400;
    await fs.mkdir(directory, { recursive: true });
    const completed = await sizeOf(file);
    if (completed) return completed === total ? 204 : 409;
    const partial = file + ".part";
    const received = await sizeOf(partial);
    if (received < offset) return 409;
    // Writing at an explicit offset also repairs an interrupted chunk on retry.
    if (received < offset + expected) {
        const handle = await fs.open(partial, received ? "r+" : "w");
        try {
            const data = Buffer.concat(buffers);
            let written = 0;
            while (written < length) {
                const result = await handle.write(data, written, length - written, offset + written);
                written += result.bytesWritten;
            }
        } finally {
            await handle.close();
        }
    }
    if (offset + expected === total) {
        if (await sizeOf(partial) !== total) return 409;
        await fs.rename(partial, file);
    }
    return 204;
}

http.createServer(async (req, res) => {
    const end = status => res.writeHead(status).end();
    if (req.headers.origin && req.headers.origin !== "null") return end(403);
    res.setHeader("Access-Control-Allow-Origin", "null");
    res.setHeader("Access-Control-Allow-Methods", "PUT, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    if (req.method === "OPTIONS") return end(204);
    const url = new URL(req.url, "http://127.0.0.1");
    const match = /^\/uploads\/([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/.exec(url.pathname);
    if (!match || req.method !== "PUT") return end(404);
    const offset = Number(url.searchParams.get("offset"));
    const total = Number(url.searchParams.get("total"));
    if (!url.searchParams.has("offset") || !Number.isSafeInteger(offset) || offset < 0 ||
        offset % chunkSize || !Number.isSafeInteger(total) || total <= offset) return end(400);
    const id = match[1];
    if (busy.has(id)) return end(409);
    busy.add(id);
    try {
        end(await receive(req, path.join(directory, id + ".mp4"), offset, total));
    } catch (error) {
        console.error(error.message);
        end(500);
    } finally {
        busy.delete(id);
    }
}).listen(8001, "127.0.0.1", () => console.log("影片接收服務已啟動 http://127.0.0.1:8001"));
