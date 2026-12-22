// Headless checks for physics and a full bot-vs-bot match. Run: npm test
import assert from 'node:assert/strict';
import { Game } from '../shared/game.js';
import { Bot } from '../shared/ai.js';
import { Car, Ball, DT, PHYS, EMPTY_INPUT } from '../shared/physics.js';
import { V3, Quat } from '../shared/math.js';
import { arenaSDF } from '../shared/arena.js';

const results = [];
function test(name, fn) {
  try { fn(); results.push(['ok', name]); } catch (e) { results.push(['FAIL', name, e]); }
}
const inp = (o) => ({ ...EMPTY_INPUT, ...o });

test('arena SDF: floor, walls, ceiling, goal', () => {
  assert.ok(Math.abs(arenaSDF(0, 0, 0)) < 1e-6);
  assert.ok(Math.abs(arenaSDF(0, 0, 100) - 100) < 1e-6);
  assert.ok(Math.abs(arenaSDF(4096, 0, 1000)) < 1e-6);
  assert.ok(Math.abs(arenaSDF(0, 0, 2044)) < 1e-6);
  assert.ok(arenaSDF(0, 5500, 100) > 0, 'inside goal is free space');
  assert.ok(arenaSDF(2000, 5500, 100) < 0, 'behind the wall is solid');
});

test('ball bounce: 0.6 restitution, rests at 93.15, no spin from a straight drop', () => {
  const b = new Ball();
  b.pos.set(0, 0, 1000);
  let apex = 0, bounced = false;
  for (let i = 0; i < 120 * 10; i++) {
    b.step(DT);
    if (b.vel.z > 0) bounced = true;
    if (bounced && b.vel.z <= 0 && apex === 0) apex = b.pos.z;
  }
  // Drop of 906.85 uu → rebound to 0.36 of it (minus a little drag).
  const rise = apex - PHYS.BALL_ARENA_R;
  assert.ok(rise > 300 && rise < 330, `first rebound rise ${rise.toFixed(1)}`);
  assert.ok(Math.abs(b.pos.z - PHYS.BALL_ARENA_R) < 0.5, `rests at ${b.pos.z}`);
  assert.ok(b.ang.len() < 1e-6, 'no spin');
});

test('ball bounce: friction trades slip for spin (μ 0.35)', () => {
  const b = new Ball();
  b.pos.set(0, 0, 600);
  b.vel.set(1000, 0, -1000);
  let hit = false;
  for (let i = 0; i < 60 && !hit; i++) hit = b.step(DT) > 0;
  // Slip is removed in full (steep bounce): v_t drops by slip/k with k = 1 + R²/(0.4 r²).
  assert.ok(b.vel.x > 690 && b.vel.x < 740, `post-bounce vx ${b.vel.x.toFixed(1)}`);
  assert.ok(b.ang.y > 3 && b.ang.y <= PHYS.BALL_MAX_ANG, `topspin ${b.ang.y.toFixed(2)}`);
  // Shallow, fast skim: friction is capped by μ × normal impulse.
  const s = new Ball();
  s.pos.set(0, 0, 200);
  s.vel.set(2000, 0, -300);
  let impact = 0, vxBefore = 0;
  for (let i = 0; i < 60 && !impact; i++) { vxBefore = s.vel.x; impact = s.step(DT); }
  const expected = vxBefore * Math.pow(0.97, DT) - PHYS.BALL_FRICTION * 1.6 * impact;
  assert.ok(Math.abs(s.vel.x - expected) < 2, `skim vx ${s.vel.x.toFixed(1)} vs ${expected.toFixed(1)}`);
});

test('ball rolling: skids above the 6 rad/s spin cap, then rolls on drag', () => {
  const b = new Ball();
  b.pos.set(0, -3000, PHYS.BALL_ARENA_R);
  b.vel.set(0, 1500, 0);
  for (let i = 0; i < 120 * 2; i++) b.step(DT);
  const v2 = b.vel.len();
  for (let i = 0; i < 120 * 6; i++) b.step(DT);
  const v8 = b.vel.len();
  // Skid friction μ g ≈ 227 uu/s² plus 3%/s drag.
  assert.ok(v2 > 930 && v2 < 1020, `after 2s ${v2.toFixed(0)}`);
  const rollMax = PHYS.BALL_MAX_ANG * PHYS.BALL_ARENA_R;
  assert.ok(Math.abs(v8 - rollMax) < 60, `settles near ${rollMax.toFixed(0)}: ${v8.toFixed(0)}`);
});

