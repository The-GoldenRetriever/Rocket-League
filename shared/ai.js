// CPU players. Each Bot reads the game state and produces an input, like a human would.
import { V3, clamp, curve } from './math.js';
import { PHYS, predictBall } from './physics.js';
import { ARENA } from './arena.js';

export const DIFFICULTIES = {
  rookie: { label: 'Rookie', boost: 0.35, throttle: 0.82, dodge: false, jumpShot: false, aerial: 0, retarget: 0.3, noise: 500, recover: false, demo: 0 },
  pro: { label: 'Pro', boost: 1, throttle: 1, dodge: true, jumpShot: true, aerial: 650, retarget: 0.25, noise: 220, recover: true, demo: 0.18 },
  allstar: { label: 'All-Star', boost: 1, throttle: 1, dodge: true, jumpShot: true, aerial: 1500, retarget: 0.18, noise: 60, recover: true, demo: 0.32 },
};

const PRED_DT = 1 / 60;
const PRED_STEPS = 240;
const THROTTLE_CURVE = [[0, 1600], [PHYS.THROTTLE_TOP_SPEED - 10, 160], [PHYS.THROTTLE_TOP_SPEED, 0], [PHYS.CAR_MAX_SPEED, 0]];
// Time (s) after pressing jump to reach a given rise (uu) with a held jump.
const JUMP_RISE_TIME = [[0, 0], [50, 0.16], [100, 0.24], [150, 0.33], [200, 0.47], [230, 0.6]];

// Shared ball prediction, refreshed a few times per second per game.
function getPrediction(game) {
  if (!game._aiPred || game.tick - game._aiPred.tick >= 4 || game._aiPred.tick > game.tick) {
    const data = predictBall(game.ball, PRED_STEPS, PRED_DT, game._aiPred && game._aiPred.data);
    game._aiPred = { tick: game.tick, data };
  }
  return game._aiPred;
}

function travelTime(dist, v0, boost, useBoost) {
  let t = 0, d = 0, v = Math.max(v0, 0), b = boost;
  const step = 1 / 30;
  while (d < dist && t < 6) {
    let a = curve(THROTTLE_CURVE, v);
    const boosting = useBoost && b > 0 && v < PHYS.CAR_MAX_SPEED;
    if (boosting) { a += PHYS.BOOST_ACCEL; b -= PHYS.BOOST_USE * step; }
    v = Math.min(v + a * step, boosting ? PHYS.CAR_MAX_SPEED : Math.max(v, 1410));
    d += v * step;
    t += step;
  }
  return t;
}

function newInput() {
  return { throttle: 0, steer: 0, pitch: 0, roll: 0, jump: false, boost: false, handbrake: false };
}

export class Bot {
  constructor(id, difficulty = 'pro') {
    this.id = id;
    this.setDifficulty(difficulty);
    this.input = newInput();
    this.man = null;          // active maneuver: dodge / jumpshot / aerial / kickoff
    this.target = null;       // cached intercept plan
    this.retargetTimer = 0;
    this.stuckTime = 0;
    this.reverseTime = 0;
    this.role = 'attack';
    this.aimOffset = 0;
    this.noiseTouch = -2;
    this.noiseTick = -1e9;
  }

  setDifficulty(d) {
    this.difficulty = DIFFICULTIES[d] ? d : 'pro';
    this.d = DIFFICULTIES[this.difficulty];
  }

  think(game, dt) {
    const me = game.getPlayer(this.id);
    const inp = this.input;
    Object.assign(inp, newInput());
    if (!me || me.car.demolished || game.state === 'ended') return inp;
    const car = me.car;
    const attackSign = me.team === 0 ? 1 : -1;
    this.ctx = { game, me, car, attackSign, ownGoalY: -attackSign * ARENA.HY, oppGoalY: attackSign * ARENA.HY };

    if (game.state === 'countdown') { this.man = null; return inp; }

    if (this.man) {
      if (this.runManeuver(dt)) return inp;
      this.man = null;
    }

    // Upside down / on the side: flip back over.
    if (!car.onGround && car.hullTime < 0.15 && car.up.z < 0.5) {
      inp.jump = !car.prevJump;
      return inp;
    }
    if (!car.onGround) { this.recover(); return inp; }

    if (game.kickoffPending && game.ball.vel.lenSq() < 1 && game.ball.pos.x === 0 && game.ball.pos.y === 0) {
      this.kickoff();
      return inp;
    }

    this.assignRole();
    if (this.role !== 'goalie' && this.tryDemo()) { this.unstick(dt); return inp; }
    if (this.role === 'attack') this.attack(dt);
    else if (this.role === 'support') this.support();
    else this.goalie();

    this.unstick(dt);
    return inp;
  }

