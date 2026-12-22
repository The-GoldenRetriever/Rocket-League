// Online play: WebSocket client + a predicted game session with full-world rollback.
import { Game, encodeInput, decodeInput } from '../shared/game.js';
import { EMPTY_INPUT } from '../shared/physics.js';

// Cosmetic events the client predicts itself; everything else comes from the server.
const PREDICTED_FX = new Set(['hit', 'bounce', 'pad', 'jump', 'dodge', 'land', 'bump', 'flipreset']);
const MAX_HISTORY = 360;

export class NetClient {
  constructor() {
    this.ws = null;
    this.id = null;
    this.handlers = new Map();
    this.rtt = 0;
    this.pingTimer = null;
  }

  on(type, fn) { this.handlers.set(type, fn); }

  connect(url) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(url);
      this.ws = ws;
      const timer = setTimeout(() => { if (!settled) { settled = true; reject(new Error('Connection timed out')); ws.close(); } }, 6000);
      ws.onmessage = (ev) => {
        let m;
        try { m = JSON.parse(ev.data); } catch { return; }
        if (m.t === 'welcome') {
          this.id = m.id;
          if (!settled) { settled = true; clearTimeout(timer); resolve(this); }
        } else if (m.t === 'pong') {
          this.rtt = performance.now() - m.c;
        }
        const h = this.handlers.get(m.t);
        if (h) h(m);
      };
      ws.onerror = () => { if (!settled) { settled = true; clearTimeout(timer); reject(new Error('Could not connect')); } };
      ws.onclose = () => {
        clearInterval(this.pingTimer);
        const h = this.handlers.get('close');
        if (settled && h) h();
      };
      this.pingTimer = setInterval(() => this.send({ t: 'ping', c: performance.now() }), 1000);
    });
  }

  get connected() { return this.ws && this.ws.readyState === 1; }

  send(msg) {
    if (this.connected) this.ws.send(JSON.stringify(msg));
  }

  close() {
    clearInterval(this.pingTimer);
    if (this.ws) { this.ws.onclose = null; this.ws.close(); }
    this.ws = null;
  }
}

export class NetSession {
  constructor(client, start) {
    this.online = true;
    this.client = client;
    this.meId = client.id;
    this.config = start.config;
    this.game = new Game({ teamSize: start.config.teamSize, matchLength: start.config.matchLength, fastFlips: start.config.fastFlips !== false, authority: false });
    this.roster = new Map();
    this.setRoster(start.roster);
    this.game.deserialize(start.snap, this.roster);
    this.seq = 0;
    this.history = [];
    this.outbox = [];
    this.remoteInputs = new Map();
    this.events = [];
    this.ticksSinceSnap = 0;
    this.rosterHash = '';
    this.timeScale = 1;
    this.pendingSnap = null;
  }

  setRoster(list) {
    this.roster = new Map(list.map((r) => [r.id, r]));
    for (const p of this.game.players) {
      const r = this.roster.get(p.id);
      if (r) { p.name = r.name; p.bot = r.bot; }
    }
  }

  get me() { return this.game.getPlayer(this.meId); }

  tick(input, renderer) {
    if (this.pendingSnap) { this.applySnap(this.pendingSnap, renderer); this.pendingSnap = null; }
    const g = this.game;
    const playing = !!this.me;
    if (playing) {
      this.seq++;
      this.history.push({ seq: this.seq, input });
      if (this.history.length > MAX_HISTORY) this.history.shift();
      this.outbox.push([this.seq, ...encodeInput(input)]);
    }
    renderer.capturePrev(g);
    const inputs = new Map(this.remoteInputs);
    if (playing) inputs.set(this.meId, input);
    g.step(inputs);
    for (const e of g.events) if (PREDICTED_FX.has(e.type)) this.events.push(e);
    g.events.length = 0;
    this.ticksSinceSnap++;
  }

  flush() {
    if (this.outbox.length) {
      this.client.send({ t: 'input', i: this.outbox });
      this.outbox = [];
    }
  }

  // Called when the tab is hidden: park the car with a neutral input.
  park() {
    if (!this.me) return;
    this.seq++;
    this.history.push({ seq: this.seq, input: EMPTY_INPUT });
    this.outbox.push([this.seq, ...encodeInput(EMPTY_INPUT)]);
    this.flush();
  }

  onSnap(m) {
    // Applied at the start of the next tick so rendering state stays coherent.
    if (this.pendingSnap && this.pendingSnap.ev) m.ev = [...this.pendingSnap.ev, ...m.ev];
    this.pendingSnap = m;
  }

  applySnap(m, renderer) {
    const g = this.game;
    if (m.roster !== this.rosterHash) {
      this.rosterHash = m.roster;
      this.client.send({ t: 'roster' });
    }
    for (const e of m.ev) this.events.push(e);
    for (const [id, a] of Object.entries(m.inp)) if (id !== this.meId) this.remoteInputs.set(id, decodeInput(a));
    for (const id of [...this.remoteInputs.keys()]) if (!(id in m.inp)) this.remoteInputs.delete(id);

    // Keep a small input buffer on the server by nudging our tick rate.
    const q = m.q && m.q[this.meId];
    if (q !== undefined) this.timeScale = q > 4 ? 0.97 : q < 1 ? 1.03 : 1;

    const ack = m.acks[this.meId] || 0;
    while (this.history.length && this.history[0].seq <= ack) this.history.shift();

    const before = renderer.snapshotState(g);
    g.deserialize(m.s, this.roster);
    for (const p of g.players) {
      const r = this.roster.get(p.id);
      if (r) { p.name = r.name; p.bot = r.bot; }
    }
    // Replay everything the server hasn't seen yet.
    const playing = !!this.me;
    // Spectators run a fixed one-snapshot lead so motion stays continuous.
    const steps = playing ? this.history.length : 4;
    for (let i = 0; i < steps; i++) {
      const inputs = new Map(this.remoteInputs);
      if (playing) inputs.set(this.meId, this.history[i].input);
      g.step(inputs);
    }
    g.events.length = 0;
    renderer.syncCars(g);
    renderer.applyCorrection(before, renderer.snapshotState(g));
    this.ticksSinceSnap = 0;
  }
}