test('ball drag is 3% per second, compounding', () => {
  const b = new Ball();
  b.pos.set(0, 0, 1000);
  b.vel.set(1000, 0, 0);
  for (let i = 0; i < 120; i++) { b.step(DT); b.vel.z = 0; b.pos.z = 1000; }
  assert.ok(Math.abs(b.vel.x - 970) < 0.5, `vx after 1s ${b.vel.x}`);
});

test('car accelerates to throttle cap, boost to top speed, stays on floor', () => {
  const c = new Car('a', 0);
  c.place(0, -3000, Math.PI / 2);
  for (let i = 0; i < 120 * 3; i++) c.step(inp({ throttle: 1 }), DT, null);
  const s1 = c.vel.len();
  assert.ok(s1 > PHYS.THROTTLE_TOP_SPEED - 60 && s1 < PHYS.THROTTLE_TOP_SPEED + 10, `throttle speed ${s1}`);
  assert.ok(Math.abs(c.pos.z - PHYS.RIDE) < 1.5, `ride height ${c.pos.z}`);
  for (let i = 0; i < 120 * 2; i++) c.step(inp({ throttle: 1, boost: true }), DT, null);
  assert.ok(c.vel.len() > PHYS.CAR_MAX_SPEED - 10, `boost speed ${c.vel.len()}`);
  assert.ok(c.supersonic);
});

test('vehicle: throttle curve, 3500 braking, 525 coasting, throttle cap, boost to top speed', () => {
  const c = new Car('a', 0);
  c.place(-2500, -4000, Math.PI / 4);
  for (let i = 0; i < 60; i++) c.step(inp({}), DT, null);
  for (let i = 0; i < 60; i++) c.step(inp({ throttle: 1 }), DT, null);
  // Engine accel = 1600 × (1 - 0.9 v/top) → v(0.5 s) = 1600/k × (1 - e^(-0.5k)), k = 1440/top.
  const kEng = 1440 / PHYS.THROTTLE_TOP_SPEED, v05 = 1600 / kEng * (1 - Math.exp(-0.5 * kEng));
  assert.ok(Math.abs(c.vel.dot(c.fwd) - v05) < 15, `0.5s throttle speed ${c.vel.dot(c.fwd).toFixed(0)}`);
  for (let i = 0; i < 300; i++) c.step(inp({ throttle: 1 }), DT, null);
  assert.ok(Math.abs(c.vel.dot(c.fwd) - PHYS.THROTTLE_TOP_SPEED) < 2, `throttle cap ${c.vel.dot(c.fwd).toFixed(0)}`);
  let v0 = c.vel.dot(c.fwd);
  for (let i = 0; i < 12; i++) c.step(inp({ throttle: -1 }), DT, null);
  assert.ok(Math.abs((v0 - c.vel.dot(c.fwd)) / 0.1 - 3500) < 60, `brake decel ${((v0 - c.vel.dot(c.fwd)) / 0.1).toFixed(0)}`);
  for (let i = 0; i < 120; i++) c.step(inp({ throttle: 1 }), DT, null);
  v0 = c.vel.dot(c.fwd);
  for (let i = 0; i < 60; i++) c.step(inp({}), DT, null);
  assert.ok(Math.abs((v0 - c.vel.dot(c.fwd)) / 0.5 - 525) < 15, `coast decel ${((v0 - c.vel.dot(c.fwd)) / 0.5).toFixed(0)}`);
  const b = new Car('b', 0);
  b.place(0, -4500, Math.PI / 2);
  b.boost = 100;
  let t = 0;
  while (b.vel.len() < PHYS.CAR_MAX_SPEED - 1 && t < 400) { b.step(inp({ throttle: 1, boost: true }), DT, null); t++; }
  assert.ok(t / 120 > 1.4 && t / 120 < 2.0, `0-top speed with boost in ${(t / 120).toFixed(2)}s`);
});