  // Rank teammates by how quickly they can get to the ball; best one attacks.
  assignRole() {
    const { game, me } = this.ctx;
    const mates = game.players.filter((p) => p.team === me.team && !p.car.demolished);
    if (mates.length <= 1) { this.role = 'attack'; return; }
    const ball = game.ball.pos;
    const sgn = me.team === 0 ? 1 : -1;
    const scoreOf = (p) => {
      const c = p.car;
      const d = c.pos.distTo(ball);
      const toBall = new V3().copy(ball).sub(c.pos).normalize();
      const facing = c.fwd.dot(toBall);
      const behind = (ball.y - c.pos.y) * sgn > 0 ? 0 : 900;   // on the wrong side of the ball
      return d - facing * 400 + behind - Math.min(c.vel.dot(toBall), 2000) * 0.4;
    };
    const ranked = mates.slice().sort((a, b) => scoreOf(a) - scoreOf(b) || a.id.localeCompare(b.id));
    const idx = ranked.indexOf(me);
    this.role = idx === 0 ? 'attack' : idx === 1 ? 'support' : 'goalie';
    // Anyone defends when the ball is about to go in and they're closest to the goal.
    const pred = getPrediction(game).data;
    if (this.role !== 'attack' && this.goalThreat(pred) && idx === ranked.length - 1) this.role = 'attack';
  }

  goalThreat(pred) {
    const { ownGoalY } = this.ctx;
    for (let i = 0; i < 150; i++) {
      const y = pred[i * 6 + 1];
      if (Math.abs(y) > ARENA.HY && Math.sign(y) === Math.sign(ownGoalY)) return true;
    }
    return false;
  }

  // ─── Behaviours ───

  kickoff() {
    const { game, me, car } = this.ctx;
    // Closest car on each team goes; ties broken by spawn side.
    const mates = game.players.filter((p) => p.team === me.team);
    const dist = (p) => Math.round(p.car.pos.len() / 50) * 50 + (p.car.pos.x * (me.team === 0 ? 1 : -1) < 0 ? 0 : 1);
    const taker = mates.slice().sort((a, b) => dist(a) - dist(b))[0];
    if (taker !== me) { this.support(); return; }
    const ballPos = new V3(0, 0, 0);
    const d = car.pos.distTo(ballPos);
    this.driveTo(ballPos, 0, true);
    this.input.boost = true;
    if (d < 650 && this.d.dodge) this.startDodge(0, 0.15);
  }

