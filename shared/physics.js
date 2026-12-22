// Core physics: cars, ball, and every collision between them and the arena.
// Runs identically in the browser (prediction / offline) and on the server.
//
// Car-soccer physics constants and behaviours (raycast-wheel suspension and tyre friction,
// engine/brake forces, jump timings, flip torque and impulse rules, ball contact
// properties, bump curves…) follow the values documented by the open-source RocketSim
// project (MIT). The implementation here is our own.
import { V3, Quat, clamp, sign, curve } from './math.js';
import { arenaSDF, arenaNormal } from './arena.js';

export const TICK_RATE = 120;
export const DT = 1 / TICK_RATE;

const TORQUE_SCALE = (2 * Math.PI / 65536) * 1000;   // converts game torque units to rad/s²

export const PHYS = {
  GRAVITY: 650,

  // Ball
  BALL_R: 91.25,           // radius for car contacts
  BALL_ARENA_R: 93.15,     // arena contact radius (includes the surface collision margin)
  BALL_MASS: 30,
  BALL_MAX_SPEED: 6000,
  BALL_DRAG: 0.03,         // fraction of velocity lost per second (compounding)
  BALL_MAX_ANG: 6,
  BALL_RESTITUTION: 0.6,   // ball vs arena
  BALL_FRICTION: 0.35,     // ball vs arena
  RESTITUTION_THRESHOLD: 10,

  // Car body (standard body type)
  CAR_MASS: 180,
  CAR_HALF: new V3(120.507 / 2, 86.6994 / 2, 38.6591 / 2),
  // The hitbox sits forward of and above the car's origin (centre of mass), so the
  // car pivots behind its hitbox centre when it flips and turns.
  HITBOX_OFFSET: new V3(13.8757, 0, 20.755),
  CAR_MAX_SPEED: 2530,     // ~10% above the reference 2300
  THROTTLE_TOP_SPEED: 1550, // engine stops pushing here (~10% above the reference 1410)
  CAR_MAX_ANG: 5.5,
  CAR_WORLD_FRICTION: 0.3,
  CAR_WORLD_RESTITUTION: 0.3,
  CAR_CAR_FRICTION: 0.09,
  CAR_CAR_RESTITUTION: 0.1,
  CAR_BALL_FRICTION: 2.0,

  // Driving: engine and brakes act through the wheels.
  ENGINE_FORCE: 180 * 400,               // per wheel, scaled by the drive-speed curve
  BRAKE_FORCE: 180 * (14.25 + 1 / 3),    // per wheel
  COAST_BRAKE: 0.15,
  STOPPING_SPEED: 25,      // below this with no throttle the car brakes to a stop
  THROTTLE_DEADZONE: 0.001,
  AIR_THROTTLE: 200 / 3,
  STEER_SCALE: 1.2,        // steering a bit sharper than the reference angles
  POWERSLIDE_RISE: 5,
  POWERSLIDE_FALL: 2,
  BOOST_ACCEL_GROUND: 2975 / 3 * 1.1,
  BOOST_ACCEL_AIR: 3175 / 3 * 1.1,
  BOOST_USE: 100 / 3,
  BOOST_MIN_TIME: 0.1,     // a boost tap fires for at least this long

  // Suspension (raycast wheels)
  SUSP_STIFFNESS: 500,
  SUSP_DAMP_COMPRESS: 25,
  SUSP_DAMP_RELAX: 40,
  SUSP_TRAVEL: 12,
  SUSP_SUBTRACT: 2.5,
  SUSP_ERP: 0.2,

  // Jumping and flipping
  JUMP_IMPULSE: 875 / 3,
  JUMP_ACCEL: 4375 / 3,
  JUMP_MIN_TIME: 0.025,
  JUMP_MAX_TIME: 0.2,
  JUMP_RESET_PAD: 1 / 40,
  DOUBLEJUMP_MAX_DELAY: 1.25,  // after the first jump has finished
  DODGE_DEADZONE: 0.5,         // |pitch| + |yaw| + |roll| needed to flip instead of double jump
  FLIP_PITCHLOCK_EXTRA: 0.3,
  FLIP_Z_DAMP: 0.35,           // per 1/120 s
  FLIP_Z_DAMP_START: 0.15,
  FLIP_Z_DAMP_END: 0.21,
  FLIP_IMPULSE: 500,
  FLIP_SIDE_SPEED_SCALE: 1.9,
  FLIP_BACK_SPEED_SCALE: 2.5,
  FLIP_BACK_SCALE: 16 / 15,
  AUTOFLIP_IMPULSE: 200,
  AUTOFLIP_TORQUE: 50,
  AUTOFLIP_TIME: 0.4,
  AUTOFLIP_ROLL: 2.8,
  AUTOROLL_FORCE: 100,
  AUTOROLL_TORQUE: 80,

  SUPERSONIC: 2420,
  SUPERSONIC_EXIT: 2310,
  SUPERSONIC_MAINTAIN: 1,
  RIDE: 17,          // height of the car origin above the surface at rest
  BUMP_COOLDOWN: 0.25,
  BUMP_BUMPER_X: 64.5, // contact this far forward of the origin counts as a bumper hit
  DEMO_RESPAWN: 3,
};

// Flip profiles. "fast" (default): quicker rotation, more flip speed, harder flip shots, a
// higher double jump, and the second jump/flip stays available until used or you land.
// "classic": the reference game's timing, impulses and 1.25 s second-jump window.
export const FLIPS = {
  classic: { time: 0.65, roll: 260, pitch: 224, cap: PHYS.CAR_MAX_ANG, bleed: 1, impulse: 1, hitBoost: 1, doubleJump: 1, window: PHYS.DOUBLEJUMP_MAX_DELAY },
  fast: { time: 0.52, roll: 390, pitch: 336, cap: 12.5, bleed: 0.06, impulse: 1.65, hitBoost: 1.2, doubleJump: 2.2, window: Infinity },
};

// Wheels (front-left, front-right, back-left, back-right): suspension hard point in
// the car frame, radius, suspension rest length and spring force scale.
const WHEEL_DEFS = [
  { pos: new V3(51.25, 25.9, 20.755), radius: 12.5, rest: 38.755 - 12, scale: 36 - 1 / 4, front: true },
  { pos: new V3(51.25, -25.9, 20.755), radius: 12.5, rest: 38.755 - 12, scale: 36 - 1 / 4, front: true },
  { pos: new V3(-33.75, 29.5, 20.755), radius: 15, rest: 37.055 - 12, scale: 54 + 1 / 4 + 1.5 / 100, front: false },
  { pos: new V3(-33.75, -29.5, 20.755), radius: 15, rest: 37.055 - 12, scale: 54 + 1 / 4 + 1.5 / 100, front: false },
];
export const WHEEL_LAYOUT = WHEEL_DEFS.map((w) => ({ x: w.pos.x, y: w.pos.y, z: w.pos.z, radius: w.radius }));