test('vehicle: steady-state turning follows the reference curvature curve × STEER_SCALE', () => {
  const REF = [[0, 0.0069], [500, 0.00398], [1000, 0.00235], [1500, 0.001375], [1750, 0.0011], [2300, 0.00088]];
  const ref = (v) => { for (let i = 1; i < REF.length; i++) if (v <= REF[i][0]) { const [x0, y0] = REF[i - 1], [x1, y1] = REF[i]; return y0 + (y1 - y0) * (v - x0) / (x1 - x0); } return 0.00088; };
  for (const [speed, throttle, boost] of [[500, 0.32, false], [1000, 0.62, false], [1410, 0.9, false], [2300, 1, false]]) {
    const c = new Car('a', 0);
    c.place(-2500, -3500, Math.PI / 4);
    for (let i = 0; i < 20; i++) c.step(inp({}), DT, null);
    c.vel.copy(c.fwd).scale(speed);
    c.boost = 100;
    for (let i = 0; i < 90; i++) c.step(inp({ throttle, boost, steer: 1 }), DT, null);
    const v = c.vel.len(), k = Math.abs(c.ang.dot(c.up)) / v, want = ref(v) * PHYS.STEER_SCALE;
    assert.ok(Math.abs(k - want) / want < 0.06, `curvature at ${v.toFixed(0)}: ${k.toFixed(5)} vs ${want.toFixed(5)}`);
  }
});

test('boost pads: pickup cylinder radius 208 big / 144 small', () => {
  const g = new Game({ teamSize: 1 });
  const p = g.addPlayer({ id: 'a', name: 'A', team: 0 });
  g.state = 'playing';
  g.ball.pos.set(0, 0, 1500);
  const big = g.pads.find((q) => q.big);
  p.car.boost = 0;
  p.car.place(big.x + 200, big.y, 0);
  g.step(new Map());
  assert.ok(p.car.boost === 100, `big pad grabbed at 200 (${p.car.boost})`);
  const small = g.pads.find((q) => !q.big);
  p.car.boost = 0;
  p.car.place(small.x + 160, small.y, 0);
  g.step(new Map());
  assert.ok(p.car.boost === 0, 'small pad not grabbed at 160');
});

test('jump height ~ RL-like single jump and higher double jump', () => {
  const c = new Car('a', 0);
  c.place(0, 0, 0);
  for (let i = 0; i < 10; i++) c.step(inp({}), DT, null);
  let maxZ = 0;
  for (let i = 0; i < 120 * 2; i++) {
    c.step(inp({ jump: i < 24 }), DT, null);
    maxZ = Math.max(maxZ, c.pos.z);
  }
  const rise = maxZ - PHYS.RIDE;
  assert.ok(rise > 200 && rise < 280, `single jump rise ${rise}`);
  c.place(0, 0, 0);
  for (let i = 0; i < 10; i++) c.step(inp({}), DT, null);
  let maxZ2 = 0;
  for (let i = 0; i < 120 * 3; i++) {
    c.step(inp({ jump: i < 24 || (i > 30 && i < 34) }), DT, null);
    maxZ2 = Math.max(maxZ2, c.pos.z);
  }
  assert.ok(maxZ2 > maxZ + 120, `double jump peak ${maxZ2}`);
  assert.ok(c.onGround, 'landed');
});

// Jump, wait, then press jump with the given stick (pitch -1 = forward).
function flipCar(setup, stick, opts = {}) {
  const c = new Car('a', 0);
  c.place(0, -3000, Math.PI / 2);
  setup && setup(c);
  for (let i = 0; i < 12; i++) c.step(inp({ throttle: opts.throttle ?? 0, jump: true }), DT, null);
  c.step(inp({ throttle: opts.throttle ?? 0 }), DT, null);
  const before = c.vel.clone();
  const fs = c.vel.dot(c.fwd);
  c.step(inp({ ...stick, jump: true, throttle: opts.throttle ?? 0 }), DT, null);
  return { c, dv: c.vel.clone().sub(before), fs };
}