  attack(dt) {
    const { game, car, attackSign, oppGoalY, ownGoalY } = this.ctx;
    const inp = this.input;
    const pred = getPrediction(game);
    this.retargetTimer -= dt;
    if (!this.target || this.retargetTimer <= 0) {
      this.retargetTimer = this.d.retarget;
      this.target = this.findIntercept(pred);
    }
    const tg = this.target;
    if (!tg) { this.support(); return; }
    const timeLeft = tg.time - (game.tick - tg.tick) / 120;
    const ballAt = tg.ball;

    // Defensive emergency: we're on the wrong side and the ball is heading home.
    const wrongSide = (ballAt.y - car.pos.y) * attackSign < -200;
    if (wrongSide && this.goalThreat(pred.data) && Math.abs(car.pos.y - ownGoalY) > 900) {
      const post = new V3(Math.sign(ballAt.x || 1) * -500, ownGoalY + attackSign * 250, 0);
      this.driveTo(post, 0, true);
      inp.boost = inp.boost && this.d.boost > 0.5;
      return;
    }

    // Aerial: drive under the ball's path, then take off when the climb time matches.
    if (tg.aerial) {
      const climb = 0.45 + tg.ball.z / 900;
      const local = this.toLocal(tg.ball);
      const ang = Math.atan2(local.y, local.x);
      if (timeLeft <= climb + 0.1 && Math.abs(ang) < 0.4 && car.up.z > 0.9 && car.boost > 25) {
        this.man = { type: 'aerial', t: 0, interceptTick: game.tick + Math.round(timeLeft * 120), hitDir: tg.shotDir };
        this.runManeuver(dt);
        return;
      }
      if (timeLeft < climb - 0.3) { this.target = null; }
      const under = tg.approach.clone().addScaled(tg.shotDir, -tg.ball.z * 0.5);
      this.driveTo(under, Math.max(timeLeft - climb, 0.05), false);
      return;
    }

    // Attack through the ball: arrive fast when lined up behind the shot.
    const toBall = new V3(ballAt.x - car.pos.x, ballAt.y - car.pos.y, 0).normalize();
    const align = toBall.dot(tg.shotDir);
    const minSpeed = align > 0.7 ? 1800 : align > 0.3 ? 1300 : 700;
    this.driveTo(tg.approach, Math.max(timeLeft, 0.01), false, null, minSpeed);

    const dist = car.pos.distTo(ballAt);
    const local = this.toLocal(ballAt);
    const facing = Math.abs(Math.atan2(local.y, local.x));
    // Jump shot for a ball in the air.
    const level = car.up.z > 0.9;
    if (this.d.jumpShot && level && ballAt.z > 170 && ballAt.z < 300 && facing < 0.4) {
      const rise = ballAt.z - PHYS.RIDE - 60;
      const tJump = curve(JUMP_RISE_TIME, rise);
      if (Math.abs(timeLeft - tJump) < 0.03 && dist < 900) {
        this.man = { type: 'jumpshot', t: 0, hold: Math.min(0.2, tJump), dodgeAt: tJump - 0.05 };
        return;
      }
    }
    // Dodge into the ball for power.
    if (this.d.dodge && level && ballAt.z < 170 && facing < 0.3 && timeLeft < 0.32 && timeLeft > 0.12 && dist < 520 && car.vel.len() > 600) {
      const side = clamp(-local.y / 150, -0.6, 0.6);
      this.startDodge(side, 0.08);
    }
    void oppGoalY;
  }