// Air control torque and damping (rad/s²), our local frame: x = roll right, y = nose down, z = yaw left.
const AIR = {
  pitch: 130 * TORQUE_SCALE, yaw: 95 * TORQUE_SCALE, roll: 400 * TORQUE_SCALE,
  dPitch: 30 * TORQUE_SCALE, dYaw: 20 * TORQUE_SCALE, dRoll: 50 * TORQUE_SCALE,
};

const DRIVE_SPEED_CURVE = [[0, 1], [PHYS.THROTTLE_TOP_SPEED - 10, 0.1], [PHYS.THROTTLE_TOP_SPEED, 0]];
const STEER_ANGLE = [[0, 0.53356], [500, 0.3193], [1000, 0.18203], [1500, 0.1057], [1750, 0.08507], [3000, 0.03454]];
const SLIDE_STEER_ANGLE = [[0, 0.39235], [2500, 0.1261]];
const LAT_FRICTION = [[0, 1], [1, 0.2]];
const HANDBRAKE_LONG_FRICTION = [[0, 0.5], [1, 0.9]];
const HANDBRAKE_LAT_FRICTION = 0.1;
const NON_STICKY_FRICTION = [[0, 0.1], [0.7075, 0.5], [1, 1]];
const HIT_SCALE = [[0, 0.65], [500, 0.65], [2300, 0.55], [4600, 0.3]];
const BUMP_GROUND = [[0, 5 / 6], [1400, 1100], [2200, 1530]];
const BUMP_AIR = [[0, 5 / 6], [1400, 1390], [2200, 1945]];
const BUMP_UP = [[0, 2 / 6], [1400, 278], [2200, 417]];
const ROLLING_BRAKE_GAIN = 113.73963;
const FRICTION_SCALE = PHYS.CAR_MASS / 3;

const H = PHYS.CAR_HALF;
const HO = PHYS.HITBOX_OFFSET;
const INV_I = (() => {
  const m = PHYS.CAR_MASS, a = 2 * H.x, b = 2 * H.y, c = 2 * H.z;
  return new V3(12 / (m * (b * b + c * c)), 12 / (m * (a * a + c * c)), 12 / (m * (a * a + b * b)));
})();
const BALL_INV_I = 1 / (0.4 * PHYS.BALL_MASS * PHYS.BALL_R * PHYS.BALL_R);

// Hull sample points (hitbox corners, edge midpoints, face centres) for arena contact.
const HULL = [];
for (const x of [-1, 0, 1]) for (const y of [-1, 0, 1]) for (const z of [-1, 0, 1]) {
  if (x || y || z) HULL.push(new V3(HO.x + x * H.x, HO.y + y * H.y, HO.z + z * H.z));
}

export const EMPTY_INPUT = Object.freeze({ throttle: 0, steer: 0, pitch: 0, roll: 0, jump: false, boost: false, handbrake: false });

// scratch vectors
const tA = new V3(), tB = new V3(), tC = new V3(), tD = new V3(), tN = new V3(), tR = new V3();
const wA = new V3(), wB = new V3(), wC = new V3(), wD = new V3();
const iA = new V3(), iB = new V3();   // private to applyImpulse / impulseDenom

// ───────────────────────────────── Ball ─────────────────────────────────

export class Ball {
  constructor() {
    this.pos = new V3(0, 0, PHYS.BALL_ARENA_R);
    this.vel = new V3();
    this.ang = new V3();
  }
  reset() {
    this.pos.set(0, 0, PHYS.BALL_ARENA_R);
    this.vel.set(0, 0, 0);
    this.ang.set(0, 0, 0);
  }
  // Returns the strongest wall impact speed this tick (for sound), 0 if none.
  step(dt) {
    return ballStep(this.pos, this.vel, this.ang, dt);
  }
}

export function ballStep(pos, vel, ang, dt) {
  vel.z -= PHYS.GRAVITY * dt;
  vel.scale(Math.pow(1 - PHYS.BALL_DRAG, dt));
  pos.addScaled(vel, dt);
  const impact = ballArena(pos, vel, ang);
  vel.clampLen(PHYS.BALL_MAX_SPEED);
  ang.clampLen(PHYS.BALL_MAX_ANG);
  return impact;
}

// Sphere vs arena: restitution on the normal, Coulomb friction (with spin) on the tangent.
function ballArena(pos, vel, ang) {
  const R = PHYS.BALL_ARENA_R;
  const d = arenaSDF(pos.x, pos.y, pos.z);
  if (d >= R) return 0;
  const n = arenaNormal(pos.x, pos.y, pos.z, tN);
  pos.addScaled(n, R - d);
  const vn = vel.dot(n);
  if (vn >= 0) return 0;
  const newVn = -vn < PHYS.RESTITUTION_THRESHOLD ? 0 : -PHYS.BALL_RESTITUTION * vn;
  const jn = newVn - vn;            // normal impulse per unit mass
  // Slip of the contact point (r = -n R) before the normal impulse.
  tR.copy(n).scale(-R);
  const vc = tA.crossTo(ang, tR).add(vel);
  vc.addScaled(n, -vc.dot(n));
  vel.addScaled(n, jn);
  const slip = vc.len();
  if (slip > 1e-4) {
    // Effective tangential mass of a solid sphere hit at its surface.
    const k = 1 + R * R * PHYS.BALL_MASS * BALL_INV_I;
    const dv = Math.min(slip / k, PHYS.BALL_FRICTION * jn);
    const t = tB.copy(vc).scale(-dv / slip);
    vel.add(t);
    ang.addScaled(tC.crossTo(tR, t), PHYS.BALL_MASS * BALL_INV_I);
  }
  return -vn;
}

// Cheap ball-only prediction for AI and HUD. Returns flat [x,y,z,vx,vy,vz] per step.
export function predictBall(ball, steps, dt, out) {
  const p = tD.copy(ball.pos), v = new V3().copy(ball.vel), w = new V3().copy(ball.ang);
  out = out || new Float32Array(steps * 6);
  for (let i = 0; i < steps; i++) {
    ballStep(p, v, w, dt);
    const o = i * 6;
    out[o] = p.x; out[o + 1] = p.y; out[o + 2] = p.z;
    out[o + 3] = v.x; out[o + 4] = v.y; out[o + 5] = v.z;
  }
  return out;
}

// ───────────────────────────────── Car ─────────────────────────────────