test('front flip: +500 forward, torque-limited rotation, stalls the fall, lands on wheels', () => {
  const { c, dv } = flipCar((c) => c.vel.set(0, 1000, 0), { pitch: -1 });
  assert.ok(c.dodging, 'flipping');
  assert.ok(Math.abs(dv.y - 500) < 12, `forward impulse ${dv.y.toFixed(1)}`);
  // Classic flips are torque-driven up to the car's 5.5 rad/s spin cap.
  for (let i = 0; i < 20; i++) c.step(inp({}), DT, null);
  assert.ok(Math.abs(c.ang.len() - PHYS.CAR_MAX_ANG) < 0.05, `flip spin ${c.ang.len().toFixed(2)}`);
  // Flip stall: falling speed is held near zero during the flip torque.
  for (let i = 0; i < 30; i++) c.step(inp({}), DT, null);
  assert.ok(c.vel.z > -20, `stalled vz ${c.vel.z.toFixed(1)}`);
  let t = 0;
  while (!c.onGround && t++ < 240) c.step(inp({}), DT, null);
  assert.ok(c.onGround, 'landed on wheels');
});

test('side flip impulse scales with speed up to 1.9x', () => {
  const { dv, fs } = flipCar((c) => c.vel.set(0, 1300, 0), { steer: 1 });
  // Car faces +y, so right is +x.
  const expected = 500 * (1 + 0.9 * Math.abs(fs) / PHYS.CAR_MAX_SPEED);
  assert.ok(Math.abs(dv.x - expected) < 3, `side impulse ${dv.x.toFixed(1)} vs ${expected.toFixed(1)}`);
  const { c: c2 } = flipCar((c) => c.vel.set(0, 2300, 0), { steer: 1 });
  for (let i = 0; i < 6; i++) c2.step(inp({}), DT, null);
  const w = c2.quat.unrotate(c2.ang.clone());
  assert.ok(w.x > 5, `rolls right ${w.x.toFixed(2)}`);
});

test('back flip against travel brakes hard (2.5 × 16/15 scale), diagonal flips split the impulse', () => {
  const { dv, fs } = flipCar((c) => c.vel.set(0, 2300, 0), { pitch: 1 });
  const wantBack = -500 * (1 + 1.5 * Math.abs(fs) / PHYS.CAR_MAX_SPEED) * 16 / 15;
  assert.ok(Math.abs(dv.y - wantBack) < 30, `backflip impulse ${dv.y.toFixed(1)} vs ${wantBack.toFixed(1)}`);
  const { dv: d2 } = flipCar((c) => c.vel.set(0, 0, 0), { pitch: -1, steer: 1 });
  assert.ok(Math.abs(d2.x - 353.6) < 10 && Math.abs(d2.y - 353.6) < 10, `diagonal ${d2.x.toFixed(0)},${d2.y.toFixed(0)}`);
});

test('flip cancel stops the flip torque (half flip ends facing backwards)', () => {
  // Cancelling on the very first tick means the flip never rotates the car.
  const { c: instant } = flipCar((c) => c.vel.set(0, 1000, 0), { pitch: 1 });
  for (let i = 0; i < 30; i++) instant.step(inp({ pitch: -1 }), DT, null);
  assert.ok(Math.abs(instant.fwd.z) < 0.05, `instant cancel stays level ${instant.fwd.z.toFixed(2)}`);
  // Half flip: let the back flip start, push forward to cancel, then air roll over.
  const { c } = flipCar((c) => c.vel.set(0, 1000, 0), { pitch: 1 });
  const { c: full } = flipCar((c) => c.vel.set(0, 1000, 0), { pitch: 1 });
  for (let i = 0; i < 8; i++) { c.step(inp({ pitch: 1 }), DT, null); full.step(inp({ pitch: 1 }), DT, null); }
  for (let i = 0; i < 20; i++) { c.step(inp({ pitch: -1 }), DT, null); full.step(inp({}), DT, null); }
  // Cancelled: no more flip torque, spin bleeds off. Uncancelled: still at the 5.5 rad/s cap.
  assert.ok(c.ang.len() < 4.5 && full.ang.len() > 5.4, `spin cancelled ${c.ang.len().toFixed(2)} vs ${full.ang.len().toFixed(2)}`);
  for (let i = 0; i < 40; i++) c.step(inp({ pitch: -1 }), DT, null);
  assert.ok(c.fwd.y < 0, `nose rotated past vertical ${c.fwd.y.toFixed(2)}`);
  for (let i = 0; i < 40; i++) c.step(inp({ pitch: -1, roll: 1 }), DT, null);
  assert.ok(c.fwd.y < -0.2, `facing backwards ${c.fwd.y.toFixed(2)}`);
});

