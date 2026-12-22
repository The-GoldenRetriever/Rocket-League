// Booster Ball server (optional): static file host + multiplayer rooms over WebSocket.
// Online play also works without it, peer-to-peer (see client/p2p.js).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { Hub } from '../shared/room.js';

const PORT = Number(process.env.PORT) || 8080;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// ───────────────────────────── Static files ─────────────────────────────

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
};
const ROUTES = {
  '/client/': 'client/index.html',
  '/client/index.html': 'client/index.html',
};

const server = http.createServer((req, res) => {
  const url = decodeURIComponent((req.url || '/').split('?')[0]);
  let rel = ROUTES[url];
  if (!rel && (url.startsWith('/client/') || url.startsWith('/shared/'))) rel = url.slice(1);
  if (url === '/health') { res.writeHead(200); res.end('ok'); return; }
  // The page uses relative paths (so it also works on static hosts like GitHub Pages).
  if (url === '/' || url === '/client') { res.writeHead(302, { Location: '/client/' }); res.end(); return; }
  const file = rel && path.resolve(ROOT, rel);
  if (!file || !file.startsWith(ROOT + path.sep)) { res.writeHead(404); res.end('Not found'); return; }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); res.end('Not found'); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
});

// ───────────────────────────── Connections ─────────────────────────────

const hub = new Hub();
const wss = new WebSocketServer({ server, maxPayload: 32 * 1024 });

wss.on('connection', (ws, req) => {
  if (req.socket.setNoDelay) req.socket.setNoDelay(true);
  const client = hub.connect({ send: (text) => { if (ws.readyState === 1) ws.send(text); } });
  ws.on('message', (raw) => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    hub.message(client, m);
  });
  ws.on('close', () => hub.disconnect(client));
});

server.listen(PORT, () => {
  console.log(`Booster Ball server running → http://localhost:${PORT}`);
});