// Fields that make up a car's simulation state (order matters for serialization).
export const CAR_STATE_KEYS = [
  'boost', 'boosting', 'boostTime', 'onGround', 'wheelContacts', 'handbrakeVal',
  'isJumping', 'hasJumped', 'jumpTime', 'hasDoubleJumped', 'hasFlipped', 'isFlipping', 'flipTime',
  'flipRoll', 'flipPitch', 'flipCancelled', 'airTime', 'airTimeSinceJump', 'isAutoFlipping', 'autoFlipTimer', 'autoFlipDir',
  'supersonic', 'supersonicTime', 'demolished', 'respawnTimer', 'prevJump', 'hullTime', 'hullNz',
  'lastBallTick', 'lastExtraTick', 'bumpCooldown', 'bumpOther',
];

function newWheel(def) {
  return {
    def, contact: false, world: false, onBall: false, hard: new V3(), point: new V3(), normal: new V3(0, 0, 1),
    susLen: def.rest, relVel: 0, clipInv: 1, pushback: 0, impulse: new V3(), relPos: new V3(),
  };
}

export class Car {
  constructor(id, team) {
    this.id = id;
    this.team = team;
    this.pos = new V3();
    this.vel = new V3();
    this.quat = new Quat();
    this.ang = new V3();
    this.fwd = new V3(1, 0, 0);
    this.left = new V3(0, 1, 0);
    this.up = new V3(0, 0, 1);
    this.groundN = new V3(0, 0, 1);
    this.hullN = new V3(0, 0, 1);
    this.wheels = WHEEL_DEFS.map(newWheel);
    this.boost = 33;
    this.boosting = false;
    this.boostTime = 0;
    this.onGround = false;
    this.wheelContacts = 0;
    this.handbrakeVal = 0;
    this.isJumping = false;
    this.hasJumped = false;
    this.jumpTime = 0;
    this.hasDoubleJumped = false;
    this.hasFlipped = false;
    this.isFlipping = false;
    this.flipTime = 0;
    this.flipRoll = 0;        // flip torque direction (roll right +)
    this.flipPitch = 0;       // flip torque direction (nose down +)
    this.flipCancelled = false;
    this.airTime = 0;
    this.airTimeSinceJump = 0;
    this.isAutoFlipping = false;
    this.autoFlipTimer = 0;
    this.autoFlipDir = 0;
    this.supersonic = false;
    this.supersonicTime = 0;
    this.demolished = false;
    this.respawnTimer = 0;
    this.prevJump = false;
    this.hullTime = 99;       // seconds since the hull last touched the arena
    this.hullNz = 0;          // z of that contact normal
    this.lastBallTick = -10;  // last tick touching the ball
    this.lastExtraTick = -10; // last tick the extra hit impulse was applied
    this.bumpCooldown = 0;
    this.bumpOther = '';
    this.steerAngle = 0;      // front wheel angle (visual + physics), + = right
    this.flips = FLIPS.classic;
  }

  // Convenience views used by AI, camera and HUD.
  get dodging() { return this.isFlipping; }
  get rightTime() { return this.isAutoFlipping ? this.autoFlipTimer : 0; }
  get doubleJumped() { return this.hasDoubleJumped || this.hasFlipped; }
  get jumped() { return this.hasJumped; }

  place(x, y, yaw, z = PHYS.RIDE) {
    this.pos.set(x, y, z);
    this.vel.set(0, 0, 0);
    this.ang.set(0, 0, 0);
    this.quat.copy(Quat.fromYaw(yaw));
    this.onGround = true;
    this.wheelContacts = 4;
    this.isJumping = this.hasJumped = this.hasDoubleJumped = this.hasFlipped = this.isFlipping = false;
    this.isAutoFlipping = false;
    this.jumpTime = this.flipTime = this.airTime = this.airTimeSinceJump = 0;
    this.supersonic = false;
    this.supersonicTime = 0;
    this.demolished = false;
    this.handbrakeVal = 0;
    this.boosting = false;
    this.updateAxes();
  }

  updateAxes() {
    this.quat.rotate(this.fwd.set(1, 0, 0));
    this.quat.rotate(this.left.set(0, 1, 0));
    this.quat.rotate(this.up.set(0, 0, 1));
  }

  // World-space inverse inertia applied to v (in place).
  applyInvInertia(v) {
    this.quat.unrotate(v);
    v.x *= INV_I.x; v.y *= INV_I.y; v.z *= INV_I.z;
    return this.quat.rotate(v);
  }

  localToWorld(local, out) {
    return this.quat.rotate(out.copy(local)).add(this.pos);
  }

  // Apply an impulse J at offset r from the centre of mass.
  applyImpulse(J, r) {
    this.vel.addScaled(J, 1 / PHYS.CAR_MASS);
    this.ang.add(this.applyInvInertia(iA.crossTo(r, J)));
  }

  // 1 / effective mass for an impulse along n at offset r.
  impulseDenom(r, n) {
    const rn = iA.crossTo(r, n);
    return 1 / PHYS.CAR_MASS + n.dot(iB.crossTo(this.applyInvInertia(rn), r));
  }

  // Roll angle (positive = rolled right), as used by the turtle auto-flip.
  rollAngle() {
    return Math.atan2(this.left.z, this.up.z);
  }