test('fast-flips option: every flip direction completes a full turn in about half a second', () => {
  const fast = { fastFlips: true, ball: null, emit() {} };
  for (const stick of [{ pitch: -1 }, { steer: 1 }, { pitch: 1 }, { pitch: -1, steer: 1 }]) {
    const c = new Car('a', 0);
    c.place(0, 0, 0, 1000);
    c.onGround = false; c.hasJumped = true; c.airTimeSinceJump = 0.1;
    c.step(inp({ ...stick, jump: true }), DT, fast);
    let total = 0, t = 0;
    while (total < 2 * Math.PI && t < 120) { c.vel.set(0, 0, 0); c.pos.set(0, 0, 1000); c.step(inp({}), DT, fast); total += c.ang.len() * DT; t++; }
    assert.ok(t / 120 < 0.6, `${JSON.stringify(stick)} full turn took ${(t / 120).toFixed(2)}s`);
    for (let i = 0; i < 120; i++) { c.vel.set(0, 0, 0); c.pos.set(0, 0, 1000); c.step(inp({}), DT, fast); total += c.ang.len() * DT; }
    assert.ok(total < 2 * Math.PI + 0.35, `${JSON.stringify(stick)} settles near one turn (${(total * 57.3).toFixed(0)}°)`);
  }
});

test('double jump allowed until 1.25s after the jump ends, not after', () => {
  const late = new Car('a', 0);
  late.place(0, 0, 0);
  late.vel.set(0, 0, 0);
  for (let i = 0; i < 24; i++) late.step(inp({ jump: true }), DT, null);
  late.pos.z = 1200; late.vel.z = 400;   // keep it airborne
  for (let i = 0; i < 160; i++) { late.step(inp({}), DT, null); late.vel.z = Math.max(late.vel.z, 0); }
  late.step(inp({ jump: true }), DT, null);
  assert.ok(!late.doubleJumped, 'too late after 1.33s');
  const ok = new Car('b', 0);
  ok.place(0, 0, 0);
  for (let i = 0; i < 24; i++) ok.step(inp({ jump: true }), DT, null);
  for (let i = 0; i < 100; i++) ok.step(inp({}), DT, null);
  ok.step(inp({ jump: true }), DT, null);
  assert.ok(ok.doubleJumped, 'allowed at ~0.83s');
});

test('jumping on the roof flips the car back onto its wheels', () => {
  const c = new Car('a', 0);
  c.place(0, 0, Math.PI / 2, 60);
  c.quat.copy(Quat.fromYaw(Math.PI / 2)).premultiply(Quat.fromAxisAngle(new V3(0, 1, 0), Math.PI));
  c.quat.normalize();
  c.updateAxes();
  for (let i = 0; i < 120; i++) c.step(inp({}), DT, null);   // settle on the roof
  assert.ok(c.up.z < -0.9, 'resting on roof');
  c.step(inp({ jump: true }), DT, null);
  for (let i = 0; i < 240; i++) c.step(inp({}), DT, null);
  assert.ok(c.up.z > 0.9 && c.onGround, `upright again (up.z ${c.up.z.toFixed(2)})`);
});

test('boost tap fires for the minimum time', () => {
  const c = new Car('a', 0);
  c.place(0, 0, 0);
  c.boost = 50;
  c.step(inp({ boost: true }), DT, null);
  for (let i = 0; i < 30; i++) c.step(inp({}), DT, null);
  const used = 50 - c.boost;
  assert.ok(Math.abs(used - PHYS.BOOST_USE * PHYS.BOOST_MIN_TIME) < 0.6, `tap used ${used}`);
});

