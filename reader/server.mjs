import { spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import http from "node:http";
import { isIPv4 } from "node:net";
import path from "node:path";
import { parseArgs } from "node:util";
import { WebSocketServer } from "ws";

const { values } = parseArgs({ options: {
    pdf: { type: "string", default: "out/ish-x86.pdf" },
    port: { type: "string", default: "8080" },
    forward: { type: "string", multiple: true, default: [] },
} });
function portNumber(value) {
    if (!/^\d+$/.test(value) || +value < 1 || +value > 65535) throw Error("Invalid port: " + value);
    return Number(value);
}
const port = portNumber(values.port);
const host = `127.0.0.1:${port}`;
const origin = `http://${host}`;
const forwards = values.forward.map(value => {
    const [protocol, address, hostPort, guestPort, ...extra] = value.split(":");
    if (!["tcp", "udp"].includes(protocol) || !isIPv4(address) || extra.length) {
        throw Error("--forward expects tcp|udp:HOST_IPV4:HOST_PORT:GUEST_PORT");
    }
    return `hostfwd=${protocol}:${address}:${portNumber(hostPort)}-10.0.2.15:${portNumber(guestPort)}`;
});
const doc = path.resolve(values.pdf);
await stat(doc);
const routes = new Map([
    ["/", ["index.html", "text/html"]],
    ["/reader.mjs", ["reader.mjs", "text/javascript"]],
    ["/system-disk.js", ["system-disk.js", "text/javascript"]],
    ["/terminal-keys.js", ["terminal-keys.js", "text/javascript"]],
    ["/extra-keys.json", ["extra-keys.json", "application/json"]],
    ["/style.css", ["style.css", "text/css"]],
    ["/pdf.mjs", ["node_modules/pdfjs-dist/build/pdf.mjs", "text/javascript"]],
    ["/pdf.worker.mjs", ["node_modules/pdfjs-dist/build/pdf.worker.mjs", "text/javascript"]],
    ["/libv86.mjs", ["node_modules/v86/build/libv86.mjs", "text/javascript"]],
    ["/v86.wasm", ["node_modules/v86/build/v86.wasm", "application/wasm"]],
    ["/v86-fallback.wasm", ["node_modules/v86/build/v86-fallback.wasm", "application/wasm"]],
    ["/xterm.mjs", ["node_modules/@xterm/xterm/lib/xterm.mjs", "text/javascript"]],
    ["/xterm.css", ["node_modules/@xterm/xterm/css/xterm.css", "text/css"]],
    ["/guest.pdf", [doc, "application/pdf"]],
]);

const server = http.createServer(async (req, res) => {
    const file = routes.get(req.url.split("?", 1)[0]);
    if (req.headers.host !== host || req.method !== "GET" || !file) {
        res.writeHead(404).end();
        return;
    }
    const filename = path.resolve(import.meta.dirname, file[0]);
    try {
        const info = await stat(filename);
        res.writeHead(200, { "Content-Type": file[1], "Content-Length": info.size,
                             "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store" });
        createReadStream(filename).on("error", () => res.destroy()).pipe(res);
    } catch {
        res.writeHead(404).end();
    }
});

const maxFrame = 65535;
const sockets = new WebSocketServer({ noServer: true, maxPayload: maxFrame, perMessageDeflate: false });
let active = false;
server.on("upgrade", (req, socket, head) => {
    if (req.url !== "/ethernet" || req.headers.origin !== origin || req.headers.host !== host) {
        socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    } else if (active) {
        socket.end("HTTP/1.1 409 Conflict\r\nConnection: close\r\n\r\n");
    } else {
        sockets.handleUpgrade(req, socket, head, ws => sockets.emit("connection", ws));
    }
});

sockets.on("connection", ws => {
    active = true;
    // The empty QEMU machine only connects the Ethernet socket to user-mode NAT.
    const nat = spawn("qemu-system-i386", [
        "-machine", "none", "-nodefaults", "-display", "none", "-monitor", "none",
        "-netdev", "socket,id=wire,fd=3",
        "-netdev", ["user,id=nat", ...forwards].join(","),
        "-netdev", "hubport,id=guestport,hubid=0,netdev=wire",
        "-netdev", "hubport,id=natport,hubid=0,netdev=nat",
    ], { stdio: ["ignore", "ignore", "inherit", "pipe"] });
    const wire = nat.stdio[3];
    let pending = Buffer.alloc(0);
    wire.on("data", chunk => {
        if (ws.readyState !== ws.OPEN) return;
        pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
        while (pending.length >= 4 && ws.readyState === ws.OPEN) {
            const length = pending.readUInt32BE();
            if (length < 14 || length > maxFrame) return ws.close(1002, "Invalid Ethernet frame");
            if (pending.length < length + 4) break;
            if (ws.bufferedAmount > 4 * 1024 * 1024) return ws.close(1013, "Reader too slow");
            ws.send(pending.subarray(4, 4 + length));
            pending = pending.subarray(4 + length);
        }
    });
    ws.on("message", (frame, binary) => {
        if (!binary || frame.length < 14) return ws.close(1002, "Expected an Ethernet frame");
        const packet = Buffer.allocUnsafe(4 + frame.length);
        packet.writeUInt32BE(frame.length);
        frame.copy(packet, 4);
        if (!wire.write(packet)) ws.pause();
    });
    wire.on("drain", () => ws.resume());
    wire.on("error", () => ws.close(1011, "Network relay stopped"));
    nat.on("error", err => console.error(err.message));
    nat.on("close", () => {
        active = false;
        ws.close(1011, "Network relay stopped");
    });
    ws.on("error", () => ws.terminate());
    ws.on("close", () => { wire.destroy(); nat.kill(); });
    const stop = () => nat.kill();
    process.once("exit", stop);
    nat.once("close", () => process.off("exit", stop));
});
server.listen(port, "127.0.0.1", () => console.log(`Open ${origin} (document: ${doc})`));
for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => process.exit(0));