  // Suspension raycasts straight down (car frame) from each wheel's hard point, against
  // the arena and the ball. Wheels standing on the ball count as ground (flip resets).
  castWheels(ball, dt) {
    const down = wA.copy(this.up).scale(-1);
    let count = 0;
    this.groundN.set(0, 0, 0);
    for (const w of this.wheels) {
      const d = w.def;
      this.localToWorld(d.pos, w.hard);
      const len = d.rest + PHYS.SUSP_TRAVEL + d.radius - PHYS.SUSP_SUBTRACT;
      let t = Infinity, s = 0;
      for (let k = 0; k < 20; k++) {
        const dist = arenaSDF(w.hard.x + down.x * s, w.hard.y + down.y * s, w.hard.z + down.z * s);
        if (dist < 0.05) { t = s; break; }
        s += dist;
        if (s > len) break;
      }
      let onBall = false;
      if (ball) {
        const oc = wB.copy(w.hard).sub(ball.pos);
        const b = oc.dot(down), c = oc.lenSq() - PHYS.BALL_R * PHYS.BALL_R;
        const disc = b * b - c;
        if (disc >= 0) {
          const tb = -b - Math.sqrt(disc);
          if (tb >= 0 && tb <= len && tb < t) { t = tb; onBall = true; }
        }
      }
      w.contact = t <= len;
      w.onBall = w.contact && onBall;
      w.world = w.contact && !onBall;
      w.pushback = 0;
      if (!w.contact) {
        w.susLen = d.rest + PHYS.SUSP_TRAVEL;
        w.relVel = 0;
        w.clipInv = 1;
        w.normal.copy(this.up);
        continue;
      }
      count++;
      w.point.copy(w.hard).addScaled(down, t);
      if (onBall) w.normal.copy(w.point).sub(ball.pos).normalize();
      else arenaNormal(w.point.x, w.point.y, w.point.z, w.normal);
      this.groundN.add(w.normal);
      w.susLen = clamp(t - d.radius, d.rest - PHYS.SUSP_TRAVEL, d.rest + PHYS.SUSP_TRAVEL);
      w.relPos.copy(w.point).sub(this.pos);
      const vAt = wB.crossTo(this.ang, w.relPos).add(this.vel);
      const denom = w.normal.dot(this.up);
      if (denom > 0.1) { w.relVel = w.normal.dot(vAt) / denom; w.clipInv = 1 / denom; }
      else { w.relVel = 0; w.clipInv = 10; }
      // Bottomed out against the arena: an extra push-back stops the chassis sinking in.
      const thresh = d.rest + d.radius - PHYS.SUSP_SUBTRACT;
      if (w.world && t < thresh) {
        const posErr = PHYS.SUSP_ERP * (thresh - t) / dt;
        const velErr = -w.normal.dot(vAt);
        w.pushback = Math.max(0, (posErr + velErr) / this.impulseDenom(w.relPos, w.normal)) / 4;
      }
    }
    this.wheelContacts = count;
    if (count) this.groundN.normalize(); else this.groundN.copy(this.up);
  }

  // Engine, brakes, steering and tyre friction → per-wheel friction impulses.
  updateWheels(input, realThrottle, forwardSpeed, ball, dt) {
    const absFs = Math.abs(forwardSpeed);
    const hb = this.handbrakeVal;
    let engineThrottle = realThrottle, realBrake = 0;
    if (!input.handbrake) {
      if (Math.abs(realThrottle) >= PHYS.THROTTLE_DEADZONE) {
        // Throttling against your direction of travel brakes instead.
        if (absFs > PHYS.STOPPING_SPEED && sign(realThrottle) !== sign(forwardSpeed)) {
          realBrake = 1;
          engineThrottle = 0;
        }
      } else {
        engineThrottle = 0;
        realBrake = absFs < PHYS.STOPPING_SPEED ? 1 : PHYS.COAST_BRAKE;
      }
    }
    let driveScale = curve(DRIVE_SPEED_CURVE, absFs);
    if (this.wheelContacts < 3) driveScale /= 4;
    const engineForce = engineThrottle * PHYS.ENGINE_FORCE * driveScale;
    const brakeForce = realBrake * PHYS.BRAKE_FORCE;

    let steerAngle = curve(STEER_ANGLE, absFs);
    if (hb > 0) steerAngle += (curve(SLIDE_STEER_ANGLE, absFs) - steerAngle) * hb;
    steerAngle *= input.steer * PHYS.STEER_SCALE;
    this.steerAngle = steerAngle;
    const cs = Math.cos(-steerAngle), sn = Math.sin(-steerAngle);

    for (const w of this.wheels) {
      w.impulse.set(0, 0, 0);
      if (!w.contact) continue;
      const n = w.normal;
      // Wheel axle (points left); front wheels are rotated by the steering angle.
      const axle = wA.copy(this.left);
      if (w.def.front) axle.scale(cs).addScaled(this.fwd, -sn);
      // Tyre friction from the slip ratio at the wheel.
      const delta = wB.copy(w.hard).sub(this.pos);
      const vw = wC.crossTo(this.ang, delta).add(this.vel);
      const longDir = tN.crossTo(axle, n);
      const lat = Math.abs(vw.dot(axle));
      const ratio = lat > 5 ? lat / (Math.abs(vw.dot(longDir)) + lat) : 0;
      let latF = curve(LAT_FRICTION, ratio), longF = 1;
      if (hb > 0) {
        latF *= (HANDBRAKE_LAT_FRICTION - 1) * hb + 1;
        longF = (curve(HANDBRAKE_LONG_FRICTION, ratio) - 1) * hb + 1;
      }
      if (realThrottle === 0) {
        // Not driving: grip fades on steep surfaces, so you slide off walls.
        const k = curve(NON_STICKY_FRICTION, n.z);
        latF *= k; longF *= k;
      }
      // Directions in the contact plane.
      const axleDir = axle.addScaled(n, -axle.dot(n)).normalize();
      const fwdDir = tR.crossTo(axleDir, n).normalize();
      // Contact-point velocity relative to the surface (the ball can be moving).
      const v1 = wC.crossTo(this.ang, w.relPos).add(this.vel);
      let jac = this.impulseDenom(w.relPos, axleDir);
      if (w.onBall && ball) {
        const rb = wB.copy(w.point).sub(ball.pos);
        v1.sub(tD.crossTo(ball.ang, rb).add(ball.vel));
        const rbx = tD.crossTo(rb, axleDir);
        jac += 1 / PHYS.BALL_MASS + rbx.lenSq() * BALL_INV_I;
      }
      const sideImpulse = -0.2 * axleDir.dot(v1) / jac;
      let rolling = 0;
      if (engineForce === 0) {
        if (brakeForce) rolling = clamp(-fwdDir.dot(v1) * ROLLING_BRAKE_GAIN, -brakeForce, brakeForce);
      } else {
        rolling = engineForce / FRICTION_SCALE;
      }
      w.impulse.copy(fwdDir).scale(rolling * longF * FRICTION_SCALE * dt).addScaled(axleDir, sideImpulse * latF * FRICTION_SCALE * dt);
    }
  }

  // Spring/damper suspension impulses, then the tyre friction impulses.
  applyWheelImpulses(dt) {
    for (const w of this.wheels) {
      if (!w.contact) continue;
      let force = (w.def.rest - w.susLen) * PHYS.SUSP_STIFFNESS * w.clipInv;
      force -= (w.relVel < 0 ? PHYS.SUSP_DAMP_COMPRESS : PHYS.SUSP_DAMP_RELAX) * w.relVel;
      force *= w.def.scale;
      if (force < 0) force = 0;
      const j = force * dt + w.pushback;
      if (j > 0) this.applyImpulse(tA.copy(w.normal).scale(j), w.relPos);
    }
    for (const w of this.wheels) {
      if (!w.contact || w.impulse.lenSq() === 0) continue;
      // Friction acts at the centre-of-mass height so it doesn't pitch or roll the car.
      const r = tB.copy(w.relPos).addScaled(this.up, -w.relPos.dot(this.up));
      this.applyImpulse(w.impulse, r);
    }
  }