test('touching the ball with the wheels in the air resets the flip', () => {
  const g = new Game({ teamSize: 1 });
  const p = g.addPlayer({ id: 'a', name: 'A', team: 0 });
  g.state = 'playing';
  const c = p.car;
  // Car upside down above the ball, flip already used.
  c.place(0, 0, 0, 400);
  c.quat.set(1, 0, 0, 0);
  c.updateAxes();
  c.onGround = false; c.hasJumped = true; c.hasFlipped = true; c.jumpTime = 3; c.airTimeSinceJump = 2; c.airTime = 1;
  g.ball.pos.set(PHYS.HITBOX_OFFSET.x, 0, 400 - PHYS.HITBOX_OFFSET.z + PHYS.CAR_HALF.z + PHYS.BALL_R + 2);
  g.ball.vel.set(0, 0, -300);
  c.vel.set(0, 0, 200);
  let reset = false;
  for (let i = 0; i < 30 && !reset; i++) { g.step(new Map()); reset = g.events.some((e) => e.type === 'flipreset'); }
  assert.ok(reset, 'flip reset event');
  assert.ok(!c.doubleJumped, 'flip available again');
});

test('car drives up the wall', () => {
  const c = new Car('a', 0);
  c.place(3000, 0, 0);
  let maxZ = 0;
  for (let i = 0; i < 120 * 2; i++) {
    c.step(inp({ throttle: 1, boost: true }), DT, null);
    maxZ = Math.max(maxZ, c.pos.z);
  }
  assert.ok(maxZ > 600, `wall climb height ${maxZ}`);
});

test('car hits ball forward hard', () => {
  const g = new Game({ teamSize: 1 });
  const p = g.addPlayer({ id: 'a', name: 'A', team: 0 });
  p.car.place(0, -1500, Math.PI / 2);
  g.ball.reset();
  g.state = 'playing';
  const m = new Map([['a', inp({ throttle: 1, boost: true })]]);
  let hit = false;
  for (let i = 0; i < 120 * 3 && !hit; i++) {
    g.step(m);
    hit = g.events.some((e) => e.type === 'hit');
  }
  assert.ok(hit, 'touched ball');
  assert.ok(g.ball.vel.y > 2000, `ball speed after hit ${g.ball.vel.y}`);
});

test('supersonic front hit demolishes an opponent, slow hit only bumps', () => {
  const g = new Game({ teamSize: 1 });
  const a = g.addPlayer({ id: 'a', name: 'A', team: 0 });
  const b = g.addPlayer({ id: 'b', name: 'B', team: 1 });
  g.state = 'playing';
  g.ball.pos.set(3000, 0, 93);
  a.car.place(0, -3000, Math.PI / 2);
  b.car.place(0, 0, 0);
  const m = new Map([['a', inp({ throttle: 1, boost: true })]]);
  g.unlimitedBoost = true;
  let demo = null;
  for (let i = 0; i < 120 * 3 && !demo; i++) { g.step(m); demo = g.events.find((e) => e.type === 'demo'); }
  assert.ok(demo && demo.victim === 'b', 'demolition happened');
  assert.ok(b.car.demolished);
  for (let i = 0; i < 120 * 3.2; i++) g.step(new Map());
  assert.ok(!b.car.demolished, 'respawned after 3s');

  const g2 = new Game({ teamSize: 1 });
  const c = g2.addPlayer({ id: 'c', name: 'C', team: 0 });
  const d = g2.addPlayer({ id: 'd', name: 'D', team: 1 });
  g2.state = 'playing';
  g2.ball.pos.set(3000, 0, 93);
  c.car.place(0, -900, Math.PI / 2);
  d.car.place(0, 0, 0);
  const m2 = new Map([['c', inp({ throttle: 1 })]]);
  let bump = null;
  for (let i = 0; i < 120 * 2 && !bump; i++) { g2.step(m2); bump = g2.events.find((e) => e.type === 'bump' || e.type === 'demo'); }
  assert.ok(bump && bump.type === 'bump', 'slow hit is a bump');
  assert.ok(d.car.vel.len() > 300, 'victim pushed');
});

