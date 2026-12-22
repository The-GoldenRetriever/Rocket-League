// Match simulation: wraps physics with rules (kickoffs, clock, goals, pads, stats).
import { Ball, Car, DT, PHYS, collideCarBall, collideCars, predictBall, EMPTY_INPUT } from './physics.js';
import { ARENA, PADS, kickoffSpots, kickoffVariantCount, respawnSpot } from './arena.js';

export const TEAM_NAMES = ['Teal', 'Amber'];
const COUNTDOWN = 3;
const GOAL_CELEBRATION = 3.2;
// Pad pickup cylinders: radius around the pad, and height band around the pad's centre.
const PAD_RADIUS_BIG = 208, PAD_RADIUS_SMALL = 144, PAD_HEIGHT = 95, PAD_Z_BIG = 73, PAD_Z_SMALL = 70;
const RESPAWN_Z = 36;
// The whole ball has to cross the line (plus a few uu, like the real goal trigger).
const GOAL_LINE = ARENA.HY + 4.25 + PHYS.BALL_R;

export function newStats() {
  return { score: 0, goals: 0, assists: 0, saves: 0, shots: 0, demos: 0, touches: 0 };
}

export class Game {
  constructor(opts = {}) {
    this.teamSize = opts.teamSize ?? 1;
    this.matchLength = opts.matchLength ?? 300;
    this.freePlay = !!opts.freePlay;
    this.unlimitedBoost = !!opts.unlimitedBoost;
    this.fastFlips = opts.fastFlips !== false;   // fast flip profile unless classic is chosen
    // Authority decides goals, kickoffs and stats. Online clients predict without it.
    this.authority = opts.authority ?? true;
    this.rngState = (opts.seed ?? (Date.now() & 0xffff)) >>> 0;
    this.players = [];
    this.ball = new Ball();
    this.pads = PADS.map((p) => ({ x: p.x, y: p.y, big: p.big, timer: 0 }));
    this.score = [0, 0];
    this.clock = this.matchLength;
    this.overtime = false;
    this.state = 'countdown';
    this.stateTimer = COUNTDOWN;
    this.kickoffPending = true;
    this.tick = 0;
    this.events = [];
    this.lastTouch = null;
    this.prevTouch = null;
    this.threat = null;
    this.respawnCounter = [0, 0];
    this.winner = -1;
    this._pairEvents = [];
    this._pred = new Float32Array(360 * 6);
  }

  rand() {
    this.rngState = (Math.imul(this.rngState, 1664525) + 1013904223) >>> 0;
    return this.rngState / 4294967296;
  }

  emit(e) {
    e.tick = this.tick;
    this.events.push(e);
  }

  getPlayer(id) {
    return this.players.find((p) => p.id === id);
  }

  addPlayer({ id, name, team, bot = false, difficulty = 'pro' }) {
    const car = new Car(id, team);
    const p = { id, name, team, bot, difficulty, car, stats: newStats() };
    this.players.push(p);
    const idx = this.players.filter((q) => q.team === team).length - 1;
    const s = respawnSpot(team, idx);
    car.place(s.x, s.y, s.yaw);
    return p;
  }

  removePlayer(id) {
    this.players = this.players.filter((p) => p.id !== id);
  }

  teamPlayers(team) {
    return this.players.filter((p) => p.team === team);
  }

  resetKickoff() {
    this.ball.reset();
    const counts = [this.teamPlayers(0).length, this.teamPlayers(1).length];
    const size = Math.max(1, Math.max(counts[0], counts[1]));
    const variant = Math.floor(this.rand() * kickoffVariantCount(size));
    for (const team of [0, 1]) {
      const spots = kickoffSpots(size, variant, team);
      this.teamPlayers(team).forEach((p, i) => {
        const s = spots[i] || respawnSpot(team, i);
        p.car.place(s.x, s.y, s.yaw);
        p.car.boost = 33;
        p.car.demolished = false;
      });
    }
    for (const pad of this.pads) pad.timer = 0;
    this.state = 'countdown';
    this.stateTimer = COUNTDOWN;
    this.kickoffPending = true;
    this.lastTouch = this.prevTouch = this.threat = null;
    this.emit({ type: 'kickoff' });
  }

  resetBallFreePlay() {
    this.ball.reset();
    this.ball.pos.z = 300;
    this.state = 'playing';
    this.kickoffPending = false;
  }