  step(input, dt, game) {
    if (this.demolished) {
      this.respawnTimer -= dt;
      return;
    }
    this.flips = game && game.fastFlips ? FLIPS.fast : FLIPS.classic;
    this.updateAxes();
    const jumpPressed = input.jump && !this.prevJump;
    this.prevJump = input.jump;
    const tickScale = dt * TICK_RATE;
    const ball = game ? game.ball : null;
    const hadFlipUsed = this.hasJumped || this.hasDoubleJumped || this.hasFlipped;

    this.castWheels(ball, dt);
    const contacts = this.wheelContacts;
    const grounded = contacts >= 3;
    if (grounded && !this.onGround && this.airTime > 0.05 && game) {
      const onBall = this.wheels.filter((w) => w.onBall).length >= 3;
      if (onBall && hadFlipUsed && !this.isJumping) game.emit({ type: 'flipreset', id: this.id });
      else game.emit({ type: 'land', id: this.id, speed: Math.abs(this.vel.dot(this.groundN)) });
    }
    this.onGround = grounded;
    const forwardSpeed = this.vel.dot(this.fwd);
    const hullContact = this.hullTime < dt * 0.5;   // hull touched the arena last tick

    // Air-roll binding: powerslide turns yaw input into roll.
    let yawIn = input.steer, rollIn = input.roll;
    if (input.handbrake) {
      if (rollIn === 0) rollIn = input.steer;
      yawIn = 0;
    }

    this.handbrakeVal = clamp(this.handbrakeVal + (input.handbrake ? PHYS.POWERSLIDE_RISE : -PHYS.POWERSLIDE_FALL) * dt, 0, 1);
    const unlimited = game && game.unlimitedBoost;
    const hasBoost = this.boost > 0 || unlimited;
    const realThrottle = input.boost && hasBoost ? 1 : input.throttle;

    this.updateWheels(input, realThrottle, forwardSpeed, ball, dt);

    // Sticky force: keeps wheels planted, stronger on steep surfaces while driving.
    if (this.wheels.some((w) => w.world)) {
      const fullStick = realThrottle !== 0 || Math.abs(forwardSpeed) > PHYS.STOPPING_SPEED;
      const scale = 0.5 + (fullStick ? 1 - Math.abs(this.groundN.z) : 0);
      this.vel.addScaled(this.groundN, -scale * PHYS.GRAVITY * dt);
    }

    if (contacts < 3) {
      this.airTorque(input, yawIn, rollIn, contacts === 0, dt);
      if (input.throttle !== 0) this.vel.addScaled(this.fwd, PHYS.AIR_THROTTLE * input.throttle * dt);
    } else {
      this.isFlipping = false;
    }

    this.updateJump(input, jumpPressed, grounded, dt, game);
    this.updateAutoFlip(jumpPressed, hullContact, dt);
    this.updateDoubleJumpOrFlip(input, yawIn, rollIn, jumpPressed, grounded, forwardSpeed, tickScale, dt, game);

    if (input.throttle !== 0 && ((contacts > 0 && contacts < 4) || hullContact)) this.autoRoll(contacts, dt);

    this.applyWheelImpulses(dt);
    this.updateBoost(input, hasBoost, unlimited, grounded, dt);
    this.vel.z -= PHYS.GRAVITY * dt;

    // Integrate.
    this.vel.clampLen(PHYS.CAR_MAX_SPEED);
    this.ang.clampLen(this.isFlipping ? this.flips.cap : PHYS.CAR_MAX_ANG);
    this.pos.addScaled(this.vel, dt);
    this.quat.integrate(this.ang, dt);
    this.updateAxes();
    this.hullTime += dt;
    this.collideArena();

    // Supersonic is kept above 2100 for up to a second after dropping below 2200.
    const speed = this.vel.len();
    if (this.supersonic && this.supersonicTime < PHYS.SUPERSONIC_MAINTAIN) this.supersonic = speed >= PHYS.SUPERSONIC_EXIT;
    else this.supersonic = speed >= PHYS.SUPERSONIC;
    this.supersonicTime = this.supersonic ? this.supersonicTime + dt : 0;
    if (this.bumpCooldown > 0) this.bumpCooldown = Math.max(0, this.bumpCooldown - dt);
    if (!grounded) this.airTime += dt; else this.airTime = 0;
  }

  // Flip torque, flip cancels and air control.
  airTorque(input, yawIn, rollIn, airControl, dt) {
    const F = this.flips;
    const w = this.quat.unrotate(tB.copy(this.ang));
    if (this.isFlipping && !(this.hasFlipped && this.flipTime < F.time)) {
      // Flip torque finished (fast flips bleed off most of their spin here).
      this.isFlipping = false;
      if (this.flipRoll) w.x *= F.bleed;
      if (this.flipPitch && !this.flipCancelled) w.y *= F.bleed;
    }
    const pitch = input.pitch;
    let doAir = false;

    if (this.isFlipping) {
      if (this.flipRoll !== 0 || this.flipPitch !== 0) {
        // Flip cancel: pitching against the flip direction removes its pitch torque.
        let pitchScale = 1;
        if (this.flipPitch !== 0 && pitch !== 0 && sign(this.flipPitch) === sign(pitch)) {
          pitchScale = 1 - Math.min(Math.abs(pitch), 1);
          doAir = true;
          this.flipCancelled = true;
        }
        w.x += this.flipRoll * F.roll * dt;
        w.y += this.flipPitch * pitchScale * F.pitch * dt;
        if (this.flipCancelled) w.y = clamp(w.y, -PHYS.CAR_MAX_ANG, PHYS.CAR_MAX_ANG);
      } else {
        doAir = true;   // stall: flip input with no direction keeps air control
      }
    } else {
      doAir = true;
    }

    if (doAir && airControl && !this.isAutoFlipping) {
      // Pitch is locked during a flip and briefly after it.
      let pitchScale = 1;
      if (this.isFlipping) pitchScale = 0;
      else if (this.hasFlipped && this.flipTime < F.time + PHYS.FLIP_PITCHLOCK_EXTRA) pitchScale = 0;
      const p = pitch * pitchScale;
      w.x += (AIR.roll * rollIn - AIR.dRoll * w.x) * dt;
      w.y += (-AIR.pitch * p - AIR.dPitch * (1 - Math.abs(p)) * w.y) * dt;
      w.z += (-AIR.yaw * yawIn - AIR.dYaw * (1 - Math.abs(yawIn)) * w.z) * dt;
    }
    this.ang.copy(this.quat.rotate(w));
  }

