// Arena definition: dimensions, signed distance field, boost pads, spawns.
// Units are "uu" (roughly 1cm). The field runs along Y; team 0 defends -Y.
import { V3 } from './math.js';

export const ARENA = {
  HX: 4096,        // half width
  HY: 5120,        // half length (goal line)
  H: 2044,         // ceiling height
  CORNER_R: 1150,  // plan-view corner radius
  EDGE_R: 320,     // floor/wall/ceiling transition radius
  GOAL_HW: 893,    // goal half width
  GOAL_H: 642.775, // goal height
  GOAL_D: 880,     // goal depth behind the line
  GOAL_ROUND: 220, // radius of the curved back of the goal (quarter-pipes into floor, roof, sides)
};

const { HX, HY, H, CORNER_R, EDGE_R, GOAL_HW, GOAL_H, GOAL_D, GOAL_ROUND } = ARENA;
const CORE_HX = HX - EDGE_R, CORE_HY = HY - EDGE_R, CORE_RC = CORNER_R - EDGE_R;
const ZC = H / 2, CORE_HZ = H / 2 - EDGE_R;
// The goal volume starts well inside the field so its front rounding is hidden there.
const GOAL_START = HY - 800;
const GOAL_BACK = HY + GOAL_D;

function sdRoundRect(px, py, bx, by, r) {
  const qx = Math.abs(px) - bx + r, qy = Math.abs(py) - by + r;
  return Math.min(Math.max(qx, qy), 0) + Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) - r;
}

// Free space inside a goal (yy = |y|): straight sides, floor and roof from the mouth,
// with the back wall curving into all four as mitred quarter-pipes.
function goalFree(x, yy, z) {
  const r = GOAL_ROUND;
  const s = Math.min(GOAL_HW - Math.abs(x), z, GOAL_H - z);   // distance to the nearest side
  const t = yy - (GOAL_BACK - r);                              // depth into the curved back
  const qx = r - s;
  const f = qx > 0 && t > 0 ? r - Math.hypot(qx, t) : Math.min(s, r - t);
  return Math.min(f, yy - GOAL_START);
}

// Distance from p to the nearest arena surface; positive inside the playable space.
export function arenaSDF(x, y, z) {
  const d2 = sdRoundRect(x, y, CORE_HX, CORE_HY, CORE_RC);
  const dz = Math.abs(z - ZC) - CORE_HZ;
  const core = Math.hypot(Math.max(d2, 0), Math.max(dz, 0)) + Math.min(Math.max(d2, dz), 0);
  let free = EDGE_R - core;
  // Goals: carve the goal volume out behind each goal line.
  if (Math.abs(y) > GOAL_START - 300) {
    const g = goalFree(x, Math.abs(y), z);
    if (g > free) free = g;
  }
  return free;
}

const EPS = 1.0;
// Surface normal (gradient of the SDF), pointing into free space.
export function arenaNormal(x, y, z, out = new V3()) {
  out.x = arenaSDF(x + EPS, y, z) - arenaSDF(x - EPS, y, z);
  out.y = arenaSDF(x, y + EPS, z) - arenaSDF(x, y - EPS, z);
  out.z = arenaSDF(x, y, z + EPS) - arenaSDF(x, y, z - EPS);
  return out.normalize();
}

// Boost pads (original layout). big: 100 boost / 10s, small: 12 boost / 4s.
export const PADS = (() => {
  const pads = [];
  const add = (x, y, big) => pads.push({ x, y, big });
  for (const sx of [-1, 1]) for (const sy of [-1, 1]) {
    add(sx * 3450, sy * 2400, true);
    add(sx * 2000, sy * 4550, true);
  }
  for (const s of [-1, 1]) { add(s * 1800, 0, false); add(0, s * 1300, false); add(0, s * 3300, false); }
  for (const sx of [-1, 1]) for (const sy of [-1, 1]) {
    add(sx * 1100, sy * 2400, false);
    add(sx * 2600, sy * 1100, false);
    add(sx * 2700, sy * 3500, false);
    add(sx * 900, sy * 4400, false);
  }
  return pads;
})();

// Kickoff spots for team 0 (team 1 is the point mirror).
const KICK = [[-2000, -2600], [2000, -2600], [-300, -3900], [300, -3900], [0, -4650]];
const VARIANTS = {
  1: [[0], [1], [2], [3], [4]],
  2: [[0, 1], [2, 3], [0, 3], [1, 2], [0, 4]],
  3: [[0, 1, 4], [2, 3, 4], [0, 3, 4], [1, 2, 4]],
  4: [[0, 1, 2, 4], [0, 1, 3, 4]],
};

export function kickoffSpots(teamSize, variant, team) {
  const list = VARIANTS[Math.min(teamSize, 4)] || VARIANTS[1];
  const v = list[variant % list.length];
  return v.map((i) => {
    let [x, y] = KICK[i];
    if (team === 1) { x = -x; y = -y; }
    return { x, y, yaw: Math.atan2(-y, -x) };
  });
}

export function kickoffVariantCount(teamSize) {
  return (VARIANTS[Math.min(teamSize, 4)] || VARIANTS[1]).length;
}

const RESPAWN = [[-2300, -4600], [2300, -4600], [-2700, -4350], [2700, -4350], [0, -4800]];
export function respawnSpot(team, index) {
  let [x, y] = RESPAWN[index % RESPAWN.length];
  if (team === 1) { x = -x; y = -y; }
  return { x, y, yaw: team === 0 ? Math.PI / 2 : -Math.PI / 2 };
}