  // inputs: Map<id, input>
  step(inputs) {
    this.tick++;
    const dt = DT;
    switch (this.state) {
      case 'countdown':
        this.stateTimer -= dt;
        for (const p of this.players) {
          const inp = inputs.get(p.id);
          p.car.prevJump = !!(inp && inp.jump);
        }
        if (this.stateTimer <= 0) {
          this.state = 'playing';
          this.emit({ type: 'go' });
        }
        break;

      case 'playing':
        if (!this.kickoffPending && !this.freePlay) {
          if (this.overtime) this.clock += dt;
          else this.clock = Math.max(0, this.clock - dt);
        }
        this.simulate(inputs, true);
        if (this.authority) {
          this.checkGoal();
          this.checkClock();
        }
        break;

      case 'goal':
        this.stateTimer -= dt;
        this.simulate(inputs, false);
        if (this.authority && this.stateTimer <= 0) {
          if (this.freePlay) this.resetBallFreePlay();
          else if (this.overtime || (this.clock <= 0 && this.score[0] !== this.score[1])) this.endMatch();
          else this.resetKickoff();
        }
        break;

      case 'ended':
        break;
    }
  }

  simulate(inputs, ballActive) {
    const dt = DT;
    for (const p of this.players) {
      const car = p.car;
      if (car.demolished) {
        car.respawnTimer -= dt;
        if (car.respawnTimer <= 0 && this.authority) this.respawn(p);
        continue;
      }
      car.step(inputs.get(p.id) || EMPTY_INPUT, dt, this);
    }

    if (ballActive) {
      const impact = this.ball.step(dt);
      if (impact > 250) this.emit({ type: 'bounce', strength: impact, x: this.ball.pos.x, y: this.ball.pos.y, z: this.ball.pos.z });
      for (const p of this.players) {
        if (p.car.demolished) continue;
        const hit = collideCarBall(p.car, this.ball, this.tick);
        if (hit) this.onTouch(p, hit);
      }
    }

    const ps = this.players;
    const evs = this._pairEvents;
    evs.length = 0;
    for (let i = 0; i < ps.length; i++) {
      for (let j = i + 1; j < ps.length; j++) collideCars(ps[i].car, ps[j].car, this.tick, evs);
    }
    for (const e of evs) {
      this.emit(e);
      if (e.type === 'demo' && this.authority) {
        const att = this.getPlayer(e.attacker);
        if (att) { att.stats.demos++; att.stats.score += 25; }
      }
    }

    for (const pad of this.pads) {
      if (pad.timer > 0) { pad.timer -= dt; continue; }
      const r = pad.big ? PAD_RADIUS_BIG : PAD_RADIUS_SMALL;
      for (const p of ps) {
        const c = p.car;
        if (c.demolished || c.boost >= 100) continue;
        const dx = c.pos.x - pad.x, dy = c.pos.y - pad.y;
        if (dx * dx + dy * dy < r * r && Math.abs(c.pos.z - (pad.big ? PAD_Z_BIG : PAD_Z_SMALL)) < PAD_HEIGHT) {
          c.boost = Math.min(100, c.boost + (pad.big ? 100 : 12));
          pad.timer = pad.big ? 10 : 4;
          this.emit({ type: 'pad', id: p.id, big: pad.big, x: pad.x, y: pad.y });
          break;
        }
      }
    }

    if (this.threat && this.tick - this.threat.tick > 480) this.threat = null;
  }

  respawn(p) {
    const s = respawnSpot(p.team, this.respawnCounter[p.team]++);
    p.car.place(s.x, s.y, s.yaw, RESPAWN_Z);
    p.car.boost = 33;
    this.emit({ type: 'respawn', id: p.id });
  }

  // Predicted goal (team whose goal the ball enters) within the horizon, or -1.
  predictGoal(steps = 240) {
    const pred = predictBall(this.ball, steps, 1 / 60, this._pred);
    for (let i = 0; i < steps; i++) {
      const y = pred[i * 6 + 1];
      if (Math.abs(y) > GOAL_LINE) return y > 0 ? 1 : 0;
    }
    return -1;
  }

  onTouch(p, hit) {
    this.emit({ type: 'hit', id: p.id, strength: hit.strength, x: hit.x, y: hit.y, z: hit.z });
    if (this.kickoffPending) this.kickoffPending = false;
    if (!this.authority) return;
    p.stats.touches++;
    if (this.lastTouch && this.lastTouch.id !== p.id) this.prevTouch = this.lastTouch;
    this.lastTouch = { id: p.id, team: p.team, tick: this.tick };
    // Save: a defender touched a ball that was going in.
    if (this.threat && this.threat.team === p.team) {
      const goingIn = this.predictGoal(180);
      if (goingIn !== p.team) {
        p.stats.saves++;
        p.stats.score += 50;
        this.emit({ type: 'save', id: p.id });
      }
      this.threat = null;
    }
    // Shot: this touch sends the ball into the opponent's goal.
    const target = this.predictGoal(240);
    if (target === 1 - p.team && !(this.threat && this.threat.by === p.id)) {
      p.stats.shots++;
      p.stats.score += 20;
      this.threat = { team: target, by: p.id, tick: this.tick };
      this.emit({ type: 'shot', id: p.id });
    }
  }