  updateJump(input, jumpPressed, grounded, dt, game) {
    if (grounded && !this.isJumping) {
      // Don't reset just yet if we're still leaving the ground after a minimum-length jump.
      if (!(this.hasJumped && this.jumpTime < PHYS.JUMP_MIN_TIME + PHYS.JUMP_RESET_PAD)) {
        this.hasJumped = false;
        this.jumpTime = 0;
      }
    }
    if (this.isJumping) {
      this.isJumping = this.jumpTime < PHYS.JUMP_MIN_TIME || (input.jump && this.jumpTime < PHYS.JUMP_MAX_TIME);
    } else if (grounded && jumpPressed) {
      this.isJumping = true;
      this.jumpTime = 0;
      this.vel.addScaled(this.up, PHYS.JUMP_IMPULSE);
      if (game) game.emit({ type: 'jump', id: this.id });
    }
    if (this.isJumping) {
      this.hasJumped = true;
      const scale = this.jumpTime < PHYS.JUMP_MIN_TIME ? 0.62 : 1;
      this.vel.addScaled(this.up, PHYS.JUMP_ACCEL * scale * dt);
    }
    if (this.isJumping || this.hasJumped) this.jumpTime += dt;
  }

  // Jumping while on the roof flips the car back onto its wheels.
  updateAutoFlip(jumpPressed, hullContact, dt) {
    if (jumpPressed && hullContact && this.hullNz > Math.SQRT1_2) {
      const roll = this.rollAngle();
      if (Math.abs(roll) > PHYS.AUTOFLIP_ROLL) {
        this.autoFlipTimer = PHYS.AUTOFLIP_TIME * (Math.abs(roll) / Math.PI);
        this.autoFlipDir = roll > 0 ? -1 : 1;
        this.isAutoFlipping = true;
        this.vel.addScaled(this.up, -PHYS.AUTOFLIP_IMPULSE);
      }
    }
    if (this.isAutoFlipping) {
      if (this.autoFlipTimer <= 0) {
        this.isAutoFlipping = false;
        this.autoFlipTimer = 0;
      } else {
        this.ang.addScaled(this.fwd, PHYS.AUTOFLIP_TORQUE * this.autoFlipDir * dt);
        this.autoFlipTimer -= dt;
      }
    }
  }

  updateDoubleJumpOrFlip(input, yawIn, rollIn, jumpPressed, grounded, forwardSpeed, tickScale, dt, game) {
    if (grounded) {
      this.hasDoubleJumped = false;
      this.hasFlipped = false;
      this.airTimeSinceJump = 0;
      this.flipTime = 0;
    } else {
      if (this.hasJumped && !this.isJumping) this.airTimeSinceJump += dt;
      else this.airTimeSinceJump = 0;

      if (jumpPressed && this.airTimeSinceJump < this.flips.window &&
          !this.hasDoubleJumped && !this.hasFlipped && !this.isAutoFlipping) {
        const isFlip = Math.abs(yawIn) + Math.abs(input.pitch) + Math.abs(rollIn) >= PHYS.DODGE_DEADZONE;
        if (isFlip) this.startFlip(input.pitch, yawIn + rollIn, forwardSpeed, tickScale, game);
        else {
          this.vel.addScaled(this.up, PHYS.JUMP_IMPULSE * this.flips.doubleJump);
          this.hasDoubleJumped = true;
          if (game) game.emit({ type: 'jump', id: this.id, double: true });
        }
      }
    }

    if (this.isFlipping) {
      this.flipTime += dt;
      // Flips stall your fall: vertical speed is damped while the flip torque runs.
      if (this.flipTime <= this.flips.time && this.flipTime >= PHYS.FLIP_Z_DAMP_START &&
          (this.vel.z < 0 || this.flipTime < PHYS.FLIP_Z_DAMP_END)) {
        this.vel.z *= Math.pow(1 - PHYS.FLIP_Z_DAMP, tickScale);
      }
    } else if (this.hasFlipped) {
      this.flipTime += dt;   // keeps counting for the post-flip pitch lock
    }
  }

  startFlip(pitch, side, forwardSpeed, tickScale, game) {
    this.flipTime = 0;
    this.hasFlipped = true;
    this.isFlipping = true;
    // Direction in the car's frame: x = forward, y = right.
    let dx = -pitch, dy = side;
    if (Math.abs(dy) < 0.1 && Math.abs(dx) < 0.1) { dx = 0; dy = 0; }
    else { const m = Math.hypot(dx, dy); dx /= m; dy /= m; }
    this.flipRoll = dy / tickScale;
    this.flipPitch = dx / tickScale;
    this.flipCancelled = false;
    if (Math.abs(dx) < 0.1) dx = 0;
    if (Math.abs(dy) < 0.1) dy = 0;
    if (dx !== 0 || dy !== 0) {
      // Flipping against your direction of travel is a strong "backwards" flip.
      const back = Math.abs(forwardSpeed) < 100 ? dx < 0 : (dx >= 0) !== (forwardSpeed >= 0);
      const ratio = Math.abs(forwardSpeed) / PHYS.CAR_MAX_SPEED;
      const imp = PHYS.FLIP_IMPULSE * this.flips.impulse;
      let vx = dx * imp, vy = dy * imp;
      vx *= ((back ? PHYS.FLIP_BACK_SPEED_SCALE : 1) - 1) * ratio + 1;
      vy *= (PHYS.FLIP_SIDE_SPEED_SCALE - 1) * ratio + 1;
      if (back) vx *= PHYS.FLIP_BACK_SCALE;
      const f2 = tA.set(this.fwd.x, this.fwd.y, 0);
      if (f2.lenSq() < 1e-6) f2.set(-this.up.x, -this.up.y, 0);
      f2.normalize();
      // Right of the flattened nose is (f.y, -f.x) in our z-up frame.
      this.vel.x += vx * f2.x + vy * f2.y;
      this.vel.y += vx * f2.y - vy * f2.x;
    }
    if (game) game.emit({ type: 'dodge', id: this.id });
  }

  // With throttle held and only some wheels down, the car rolls itself onto its wheels.
  autoRoll(contacts, dt) {
    const gUp = contacts > 0 ? this.groundN : this.hullN;
    this.vel.addScaled(gUp, -PHYS.AUTOROLL_FORCE * dt);
    const axis = tA.crossTo(this.up, gUp);
    const s = axis.len();
    if (s > 1e-4) {
      const amount = 1 - clamp(this.up.dot(gUp), 0, 1);
      this.ang.addScaled(axis.scale(1 / s), PHYS.AUTOROLL_TORQUE * amount * dt);
    }
  }