test('powerslide tightens the turn', () => {
  const turn = (hb) => {
    const c = new Car('a', 0);
    c.place(0, 0, 0);
    for (let i = 0; i < 120; i++) c.step(inp({ throttle: 1 }), DT, null);
    const yaw0 = Math.atan2(c.fwd.y, c.fwd.x);
    for (let i = 0; i < 60; i++) c.step(inp({ throttle: 1, steer: 1, handbrake: hb }), DT, null);
    let d = Math.atan2(c.fwd.y, c.fwd.x) - yaw0;
    return Math.abs(Math.atan2(Math.sin(d), Math.cos(d)));
  };
  assert.ok(turn(true) > turn(false) * 1.1, `slide ${turn(true)} vs grip ${turn(false)}`);
});

function runMatch(teamSize, seconds, difficulty) {
  const g = new Game({ teamSize, matchLength: seconds, seed: 7 });
  const bots = [];
  for (let t = 0; t < 2; t++) for (let i = 0; i < teamSize; i++) {
    const id = `b${t}${i}`;
    g.addPlayer({ id, name: id, team: t, bot: true });
    bots.push(new Bot(id, difficulty));
  }
  g.resetKickoff();
  const inputs = new Map();
  let ticks = 0, touches = 0;
  const start = Date.now();
  while (g.state !== 'ended' && ticks < 120 * (seconds + 240)) {
    for (const b of bots) inputs.set(b.id, b.think(g, DT));
    g.step(inputs);
    for (const e of g.events) if (e.type === 'hit') touches++;
    g.events.length = 0;
    ticks++;
    for (const p of g.players) {
      const c = p.car;
      for (const v of [c.pos.x, c.pos.y, c.pos.z, c.vel.x, c.quat.w]) assert.ok(Number.isFinite(v), 'NaN in car state');
      if (!c.demolished) assert.ok(arenaSDF(c.pos.x, c.pos.y, c.pos.z) > -40, `car escaped arena at ${c.pos.toArray()}`);
    }
    assert.ok(Number.isFinite(g.ball.pos.x));
    if (g.state !== 'goal' && g.state !== 'ended') assert.ok(arenaSDF(g.ball.pos.x, g.ball.pos.y, g.ball.pos.z) > 0, 'ball escaped');
  }
  return { g, ticks, touches, ms: Date.now() - start };
}

for (const [size, diff] of [[1, 'allstar'], [2, 'pro'], [3, 'rookie']]) {
  test(`${size}v${size} ${diff} bot match completes`, () => {
    const { g, ticks, touches, ms } = runMatch(size, 120, diff);
    console.log(`  ${size}v${size} ${diff}: score ${g.score.join('-')} touches=${touches} ` +
      `sim ${(ticks / 120).toFixed(0)}s in ${ms}ms, ended=${g.state === 'ended'}`);
    assert.ok(touches > 10, 'bots play the ball');
  });
}

test('serialize/deserialize roundtrip is deterministic', () => {
  const g = new Game({ teamSize: 2, seed: 3 });
  const bots = [];
  for (let t = 0; t < 2; t++) for (let i = 0; i < 2; i++) {
    g.addPlayer({ id: `b${t}${i}`, name: 'x', team: t, bot: true });
    bots.push(new Bot(`b${t}${i}`, 'pro'));
  }
  g.resetKickoff();
  const inputs = new Map();
  for (let i = 0; i < 1200; i++) { for (const b of bots) inputs.set(b.id, b.think(g, DT)); g.step(inputs); }
  const snap = JSON.parse(JSON.stringify(g.serialize()));
  const g2 = new Game({ teamSize: 2 });
  g2.deserialize(snap);
  const fixed = new Map(bots.map((b) => [b.id, inp({ throttle: 1, steer: 0.3 })]));
  for (let i = 0; i < 240; i++) { g.step(fixed); g2.step(fixed); }
  assert.ok(g.ball.pos.distTo(g2.ball.pos) < 1e-6, 'ball diverged');
  for (const p of g.players) assert.ok(p.car.pos.distTo(g2.getPlayer(p.id).car.pos) < 1e-6, 'car diverged');
});

let failed = 0;
for (const [st, name, e] of results) {
  console.log(`${st === 'ok' ? '✓' : '✗'} ${name}`);
  if (e) { failed++; console.log('   ', e.message); }
}
process.exit(failed ? 1 : 0);
