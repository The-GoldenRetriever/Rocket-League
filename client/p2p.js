// Online play without a server. The host's browser runs the room (shared/room.js) and the
// other players connect straight to it over WebRTC. Trystero introduces peers to each other
// through free public relays; game traffic then flows browser-to-browser.
// P2PHost / P2PGuest expose the same interface as NetClient: on(), send(), id, rtt, close().
import { joinRoom } from 'trystero';
import { Hub, makeCode } from '../shared/room.js';

const CONFIG = { appId: 'thrustball-game-v1', identity: 'none' };
const roomName = (code) => `room-${code}`;
const AD_INTERVAL = 2500;    // how often hosts re-advertise public rooms
const AD_EXPIRY = 8000;      // rooms disappear from the list if not heard from

class Emitter {
  constructor() { this.handlers = new Map(); this.p2p = true; this.rtt = 0; this.connected = false; this.id = null; }
  on(type, fn) { this.handlers.set(type, fn); }
  emit(m) { const h = this.handlers.get(m.t); if (h) h(m); }
}

const parse = (data) => {
  if (typeof data !== 'string') return data;
  try { return JSON.parse(data); } catch { return null; }
};

// Match clock that keeps ticking in a background tab (worker timers aren't throttled like the page's).
function workerClock() {
  try {
    const src = 'let t=null;onmessage=(e)=>{clearInterval(t);if(e.data==="start")t=setInterval(()=>postMessage(0),4);};';
    const w = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
    const pending = new Set();
    w.onmessage = () => { const fns = [...pending]; pending.clear(); for (const fn of fns) fn(); };
    w.postMessage('start');
    return { schedule: (fn) => { pending.add(fn); return fn; }, cancel: (fn) => pending.delete(fn), stop: () => w.terminate() };
  } catch {
    return null;
  }
}

// ─── The public lobby: hosts advertise rooms, everyone else lists them ───
class Lobby {
  constructor() {
    this.room = null;
    this.ads = new Map();       // code -> ad
    this.listeners = new Set();
    this.myAd = null;
  }

  start() {
    if (this.room) return;
    this.room = joinRoom(CONFIG, 'lobby');
    this.action = this.room.makeAction('ad');
    this.action.onMessage((ad) => {
      if (!ad || typeof ad.code !== 'string' || !/^[A-Z]{4}$/.test(ad.code)) return;
      if (ad.closed) this.ads.delete(ad.code);
      else this.ads.set(ad.code, { ...ad, seen: Date.now() });
      this.notify();
    });
    // Tell newcomers about our room straight away.
    this.room.onPeerJoin(({ peerId }) => { if (this.myAd) this.action.send(this.myAd, { target: peerId }).catch(() => {}); });
    this.timer = setInterval(() => {
      if (this.myAd) this.action.send(this.myAd).catch(() => {});
      const now = Date.now();
      for (const [code, ad] of this.ads) if (now - ad.seen > AD_EXPIRY) this.ads.delete(code);
      this.notify();
    }, AD_INTERVAL);
  }

  list() {
    return [...this.ads.values()].filter((ad) => !this.myAd || ad.code !== this.myAd.code).sort((a, b) => b.players - a.players);
  }

  onRooms(fn) { this.listeners.add(fn); fn(this.list()); return () => this.listeners.delete(fn); }

  notify() { for (const fn of this.listeners) fn(this.list()); }

  advertise(ad) {
    this.start();
    const was = this.myAd;
    this.myAd = ad;
    if (ad) this.action.send(ad).catch(() => {});
    else if (was) this.action.send({ code: was.code, closed: true }).catch(() => {});
  }
}

export const lobby = new Lobby();

// ─── Host: owns the room and the authoritative match ───
export class P2PHost extends Emitter {
  async start() {
    this.isHost = true;
    this.code = makeCode((c) => lobby.ads.has(c));
    this.clock = workerClock();
    this.hub = new Hub({
      fixedCode: this.code,
      schedule: this.clock && this.clock.schedule,
      cancel: this.clock && this.clock.cancel,
      onChange: () => this.advertise(),
    });
    // Our own player: hub messages come back asynchronously, like a network would.
    this.local = this.hub.connect({ send: (text) => queueMicrotask(() => { if (this.connected) this.emit(parse(text)); }) }, 'host');
    this.id = 'host';
    this.room = joinRoom(CONFIG, roomName(this.code));
    this.action = this.room.makeAction('msg');
    this.peers = new Map();     // peerId -> hub client
    this.room.onPeerJoin(({ peerId }) => {
      if (this.peers.has(peerId)) return;
      const client = this.hub.connect({ send: (text) => this.action.send(text, { target: peerId }).catch(() => {}) }, `p-${peerId.slice(0, 10)}`);
      this.peers.set(peerId, client);
    });
    this.room.onPeerLeave(({ peerId }) => {
      const client = this.peers.get(peerId);
      if (client) { this.hub.disconnect(client); this.peers.delete(peerId); }
    });
    this.action.onMessage((data, { peerId }) => {
      const client = this.peers.get(peerId);
      const m = parse(data);
      if (client && m) this.hub.message(client, m);
    });
    this.connected = true;
    return this;
  }

  send(msg) {
    if (!this.connected || msg.t === 'ping') return;   // the host has no network delay
    this.hub.message(this.local, msg);
  }

  advertise() {
    const room = this.hub.rooms.get(this.code);
    if (!room || !room.isPublic) { lobby.advertise(null); return; }
    lobby.advertise({ ...room.summary(), host: this.local.name });
  }

  close() {
    if (!this.connected) return;
    this.connected = false;
    lobby.advertise(null);
    this.hub.disconnect(this.local);
    for (const room of this.hub.rooms.values()) room.destroy();
    if (this.clock) this.clock.stop();
    this.room.leave().catch(() => {});
  }
}

// ─── Guest: talks only to the room's host ───
export class P2PGuest extends Emitter {
  connect(code, timeoutMs = 20000) {
    this.room = joinRoom(CONFIG, roomName(code));
    this.action = this.room.makeAction('msg');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.close(); reject(new Error('Could not reach that room')); }, timeoutMs);
      this.action.onMessage((data, { peerId }) => {
        const m = parse(data);
        if (!m) return;
        if (!this.hostPeer) {
          // Only the host greets us; other players in the room are ignored.
          if (m.t !== 'welcome') return;
          this.hostPeer = peerId;
          this.id = m.id;
          this.connected = true;
          clearTimeout(timer);
          this.pingTimer = setInterval(() => this.send({ t: 'ping', c: performance.now() }), 1000);
          resolve(this);
          return;
        }
        if (peerId !== this.hostPeer) return;
        if (m.t === 'pong') this.rtt = performance.now() - m.c;
        this.emit(m);
      });
      this.room.onPeerLeave(({ peerId }) => {
        if (peerId !== this.hostPeer || !this.connected) return;
        this.close();
        this.emit({ t: 'close' });
      });
    });
  }

  send(msg) {
    if (this.hostPeer) this.action.send(JSON.stringify(msg), { target: this.hostPeer }).catch(() => {});
  }

  close() {
    this.connected = false;
    clearInterval(this.pingTimer);
    if (this.room) this.room.leave().catch(() => {});
    this.room = null;
  }
}