  updateBoost(input, hasBoost, unlimited, grounded, dt) {
    if (hasBoost) {
      if (this.boosting) this.boosting = input.boost || this.boostTime < PHYS.BOOST_MIN_TIME;
      else this.boosting = input.boost;
    } else {
      this.boosting = false;
    }
    this.boostTime = this.boosting ? this.boostTime + dt : 0;
    if (this.boosting) {
      if (!unlimited) this.boost = Math.max(0, this.boost - PHYS.BOOST_USE * dt);
      this.vel.addScaled(this.fwd, (grounded ? PHYS.BOOST_ACCEL_GROUND : PHYS.BOOST_ACCEL_AIR) * dt);
    }
  }

  // Hull vs arena: resolve penetrating sample points with impulses.
  collideArena() {
    let deepest = 0, dpIdx = -1;
    for (let i = 0; i < HULL.length; i++) {
      const p = this.localToWorld(HULL[i], tA);
      const d = arenaSDF(p.x, p.y, p.z);
      if (d < deepest) { deepest = d; dpIdx = i; }
    }
    if (dpIdx < 0) return;
    this.hullTime = 0;
    const p0 = this.localToWorld(HULL[dpIdx], tA);
    const n0 = arenaNormal(p0.x, p0.y, p0.z, tN);
    this.hullN.copy(n0);
    this.hullNz = n0.z;
    this.pos.addScaled(n0, -deepest);
    for (let i = 0; i < HULL.length; i++) {
      const p = this.localToWorld(HULL[i], tA);
      const d = arenaSDF(p.x, p.y, p.z);
      if (d > 1) continue;
      const n = arenaNormal(p.x, p.y, p.z, tN);
      this.applyContactImpulse(p, n, PHYS.CAR_WORLD_RESTITUTION, PHYS.CAR_WORLD_FRICTION);
    }
  }

  // Impulse against a static surface at world point p with normal n.
  applyContactImpulse(p, n, restitution, friction) {
    const r = tR.copy(p).sub(this.pos);
    const vp = tB.crossTo(this.ang, r).add(this.vel);
    const vn = vp.dot(n);
    if (vn >= 0) return;
    const e = -vn < PHYS.RESTITUTION_THRESHOLD ? 0 : restitution;
    const rn = tC.crossTo(r, n);
    const k = 1 / PHYS.CAR_MASS + n.dot(tD.crossTo(this.applyInvInertia(rn), r));
    const jn = -(1 + e) * vn / k;
    this.vel.addScaled(n, jn / PHYS.CAR_MASS);
    this.ang.add(this.applyInvInertia(tC.crossTo(r, n).scale(jn)));
    // Coulomb friction.
    const vt = tB.addScaled(n, -vn);
    const vtl = vt.len();
    if (vtl > 1e-3) {
      const t = vt.scale(-1 / vtl);
      const rt = tC.crossTo(r, t);
      const kt = 1 / PHYS.CAR_MASS + t.dot(tD.crossTo(this.applyInvInertia(rt), r));
      const jt = Math.min(vtl / kt, friction * jn);
      this.vel.addScaled(t, jt / PHYS.CAR_MASS);
      this.ang.add(this.applyInvInertia(tC.crossTo(r, t).scale(jt)));
    }
  }

  serialize() {
    const a = [...this.pos.toArray(), ...this.vel.toArray(), ...this.quat.toArray(), ...this.ang.toArray()];
    for (const k of CAR_STATE_KEYS) {
      const v = this[k];
      a.push(typeof v === 'boolean' ? (v ? 1 : 0) : v);
    }
    return a;
  }

  deserialize(a) {
    this.pos.fromArray(a, 0);
    this.vel.fromArray(a, 3);
    this.quat.fromArray(a, 6);
    this.ang.fromArray(a, 10);
    let i = 13;
    for (const k of CAR_STATE_KEYS) {
      const cur = this[k];
      this[k] = typeof cur === 'boolean' ? !!a[i] : a[i];
      i++;
    }
    this.updateAxes();
  }
}

// ─────────────────────────────── Collisions ───────────────────────────────

export function collideCarBall(car, ball, tick) {
  const R = PHYS.BALL_R;
  const local = car.quat.unrotate(tA.copy(ball.pos).sub(car.pos)).sub(HO);
  const cx = clamp(local.x, -H.x, H.x), cy = clamp(local.y, -H.y, H.y), cz = clamp(local.z, -H.z, H.z);
  const dx = local.x - cx, dy = local.y - cy, dz = local.z - cz;
  let dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
  if (dist >= R) return null;
  const n = tN;
  if (dist < 1e-6) {
    // Ball centre inside the box: push out along the shallowest axis.
    const px = H.x - Math.abs(local.x), py = H.y - Math.abs(local.y), pz = H.z - Math.abs(local.z);
    if (px < py && px < pz) n.set(sign(local.x) || 1, 0, 0);
    else if (py < pz) n.set(0, sign(local.y) || 1, 0);
    else n.set(0, 0, sign(local.z) || 1);
    dist = -Math.min(px, py, pz);
  } else {
    n.set(dx / dist, dy / dist, dz / dist);
  }
  car.quat.rotate(n);
  const contact = car.quat.rotate(tB.set(cx + HO.x, cy + HO.y, cz + HO.z)).add(car.pos);
  const depth = R - dist;
  const mb = PHYS.BALL_MASS, mc = PHYS.CAR_MASS;
  ball.pos.addScaled(n, depth * mc / (mb + mc));
  car.pos.addScaled(n, -depth * mb / (mb + mc));

  const relVel0 = tC.copy(ball.vel).sub(car.vel);
  const relSpeed = Math.min(relVel0.len(), 4600);

  const rc = new V3().copy(contact).sub(car.pos);
  const rb = new V3().copy(n).scale(-R);
  const vrel = new V3().crossTo(ball.ang, rb).add(ball.vel).sub(new V3().crossTo(car.ang, rc).add(car.vel));
  const vn = vrel.dot(n);
  if (vn < 0) {
    const kn = 1 / mb + 1 / mc + n.dot(new V3().crossTo(car.applyInvInertia(new V3().crossTo(rc, n)), rc));
    const jn = -vn / kn;
    ball.vel.addScaled(n, jn / mb);
    car.vel.addScaled(n, -jn / mc);
    car.ang.add(car.applyInvInertia(new V3().crossTo(rc, n).scale(-jn)));
    // Friction (μ = 2) at the contact drags the ball's surface along with the car: spin and grip.
    const vt = vrel.addScaled(n, -vn);
    const vtl = vt.len();
    if (vtl > 1e-3) {
      const t = vt.scale(1 / vtl);
      const kb = 1 / mb + t.dot(new V3().crossTo(new V3().crossTo(rb, t).scale(BALL_INV_I), rb));
      const kc = 1 / mc + t.dot(new V3().crossTo(car.applyInvInertia(new V3().crossTo(rc, t)), rc));
      const jt = Math.min(vtl / (kb + kc), PHYS.CAR_BALL_FRICTION * jn);
      ball.vel.addScaled(t, -jt / mb);
      ball.ang.addScaled(new V3().crossTo(rb, t), -jt * BALL_INV_I);
      car.vel.addScaled(t, jt / mc);
      car.ang.add(car.applyInvInertia(new V3().crossTo(rc, t).scale(jt)));
    }
  }

  // The extra hit impulse that makes touches punchy and controllable. While contact
  // continues it can re-apply at most every other tick.
  if (tick > car.lastExtraTick + 1 || car.lastExtraTick > tick) {
    car.lastExtraTick = tick;
    if (relSpeed > 0) {
      const dir = tA.copy(ball.pos).sub(car.pos);
      dir.z *= 0.35;
      dir.normalize();
      dir.addScaled(car.fwd, -dir.dot(car.fwd) * 0.35).normalize();
      // Touches made mid-flip hit harder with the fast flip profile.
      const boost = car.isFlipping ? car.flips.hitBoost : 1;
      ball.vel.addScaled(dir, relSpeed * curve(HIT_SCALE, relSpeed) * boost);
    }
  }
  ball.vel.clampLen(PHYS.BALL_MAX_SPEED);
  ball.ang.clampLen(PHYS.BALL_MAX_ANG);

  const fresh = tick - car.lastBallTick > 1;
  car.lastBallTick = tick;
  return fresh ? { strength: relSpeed, x: contact.x, y: contact.y, z: contact.z } : null;
}

