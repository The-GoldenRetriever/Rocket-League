// Integration test: two headless clients play an online match through the real netcode.
// Run with the server up: PORT=8091 npm start, then: node test/net.test.js [port]
import WebSocket from 'ws';
import { NetClient, NetSession } from '../client/net.js';
import { DT } from '../shared/physics.js';

globalThis.WebSocket = WebSocket;
const port = process.argv[2] || 8091;
const url = `ws://localhost:${port}`;
const stubRenderer = { capturePrev() {}, snapshotState() { return new Map(); }, applyCorrection() {}, syncCars() {} };

function waitFor(client, type) {
  return new Promise((res) => { const prev = client.handlers.get(type); client.on(type, (m) => { if (prev) prev(m); res(m); }); });
}

const a = await new NetClient().connect(url);
const b = await new NetClient().connect(url);
a.send({ t: 'hello', name: 'Alice' });
b.send({ t: 'hello', name: 'Bob' });
const lobbyA = waitFor(a, 'lobby');
a.send({ t: 'create', teamSize: 2, difficulty: 'pro', matchLength: 120 });
const lob = (await lobbyA).room;
console.log('room', lob.code, 'host', lob.host === a.id);
const joinedB = waitFor(b, 'joined');
b.send({ t: 'join', code: lob.code });
await joinedB;
const startA = waitFor(a, 'start'), startB = waitFor(b, 'start');
a.send({ t: 'start' });
const [sa, sb] = [new NetSession(a, await startA), new NetSession(b, await startB)];
for (const [c, s] of [[a, sa], [b, sb]]) { c.on('snap', (m) => s.onSnap(m)); c.on('roster', (m) => s.setRoster(m.roster)); }
console.log('players', sa.game.players.map((p) => `${p.name}/${p.team}${p.bot ? '/cpu' : ''}`).join(', '));

// Drive both clients at 120 Hz for 8 seconds: Alice holds throttle+boost, Bob steers.
let ticks = 0, snaps = 0, maxErr = 0;
const t0 = Date.now();
a.on('snap', (m) => { sa.onSnap(m); snaps++; });
await new Promise((resolve) => {
  const iv = setInterval(() => {
    const target = Math.floor((Date.now() - t0) / (DT * 1000));
    while (ticks < target) {
      ticks++;
      const t = ticks / 120;
      sa.tick({ throttle: 1, steer: 0, pitch: 0, roll: 0, jump: t > 5 && t < 5.2, boost: t > 3.5, handbrake: false }, stubRenderer);
      sb.tick({ throttle: 1, steer: Math.sin(t), pitch: 0, roll: 0, jump: false, boost: false, handbrake: false }, stubRenderer);
    }
    sa.flush(); sb.flush();
    if (sa.pendingSnap === null && sa.game.state === 'playing') {
      const me = sa.me, other = sb.game.getPlayer(a.id);
      if (me && other) maxErr = Math.max(maxErr, me.car.pos.distTo(other.car.pos));
    }
    if (Date.now() - t0 > 8000) { clearInterval(iv); resolve(); }
  }, 4);
});
const me = sa.me;
console.log(`ticks=${ticks} snaps=${snaps} (${(snaps / 8).toFixed(1)}/s) unacked=${sa.history.length} rtt=${a.rtt.toFixed(1)}ms`);
console.log(`Alice car pos (${me.car.pos.x.toFixed(0)}, ${me.car.pos.y.toFixed(0)}, ${me.car.pos.z.toFixed(0)}) speed ${me.car.vel.len().toFixed(0)} boost ${me.car.boost.toFixed(0)}`);
console.log(`state=${sa.game.state} clock=${sa.game.clock.toFixed(1)} names=${sa.game.players.map((p) => p.name).join(',')}`);
console.log(`Alice's car: her prediction vs Bob's view differ by up to ${maxErr.toFixed(0)} uu (Bob extrapolates remote inputs)`);
const ok = snaps > 150 && sa.history.length < 30 && me.car.vel.len() > 900 && sa.game.players.length === 4;
a.close(); b.close();
console.log(ok ? 'NET TEST PASSED' : 'NET TEST FAILED');
process.exit(ok ? 0 : 1);