  // Search the prediction for the first ball position we can reach in time.
  findIntercept(pred) {
    const { car, attackSign, oppGoalY, ownGoalY, game } = this.ctx;
    const data = pred.data;
    const speed = Math.max(0, car.vel.dot(car.fwd));
    const groundZ = this.d.jumpShot ? 300 : 170;
    const canAerial = this.d.aerial > 0 && car.boost > 35;
    // Aim error is re-rolled per touch, not per retarget, so the approach line stays steady.
    const touchTick = game.lastTouch ? game.lastTouch.tick : -1;
    if (touchTick !== this.noiseTouch || game.tick - this.noiseTick > 360) {
      this.noiseTouch = touchTick;
      this.noiseTick = game.tick;
      this.aimOffset = (Math.random() * 2 - 1) * this.d.noise;
    }
    let fallback = null;
    for (let i = 2; i < PRED_STEPS; i += 3) {
      const o = i * 6;
      const b = new V3(data[o], data[o + 1], data[o + 2]);
      if (Math.abs(b.y) > ARENA.HY) break;
      const t = (i + 1) * PRED_DT;
      // Aim: shoot at the far side of the opponent goal, or clear away from our own goal.
      const nearOwn = Math.abs(b.y - ownGoalY) < 2500;
      let shotDir;
      if (nearOwn && (b.y - car.pos.y) * attackSign < 0) {
        shotDir = new V3(Math.sign(b.x || 1), attackSign * 0.6, 0).normalize();
      } else {
        const aim = new V3(clamp(-b.x * 0.15, -ARENA.GOAL_HW * 0.6, ARENA.GOAL_HW * 0.6) + this.aimOffset, oppGoalY, 0);
        shotDir = aim.sub(new V3(b.x, b.y, 0)).normalize();
      }
      const toBall = new V3(b.x - car.pos.x, b.y - car.pos.y, 0);
      const toBallDir = toBall.clone().normalize();
      const align = toBallDir.dot(shotDir);
      // Good enough angle: hit through the ball. Wrong side: loop round to a set-up spot.
      const offset = align > 0.15
        ? PHYS.BALL_R + 70
        : Math.min(500 + 500 * (0.15 - align), toBall.len() * 0.8);
      const approach = new V3(b.x - shotDir.x * offset, b.y - shotDir.y * offset, 0);
      approach.x = clamp(approach.x, -ARENA.HX + 200, ARENA.HX - 200);
      approach.y = clamp(approach.y, -ARENA.HY + 150, ARENA.HY - 150);
      const toApp = new V3(approach.x - car.pos.x, approach.y - car.pos.y, 0);
      const dist = toApp.len();
      const local = this.toLocal(approach);
      const turn = Math.abs(Math.atan2(local.y, local.x)) * 0.45;
      const tt = travelTime(dist, speed, car.boost, this.d.boost > 0.5) / this.d.throttle + turn;
      const plan = { ball: b, approach, time: t, tick: game.tick, shotDir };
      if (b.z > groundZ) {
        // Aerial: rough time = drive under it + climb at ~ boost-limited rate.
        if (!canAerial || b.z > this.d.aerial || t < 0.8) continue;
        const flat = Math.hypot(b.x - car.pos.x, b.y - car.pos.y);
        const climb = 0.45 + b.z / 900;
        if (travelTime(Math.max(flat - b.z * 0.6, 0), speed, car.boost, true) + climb <= t && car.boost > b.z / 25) {
          plan.aerial = true;
          return plan;
        }
        continue;
      }
      if (!fallback) fallback = plan;
      if (tt <= t) return plan;
    }
    if (fallback) return fallback;
    const last = (PRED_STEPS - 1) * 6;
    const b = new V3(data[last], data[last + 1], Math.min(data[last + 2], 100));
    return { ball: b, approach: b.clone(), time: PRED_STEPS * PRED_DT, tick: game.tick, shotDir: new V3(0, attackSign, 0) };
  }

  support() {
    const { game, car, attackSign, ownGoalY } = this.ctx;
    const ball = game.ball.pos;
    // Low on boost: grab the nearest big pad on our half.
    if (car.boost < 35 && this.d.boost > 0.5) {
      let best = null, bd = Infinity;
      for (const pad of game.pads) {
        if (!pad.big || pad.timer > 1.5) continue;
        if ((pad.y - ownGoalY) * attackSign > ARENA.HY * 1.1) continue;
        const d = Math.hypot(pad.x - car.pos.x, pad.y - car.pos.y);
        if (d < bd) { bd = d; best = pad; }
      }
      if (best && bd < 3500) { this.driveTo(new V3(best.x, best.y, 0), 0, true); return; }
    }
    const pos = new V3(ball.x * 0.45, clamp(ball.y - attackSign * 2600, -ARENA.HY + 800, ARENA.HY - 800), 0);
    if ((pos.y - ownGoalY) * attackSign < 600) pos.y = ownGoalY + attackSign * 600;
    this.driveTo(pos, 1.6, false, ball);
  }

  goalie() {
    const { game, attackSign, ownGoalY } = this.ctx;
    const ball = game.ball.pos;
    const pos = new V3(clamp(ball.x * 0.25, -600, 600), ownGoalY + attackSign * 380, 0);
    this.driveTo(pos, 1.2, false, ball);
  }