function boxExtent(car, axis) {
  return H.x * Math.abs(car.fwd.dot(axis)) + H.y * Math.abs(car.left.dot(axis)) + H.z * Math.abs(car.up.dot(axis));
}

function hitboxCenter(car, out) {
  return car.quat.rotate(out.copy(HO)).add(car.pos);
}

// Car vs car (OBB separating axis test). Returns { n, depth } with n pointing a -> b.
function obbTest(a, b) {
  const T = hitboxCenter(b, tA).sub(hitboxCenter(a, tB));
  if (T.lenSq() > 200 * 200) return null;
  const axes = [a.fwd, a.left, a.up, b.fwd, b.left, b.up];
  for (const u of [a.fwd, a.left, a.up]) for (const v of [b.fwd, b.left, b.up]) {
    const c = u.cross(v);
    if (c.lenSq() > 1e-6) axes.push(c.normalize());
  }
  let best = Infinity, bestAxis = null;
  for (const L of axes) {
    const dist = T.dot(L);
    const overlap = boxExtent(a, L) + boxExtent(b, L) - Math.abs(dist);
    if (overlap <= 0) return null;
    if (overlap < best) {
      best = overlap;
      bestAxis = new V3().copy(L);
      if (dist < 0) bestAxis.scale(-1);
    }
  }
  return { n: bestAxis, depth: best };
}

// Car vs car: contact impulse, then bump / demolition rules. Events are pushed to `out`.
export function collideCars(a, b, tick, out) {
  if (a.demolished || b.demolished) return;
  const hit = obbTest(a, b);
  if (!hit) return;
  const { n, depth } = hit;
  a.pos.addScaled(n, -depth / 2);
  b.pos.addScaled(n, depth / 2);
  const contact = hitboxCenter(a, new V3()).addScaled(n, boxExtent(a, n) - depth / 2);

  // Bumps and demos use the velocities from before the contact impulse.
  const va0 = a.vel.clone(), vb0 = b.vel.clone();

  const ra = new V3().copy(contact).sub(a.pos), rb = new V3().copy(contact).sub(b.pos);
  const vrel = new V3().crossTo(b.ang, rb).add(b.vel).sub(new V3().crossTo(a.ang, ra).add(a.vel));
  const vn = vrel.dot(n);
  if (vn < 0) {
    const m = PHYS.CAR_MASS;
    const ka = n.dot(new V3().crossTo(a.applyInvInertia(new V3().crossTo(ra, n)), ra));
    const kb = n.dot(new V3().crossTo(b.applyInvInertia(new V3().crossTo(rb, n)), rb));
    const e = -vn < PHYS.RESTITUTION_THRESHOLD ? 0 : PHYS.CAR_CAR_RESTITUTION;
    const j = -(1 + e) * vn / (2 / m + ka + kb);
    a.vel.addScaled(n, -j / m);
    b.vel.addScaled(n, j / m);
    a.ang.add(a.applyInvInertia(new V3().crossTo(ra, n).scale(-j)));
    b.ang.add(b.applyInvInertia(new V3().crossTo(rb, n).scale(j)));
    const vt = vrel.addScaled(n, -vn);
    const vtl = vt.len();
    if (vtl > 1e-3) {
      const jt = Math.min(vtl / (2 / m), PHYS.CAR_CAR_FRICTION * j);
      vt.scale(1 / vtl);
      a.vel.addScaled(vt, jt / m);
      b.vel.addScaled(vt, -jt / m);
    }
  }

  // Each car checks whether it drove into the other with its front bumper.
  for (const [att, vic, attVel, vicVel] of [[a, b, va0, vb0], [b, a, vb0, va0]]) {
    if (att.bumpCooldown > 0 && att.bumpOther === vic.id) continue;
    const delta = tC.copy(vic.pos).sub(att.pos);
    if (attVel.dot(delta) <= 0) continue;
    const velDir = attVel.clone().normalize();
    const towards = attVel.dot(delta.normalize());
    const away = vicVel.dot(velDir);
    if (towards <= away) continue;
    const localX = tD.copy(contact).sub(att.pos).dot(att.fwd);
    if (localX <= PHYS.BUMP_BUMPER_X) continue;
    att.bumpOther = vic.id;
    att.bumpCooldown = PHYS.BUMP_COOLDOWN;
    if (att.supersonic && att.team !== vic.team) {
      vic.demolished = true;
      vic.respawnTimer = PHYS.DEMO_RESPAWN;
      vic.vel.set(0, 0, 0);
      out.push({ type: 'demo', attacker: att.id, victim: vic.id, x: vic.pos.x, y: vic.pos.y, z: vic.pos.z });
    } else {
      const base = curve(vic.onGround ? BUMP_GROUND : BUMP_AIR, towards);
      const up = vic.onGround ? vic.up : new V3(0, 0, 1);
      vic.vel.addScaled(velDir, base).addScaled(up, curve(BUMP_UP, towards));
      out.push({ type: 'bump', attacker: att.id, victim: vic.id, strength: towards, x: contact.x, y: contact.y, z: contact.z });
    }
  }
}
