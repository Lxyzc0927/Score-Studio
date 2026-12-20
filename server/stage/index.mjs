import { createServer } from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import { readCatalog } from "./catalog.mjs";
import { createPlayer } from "./synth.mjs";

const { STAGE_ROOT, STAGE_ORIGIN, STAGE_SOCKET } = process.env;
if (!STAGE_ROOT || !STAGE_ORIGIN || !STAGE_SOCKET) throw Error("请配置音库目录、网页来源和服务套接字");
const { banks,lookup } = await readCatalog(STAGE_ROOT);
const catalog = JSON.stringify({ banks });
const server = createServer((req,res) => {
  res.setHeader("Cache-Control","no-store");
  if (req.method !== "GET" || req.url !== "/api/stage/catalog") return res.writeHead(404).end();
  res.writeHead(200,{ "Content-Type":"application/json; charset=utf-8" }).end(catalog);
});
const sockets = new WebSocketServer({ noServer:true, maxPayload:256, perMessageDeflate:false });
server.on("upgrade",(req,socket,head) => {
  if (req.url !== "/api/stage/play" || req.headers.origin !== STAGE_ORIGIN || sockets.clients.size >= 4) {
    return socket.destroy();
  }
  sockets.handleUpgrade(req,socket,head,ws => {
    let player = null, selected = false, closed = false, count = 0;
    let last = Date.now(), alive = true;
    const clock = setInterval(() => {
      if (!player || ws.readyState !== WebSocket.OPEN) return;
      if (ws.bufferedAmount > 128_000) return ws.close(1013);
      try {
        const frame = player.frame();
        if (frame) ws.send(frame);
      } catch { ws.close(1011); }
    },20);
    const limit = setInterval(() => { count = 0; },1000);
    const ping = setInterval(() => {
      const idle = Date.now() - last;
      if (!alive || (!selected && idle > 10000) || idle > 180000) return ws.terminate();
      alive = false;
      ws.ping();
    },15000);
    ws.on("pong",() => { alive = true; });
    ws.on("error",() => ws.terminate());
    ws.on("close",() => {
      closed = true;
      clearInterval(clock);
      clearInterval(limit);
      clearInterval(ping);
      player?.destroy();
    });
    ws.on("message",async (raw,binary) => {
      if (binary || ++count > 160) return ws.close(1008);
      last = Date.now();
      try {
        const msg = JSON.parse(raw.toString());
        if (!selected && Array.isArray(msg) && msg[0] === "select" && lookup.has(msg[1])) {
          selected = true;
          const next = await createPlayer(lookup.get(msg[1]));
          if (closed || ws.readyState !== WebSocket.OPEN) return next.destroy();
          player = next;
          ws.send(JSON.stringify({ ready:msg[1] }));
          return;
        }
        if (!player?.accept(msg)) ws.close(1008);
      } catch {
        ws.close(1011);
      }
    });
  });
});
server.listen(STAGE_SOCKET,() => console.log("云端音色已就绪",lookup.size));