  // Supersonic with an opponent lined up ahead and the ball far away: go for the demolition.
  tryDemo() {
    const { game, me, car } = this.ctx;
    const cone = this.d.demo;
    if (!cone || car.boost < 15 || !car.onGround || car.up.z < 0.8) return false;
    const speed = car.vel.dot(car.fwd);
    if (speed < 1900 || car.pos.distTo(game.ball.pos) < 1500) return false;
    let best = null, bd = Infinity;
    for (const p of game.players) {
      if (p.team === me.team || p.car.demolished) continue;
      const local = this.toLocal(p.car.pos);
      const dist = Math.hypot(local.x, local.y);
      if (local.x > 0 && dist < 2000 && Math.abs(Math.atan2(local.y, local.x)) < cone && Math.abs(local.z) < 160 && dist < bd) {
        best = p; bd = dist;
      }
    }
    if (!best) return false;
    // Lead the target by where it will be when we arrive.
    const aim = best.car.pos.clone().addScaled(best.car.vel, (bd / speed) * 0.85);
    this.driveTo(aim, 0, true);
    this.input.throttle = 1;
    this.input.boost = car.boost > 0;
    this.input.handbrake = false;
    return true;
  }

  // ─── Driving primitives ───

  toLocal(p) {
    const { car } = this.ctx;
    return car.quat.unrotate(new V3().copy(p).sub(car.pos));
  }

  // Drive toward `target`, arriving in `time` seconds (0 = as fast as possible).
  // `face` makes the car turn to look at a point once it has arrived.
  driveTo(target, time, hurry, face, minSpeed = 0) {
    const { car } = this.ctx;
    const inp = this.input;
    const local = this.toLocal(target);
    const dist = Math.hypot(local.x, local.y);
    let angle = Math.atan2(local.y, local.x);
    const speed = car.vel.dot(car.fwd);

    if (face && dist < 250) {
      const lf = this.toLocal(face);
      angle = Math.atan2(lf.y, lf.x);
      inp.steer = clamp(-angle * 2.5, -1, 1);
      inp.throttle = Math.abs(angle) > 0.4 ? 0.4 : -clamp(speed / 500, -1, 1);
      return;
    }

    const yawRate = car.ang.dot(car.up);
    inp.steer = clamp(-angle * 2.8 - yawRate * 0.25, -1, 1);
    // Tight turns: powerslide at speed instead of braking.
    inp.handbrake = Math.abs(angle) > 1.3 && speed > 600 && car.up.z > 0.7;

    let desired = PHYS.CAR_MAX_SPEED;
    if (time > 0 && !hurry) desired = clamp(dist / time, 0, PHYS.CAR_MAX_SPEED);
    desired = Math.max(desired, minSpeed);
    if (face && dist < 900) desired = Math.min(desired, dist * 1.5);

    if (desired > speed + 80) inp.throttle = 1;
    else if (desired < speed - 400) inp.throttle = -1;
    else inp.throttle = clamp((desired - speed) / 300 + 0.3, 0, 1);
    // Target right behind us and close: reverse rather than looping.
    if (Math.abs(angle) > 2.6 && dist < 500 && speed < 400) { inp.throttle = -1; inp.steer = -inp.steer; inp.handbrake = false; }
    inp.throttle *= this.d.throttle;

    const wantBoost = desired > speed + 300 && desired > 1300 && Math.abs(angle) < 0.3 && car.up.z > 0.7;
    inp.boost = wantBoost && car.boost > 0 && speed < 2250 && (this.d.boost >= 1 || car.boost > 100 * (1 - this.d.boost));
  }

  unstick(dt) {
    const { car } = this.ctx;
    const inp = this.input;
    if (this.reverseTime > 0) {
      this.reverseTime -= dt;
      inp.throttle = -1;
      inp.steer = -inp.steer;
      inp.boost = false;
      return;
    }
    if (car.onGround && Math.abs(inp.throttle) > 0.5 && car.vel.len() < 80) this.stuckTime += dt;
    else this.stuckTime = 0;
    if (this.stuckTime > 1) { this.reverseTime = 0.8; this.stuckTime = 0; }
  }

  // Air: land on wheels, nose pointed where we're going.
  recover() {
    const { car } = this.ctx;
    if (!this.d.recover) return;
    const v = new V3(car.vel.x, car.vel.y, 0);
    const dir = v.lenSq() > 100 ? v.normalize() : new V3(car.fwd.x, car.fwd.y, 0).normalize();
    this.aimAt(dir, true);
    this.input.throttle = 1;
  }