  checkGoal() {
    const b = this.ball.pos;
    if (Math.abs(b.y) < GOAL_LINE || Math.abs(b.x) > ARENA.GOAL_HW || b.z > ARENA.GOAL_H) return;
    const team = b.y > 0 ? 0 : 1;   // scoring team
    this.score[team]++;
    const lt = this.lastTouch && this.getPlayer(this.lastTouch.id);
    let scorer = null, assist = null;
    if (lt) {
      scorer = lt;
      if (lt.team === team) {
        lt.stats.goals++;
        lt.stats.score += 100;
        const pt = this.prevTouch && this.getPlayer(this.prevTouch.id);
        if (pt && pt.team === team && pt.id !== lt.id && this.tick - this.prevTouch.tick < 600) {
          assist = pt;
          pt.stats.assists++;
          pt.stats.score += 50;
        }
      }
    }
    const speed = this.ball.vel.len();
    this.emit({
      type: 'goal', team, scorer: scorer ? scorer.id : null, assist: assist ? assist.id : null,
      own: !!(scorer && scorer.team !== team), speed, x: b.x, y: b.y, z: b.z,
    });
    this.state = 'goal';
    this.stateTimer = GOAL_CELEBRATION;
    this.ball.pos.set(0, 0, -2000);
    this.ball.vel.set(0, 0, 0);
    this.threat = null;
  }

  checkClock() {
    if (this.freePlay || this.overtime || this.clock > 0 || this.state !== 'playing') return;
    if (this.score[0] === this.score[1]) {
      if (this.ball.pos.z < PHYS.BALL_R + 8) {
        this.overtime = true;
        this.clock = 0;
        this.emit({ type: 'overtime' });
        this.resetKickoff();
      }
    } else if (this.ball.pos.z < PHYS.BALL_R + 8) {
      this.endMatch();
    }
  }

  endMatch() {
    this.state = 'ended';
    this.winner = this.score[0] > this.score[1] ? 0 : 1;
    this.emit({ type: 'end', winner: this.winner });
  }

  mvp() {
    const w = this.players.filter((p) => p.team === this.winner);
    return w.sort((a, b) => b.stats.score - a.stats.score)[0] || null;
  }

  // ─── Network state ───
  serialize() {
    const b = this.ball;
    return {
      t: this.tick, st: this.state, stt: this.stateTimer, clk: this.clock, ot: this.overtime ? 1 : 0,
      kp: this.kickoffPending ? 1 : 0, sc: this.score.slice(), rng: this.rngState, w: this.winner,
      b: [...b.pos.toArray(), ...b.vel.toArray(), ...b.ang.toArray()],
      pads: this.pads.map((p) => +p.timer.toFixed(3)),
      cars: this.players.map((p) => [p.id, p.team, ...p.car.serialize()]),
      stats: this.players.map((p) => [p.id, ...Object.values(p.stats)]),
      lt: this.lastTouch, pt: this.prevTouch, th: this.threat, rc: this.respawnCounter.slice(),
    };
  }

  deserialize(s, roster) {
    this.tick = s.t; this.state = s.st; this.stateTimer = s.stt; this.clock = s.clk;
    this.overtime = !!s.ot; this.kickoffPending = !!s.kp; this.score = s.sc.slice();
    this.rngState = s.rng; this.winner = s.w;
    this.ball.pos.fromArray(s.b, 0); this.ball.vel.fromArray(s.b, 3); this.ball.ang.fromArray(s.b, 6);
    s.pads.forEach((t, i) => { this.pads[i].timer = t; });
    const ids = new Set();
    for (const c of s.cars) {
      const [id, team] = c;
      ids.add(id);
      let p = this.getPlayer(id);
      if (!p) {
        const info = (roster && roster.get(id)) || { name: 'Player', bot: false };
        p = this.addPlayer({ id, name: info.name, team, bot: info.bot });
      }
      p.team = team;
      p.car.team = team;
      p.car.deserialize(c.slice(2));
    }
    this.players = this.players.filter((p) => ids.has(p.id));
    if (s.stats) {
      const keys = Object.keys(newStats());
      for (const row of s.stats) {
        const p = this.getPlayer(row[0]);
        if (p) keys.forEach((k, i) => { p.stats[k] = row[i + 1]; });
      }
    }
    this.lastTouch = s.lt; this.prevTouch = s.pt; this.threat = s.th; this.respawnCounter = s.rc.slice();
  }
}

// Compact input encoding for the wire: [throttle, steer, pitch, roll, bits] with -100..100 axes.
export function encodeInput(i) {
  const q = (v) => Math.round(v * 100);
  return [q(i.throttle), q(i.steer), q(i.pitch), q(i.roll), (i.jump ? 1 : 0) | (i.boost ? 2 : 0) | (i.handbrake ? 4 : 0)];
}

export function decodeInput(a) {
  if (!a) return EMPTY_INPUT;
  return {
    throttle: a[0] / 100, steer: a[1] / 100, pitch: a[2] / 100, roll: a[3] / 100,
    jump: !!(a[4] & 1), boost: !!(a[4] & 2), handbrake: !!(a[4] & 4),
  };
}
