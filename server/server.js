// Thrustball server: static file host + authoritative multiplayer rooms over WebSocket.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { Game, decodeInput, encodeInput } from '../shared/game.js';
import { Bot, DIFFICULTIES } from '../shared/ai.js';
import { DT, EMPTY_INPUT } from '../shared/physics.js';

const PORT = Number(process.env.PORT) || 8080;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SNAPSHOT_EVERY = 4;        // ticks between snapshots (30 Hz)
const MAX_QUEUE = 8;             // buffered inputs per player before we drop old ones
const AUTHORITATIVE_EVENTS = new Set(['goal', 'demo', 'save', 'shot', 'kickoff', 'go', 'overtime', 'end', 'respawn']);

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

// ───────────────────────────── Rooms ─────────────────────────────

const rooms = new Map();
let nextClientId = 1;
let nextBotId = 1;

function makeCode() {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  let code;
  do { code = Array.from({ length: 4 }, () => A[Math.floor(Math.random() * A.length)]).join(''); } while (rooms.has(code));
  return code;
}

const clean = (s, n) => String(s ?? '').replace(/[^\w \-.!?'#@]/g, '').trim().slice(0, n);

// Shrink a snapshot for the wire: fewer decimals, quaternions kept precise.
function quantize(s) {
  const r2 = (v) => Math.round(v * 100) / 100, r4 = (v) => Math.round(v * 10000) / 10000;
  s.b = s.b.map(r2);
  s.stt = r2(s.stt); s.clk = Math.round(s.clk * 1000) / 1000;
  s.cars = s.cars.map((c) => c.map((v, i) => (typeof v !== 'number' ? v : i >= 8 && i <= 11 ? r4(v) : i >= 12 && i <= 14 ? r4(v) : r2(v))));
  return s;
}

class Room {
  constructor(host, opts) {
    this.code = makeCode();
    this.hostId = host.id;
    this.teamSize = clampInt(opts.teamSize, 1, 4, 2);
    this.difficulty = DIFFICULTIES[opts.difficulty] ? opts.difficulty : 'pro';
    this.matchLength = clampInt(opts.matchLength, 60, 600, 300);
    this.isPublic = opts.isPublic !== false;
    this.fastFlips = opts.fastFlips !== false;
    this.clients = new Map();   // id -> client
    this.started = false;
    this.game = null;
    this.bots = new Map();      // bot id -> Bot
    this.botNames = new Map();
    this.queues = new Map();    // human id -> [{seq, input}]
    this.lastInput = new Map(); // id -> input
    this.acks = new Map();      // human id -> last processed seq
    this.pendingEvents = [];
    this.tickCount = 0;
    this.loop = null;
    rooms.set(this.code, this);
  }

  teamCount(team) {
    let n = 0;
    for (const c of this.clients.values()) if (c.team === team) n++;
    return n;
  }

  join(client) {
    client.room = this;
    // Pick the emptier team.
    const team = this.teamCount(0) <= this.teamCount(1) ? 0 : 1;
    client.team = this.teamCount(team) < this.teamSize ? team : (this.teamCount(1 - team) < this.teamSize ? 1 - team : -1);
    this.clients.set(client.id, client);
    send(client, { t: 'joined', code: this.code, you: client.id });
    if (this.started && client.team >= 0) this.addHumanToGame(client);
    this.broadcastLobby();
    this.chat(null, `${client.name} joined`);
  }

  leave(client) {
    this.clients.delete(client.id);
    client.room = null;
    if (this.game && this.game.getPlayer(client.id)) {
      const p = this.game.getPlayer(client.id);
      this.game.removePlayer(client.id);
      this.queues.delete(client.id);
      this.acks.delete(client.id);
      if (this.clients.size) this.addBot(p.team);
    }
    if (!this.clients.size) { this.destroy(); return; }
    if (this.hostId === client.id) this.hostId = this.clients.keys().next().value;
    this.broadcastLobby();
    this.chat(null, `${client.name} left`);
  }

  destroy() {
    clearTimeout(this.loop);
    this.loop = null;
    rooms.delete(this.code);
  }

  setTeam(client, team) {
    if (team !== -1 && (team !== 0 && team !== 1)) return;
    if (team === client.team) return;
    if (team >= 0 && this.teamCount(team) >= this.teamSize) return;
    const old = client.team;
    client.team = team;
    if (this.started) {
      const p = this.game.getPlayer(client.id);
      if (p) { this.game.removePlayer(client.id); if (old >= 0) this.addBot(old); }
      if (team >= 0) this.addHumanToGame(client);
    }
    this.broadcastLobby();
  }

  addBot(team) {
    const id = `bot${nextBotId++}`;
    const names = ['Blaze', 'Nova', 'Rocket', 'Comet', 'Turbo', 'Pulse', 'Vector', 'Flux', 'Echo', 'Spark', 'Drift', 'Orbit'];
    const name = names[(nextBotId * 7) % names.length] + ' (CPU)';
    this.game.addPlayer({ id, name, team, bot: true, difficulty: this.difficulty });
    this.bots.set(id, new Bot(id, this.difficulty));
    this.botNames.set(id, name);
    return id;
  }

  addHumanToGame(client) {
    // Replace a bot on that team if the team is full.
    const team = client.team;
    const onTeam = this.game.teamPlayers(team);
    if (onTeam.length >= this.teamSize) {
      const bot = onTeam.find((p) => p.bot);
      if (!bot) { client.team = -1; return; }
      this.game.removePlayer(bot.id);
      this.bots.delete(bot.id);
    }
    this.game.addPlayer({ id: client.id, name: client.name, team, bot: false });
    this.queues.set(client.id, []);
    this.acks.set(client.id, client.lastSeq || 0);
  }

  start() {
    this.game = new Game({ teamSize: this.teamSize, matchLength: this.matchLength, fastFlips: this.fastFlips, seed: Math.floor(Math.random() * 1e9) });
    this.bots.clear();
    this.queues.clear();
    this.acks.clear();
    for (const c of this.clients.values()) if (c.team >= 0) this.addHumanToGame(c);
    for (const team of [0, 1]) {
      while (this.game.teamPlayers(team).length < this.teamSize) this.addBot(team);
    }
    this.game.resetKickoff();
    this.started = true;
    this.pendingEvents = [];
    this.broadcastLobby();
    this.broadcast({ t: 'start', config: this.config(), roster: this.roster(), snap: this.game.serialize() });
    this.lastTime = performance.now();
    this.acc = 0;
    clearTimeout(this.loop);
    this.runLoop();
  }

  config() {
    return { teamSize: this.teamSize, matchLength: this.matchLength, difficulty: this.difficulty, fastFlips: this.fastFlips };
  }

  roster() {
    return this.game.players.map((p) => ({ id: p.id, name: p.name, team: p.team, bot: p.bot }));
  }

  runLoop() {
    const now = performance.now();
    this.acc += Math.min(now - this.lastTime, 250);
    this.lastTime = now;
    const stepMs = DT * 1000;
    let steps = 0;
    while (this.acc >= stepMs && steps < 30) {
      this.acc -= stepMs;
      this.tick();
      steps++;
    }
    if (this.game) this.loop = setTimeout(() => this.runLoop(), 2);
  }

  tick() {
    const g = this.game;
    const inputs = new Map();
    for (const p of g.players) {
      if (p.bot) {
        const bot = this.bots.get(p.id);
        inputs.set(p.id, bot ? { ...bot.think(g, DT) } : EMPTY_INPUT);
      } else {
        const q = this.queues.get(p.id);
        if (q && q.length) {
          while (q.length > MAX_QUEUE) { const old = q.shift(); this.acks.set(p.id, old.seq); }
          const next = q.shift();
          this.lastInput.set(p.id, next.input);
          this.acks.set(p.id, next.seq);
        }
        inputs.set(p.id, this.lastInput.get(p.id) || EMPTY_INPUT);
      }
    }
    for (const [id, inp] of inputs) this.lastInput.set(id, inp);
    const wasEnded = g.state === 'ended';
    g.step(inputs);
    for (const e of g.events) if (AUTHORITATIVE_EVENTS.has(e.type)) this.pendingEvents.push(e);
    g.events.length = 0;
    this.tickCount++;
    if (this.tickCount % SNAPSHOT_EVERY === 0) this.sendSnapshot();
    if (!wasEnded && g.state === 'ended') {
      this.sendSnapshot();
      this.broadcastLobby();
    }
  }

  sendSnapshot() {
    const g = this.game;
    const s = quantize(g.serialize());
    if (!this.pendingEvents.length && this.tickCount % (SNAPSHOT_EVERY * 30) !== 0) delete s.stats;
    const inputs = {};
    for (const p of g.players) inputs[p.id] = encodeInput(this.lastInput.get(p.id) || EMPTY_INPUT);
    const queued = {};
    for (const [id, q] of this.queues) queued[id] = q.length;
    const msg = JSON.stringify({
      t: 'snap', s, acks: Object.fromEntries(this.acks), inp: inputs, q: queued, ev: this.pendingEvents, roster: this.rosterHash(),
    });
    this.pendingEvents = [];
    for (const c of this.clients.values()) if (c.ws.readyState === 1) c.ws.send(msg);
  }

  rosterHash() {
    return this.game.players.map((p) => p.id).join(',');
  }

  onInputs(client, list) {
    const q = this.queues.get(client.id);
    if (!q || !Array.isArray(list)) return;
    for (const item of list.slice(0, 32)) {
      if (!Array.isArray(item) || typeof item[0] !== 'number') continue;
      const seq = item[0];
      if (seq <= (client.lastSeq || 0)) continue;
      client.lastSeq = seq;
      const a = item.slice(1, 6).map((v) => clampInt(v, -100, 100, 0));
      a[4] = clampInt(item[5], 0, 7, 0);
      q.push({ seq, input: decodeInput(a) });
    }
  }

  chat(from, text, quick = false) {
    this.broadcast({ t: 'chat', from: from ? from.name : null, team: from ? from.team : -1, text, quick });
  }

  lobbyState() {
    return {
      code: this.code, host: this.hostId, teamSize: this.teamSize, difficulty: this.difficulty,
      matchLength: this.matchLength, started: this.started, ended: !!(this.game && this.game.state === 'ended'),
      isPublic: this.isPublic, fastFlips: this.fastFlips,
      players: [...this.clients.values()].map((c) => ({ id: c.id, name: c.name, team: c.team })),
      roster: this.game ? this.roster() : [],
    };
  }

  broadcastLobby() {
    this.broadcast({ t: 'lobby', room: this.lobbyState() });
  }

  broadcast(msg) {
    const data = JSON.stringify(msg);
    for (const c of this.clients.values()) if (c.ws.readyState === 1) c.ws.send(data);
  }
}

function clampInt(v, lo, hi, def) {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : def;
}

function send(client, msg) {
  if (client.ws.readyState === 1) client.ws.send(JSON.stringify(msg));
}

// ───────────────────────────── Connections ─────────────────────────────

const wss = new WebSocketServer({ server, maxPayload: 32 * 1024 });

wss.on('connection', (ws, req) => {
  if (req.socket.setNoDelay) req.socket.setNoDelay(true);
  const client = { id: `p${nextClientId++}`, ws, name: 'Player', team: -1, room: null, lastSeq: 0 };
  send(client, { t: 'welcome', id: client.id });

  ws.on('message', (raw) => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m.t !== 'string') return;
    const room = client.room;
    switch (m.t) {
      case 'hello':
        client.name = clean(m.name, 16) || `Player${client.id.slice(1)}`;
        break;
      case 'ping':
        send(client, { t: 'pong', c: m.c });
        break;
      case 'list':
        send(client, {
          t: 'rooms',
          rooms: [...rooms.values()].filter((r) => r.isPublic).map((r) => ({
            code: r.code, teamSize: r.teamSize, players: r.clients.size, started: r.started, difficulty: r.difficulty,
          })),
        });
        break;
      case 'create':
        if (room) room.leave(client);
        new Room(client, m).join(client);
        break;
      case 'join': {
        if (room) room.leave(client);
        const r = rooms.get(clean(m.code, 4).toUpperCase());
        if (!r) { send(client, { t: 'error', msg: 'Room not found' }); break; }
        if (r.clients.size >= 16) { send(client, { t: 'error', msg: 'Room is full' }); break; }
        r.join(client);
        if (r.started) send(client, { t: 'start', config: r.config(), roster: r.roster(), snap: r.game.serialize() });
        break;
      }
      case 'leave':
        if (room) room.leave(client);
        break;
      case 'team':
        if (room) room.setTeam(client, m.team);
        break;
      case 'settings':
        if (room && room.hostId === client.id && !room.started) {
          room.teamSize = clampInt(m.teamSize, 1, 4, room.teamSize);
          room.difficulty = DIFFICULTIES[m.difficulty] ? m.difficulty : room.difficulty;
          room.matchLength = clampInt(m.matchLength, 60, 600, room.matchLength);
          room.isPublic = m.isPublic !== false;
          room.fastFlips = !!m.fastFlips;
          for (const c of room.clients.values()) if (c.team >= 0 && room.teamCount(c.team) > room.teamSize) c.team = -1;
          room.broadcastLobby();
        }
        break;
      case 'start':
        if (room && room.hostId === client.id && (!room.started || room.game.state === 'ended')) room.start();
        break;
      case 'input':
        if (room && room.started) room.onInputs(client, m.i);
        break;
      case 'chat':
        if (room) {
          const text = clean(m.text, 120);
          if (text) room.chat(client, text, !!m.quick);
        }
        break;
      case 'roster':
        if (room && room.game) send(client, { t: 'roster', roster: room.roster() });
        break;
    }
  });

  ws.on('close', () => {
    if (client.room) client.room.leave(client);
  });
});

server.listen(PORT, () => {
  console.log(`Thrustball server running → http://localhost:${PORT}`);
});