  // Orient the nose along world direction `dir`, keeping the roof up.
  aimAt(dir, levelRoll) {
    const { car } = this.ctx;
    const inp = this.input;
    const d = car.quat.unrotate(new V3().copy(dir));
    const w = car.quat.unrotate(new V3().copy(car.ang));
    const errUp = Math.atan2(d.z, Math.hypot(d.x, d.y));
    const errLeft = Math.atan2(d.y, d.x);
    inp.pitch = clamp(errUp * 3.5 + w.y * 0.6, -1, 1);
    inp.steer = clamp(-errLeft * 3.5 + w.z * 0.6, -1, 1);
    if (levelRoll) {
      const z = car.quat.unrotate(new V3(0, 0, 1));
      inp.roll = clamp(-Math.atan2(z.y, z.z) * 3 - w.x * 0.5, -1, 1);
    }
  }

  startDodge(side, delay) {
    this.man = { type: 'dodge', t: 0, side, delay };
  }

  // Returns true while the maneuver is still running.
  runManeuver(dt) {
    const m = this.man;
    const { car, game } = this.ctx;
    const inp = this.input;
    m.t += dt;
    switch (m.type) {
      case 'dodge': {
        if (m.t < m.delay) { inp.jump = true; inp.throttle = 1; return true; }
        if (m.t < m.delay + 0.05) { inp.jump = false; inp.throttle = 1; return true; }
        if (m.t < m.delay + 0.1) { inp.jump = true; inp.pitch = -1; inp.steer = m.side; inp.throttle = 1; return true; }
        if (m.t < m.delay + 0.75) { inp.pitch = -1; inp.throttle = 1; return true; }
        return false;
      }
      case 'jumpshot': {
        inp.throttle = 1;
        if (m.t < m.hold) { inp.jump = true; return true; }
        const ball = game.ball.pos;
        const local = this.toLocal(ball);
        if (m.t > m.dodgeAt && this.d.dodge && !car.doubleJumped && car.pos.distTo(ball) < 260) {
          const side = clamp(-local.y / Math.max(Math.abs(local.x), 1), -1, 1);
          inp.jump = true;
          inp.pitch = -clamp(local.x / 100, -1, 1);
          inp.steer = side;
          return true;
        }
        if (car.onGround && m.t > 0.25) return false;
        return m.t < 1.3;
      }
      case 'aerial': {
        const T = (m.interceptTick - game.tick) / 120;
        if (T < -0.3 || m.t > 3.2 || (m.t > 0.4 && car.onGround)) return false;
        // Retarget on the live prediction at the planned moment.
        const pred = getPrediction(game);
        const idx = clamp(Math.round(((m.interceptTick - pred.tick) / 120) / PRED_DT) - 1, 0, PRED_STEPS - 1);
        const o = idx * 6;
        const ball = new V3(pred.data[o], pred.data[o + 1], pred.data[o + 2]);
        const target = ball.addScaled(m.hitDir, -PHYS.BALL_R * 0.8);
        if (m.t < 0.2) { inp.jump = true; return true; }
        const tt = Math.max(T, 0.05);
        const delta = target.clone().sub(car.pos).addScaled(car.vel, -tt);
        delta.z += 0.5 * PHYS.GRAVITY * tt * tt;
        const need = 2 * delta.len() / (tt * tt);
        const dir = delta.clone().normalize();
        this.aimAt(dir, true);
        inp.boost = car.fwd.dot(dir) > 0.8 && need > 150 && car.boost > 0;
        inp.throttle = 1;
        // Double jump with a neutral stick so it doesn't become a dodge.
        if (m.t >= 0.23 && m.t < 0.27 && !car.doubleJumped && target.z - car.pos.z > 350) {
          inp.jump = true; inp.pitch = 0; inp.steer = 0; inp.roll = 0;
        }
        // Flip into the ball at the last moment.
        if (T < 0.12 && car.pos.distTo(game.ball.pos) < 230 && !car.doubleJumped) {
          inp.jump = true; inp.pitch = -1; inp.steer = 0; inp.roll = 0;
        }
        return true;
      }
    }
    return false;
  }
}
