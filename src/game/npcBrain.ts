import { NOISES } from "./noiseState";
import type { NPCState } from "./npcState";
import { TRAILS, steepBlock } from "./terrain";
import { resolveCollision } from "./worldData";

// How NPCs live their day. Every NPC has a ROLE that depends on its kingdom, and a small state
// machine on top of it:
//
//   Kings     guards stand at a post and watch; patrollers walk a route along the nearest trail.
//   Warriors  patrol, train (short jogs back and forth) or stand in a group and talk.
//   Outcasts  keep to the edges of their land in small groups, and run from danger instead of fighting.
//   Monsters  roam a wide area, stopping to sniff the air.
//
// On top of that they react to what they hear (see noiseState.ts): most go and investigate a shot or
// a death and look around; the Outcasts run away from it. They steer round each other, turn smoothly,
// and give up and pick a new goal if they get stuck (a mountain side, another NPC).
// Combat itself is still handled in NPCs.tsx; this is what they do the rest of the time.

export type Role = "guard" | "patrol" | "gather" | "train" | "roam" | "hide";
type State = "idle" | "move" | "look" | "investigate" | "flee";
type P = { x: number; z: number };

export type NpcAi = {
  role: Role;
  state: State;
  /** Seconds left in the current pause. */
  wait: number;
  /** Where it is walking to. */
  tx: number;
  tz: number;
  route: P[];
  routeI: number;
  routeDir: number;
  post: P;
  spot: P;
  spotB: P;
  /** The way it wants to face while standing still (radians, same convention as atan2(x, z)). */
  face: number;
  fleeT: number;
  fx: number;
  fz: number;
  stuck: number;
  sidestep: number;
  sideDir: number;
  noiseSeen: number;
  /** Time collected while far away, so distant NPCs think only a few times a second. */
  acc: number;
  lookT: number;
};

const rnd = (a: number, b: number) => a + Math.random() * (b - a);

function roleFor(n: NPCState): Role {
  const k = n.id % 3;
  if (n.kind === "defender") return n.id % 2 === 0 ? "guard" : "patrol";
  switch (n.gang) {
    case 0: return k === 0 ? "guard" : "patrol";
    case 1: return k === 0 ? "patrol" : k === 1 ? "train" : "gather";
    case 2: return k === 1 ? "gather" : "hide";
    default: return "roam";
  }
}

function ringRoute(n: NPCState): P[] {
  const pts: P[] = [];
  const r = n.wanderRadius * 0.7;
  const off = rnd(0, Math.PI * 2);
  for (let i = 0; i < 6; i++) {
    const a = off + (i / 6) * Math.PI * 2;
    pts.push({ x: n.home.x + Math.cos(a) * r * rnd(0.8, 1.1), z: n.home.z + Math.sin(a) * r * rnd(0.8, 1.1) });
  }
  return pts;
}

/** A stretch of the nearest trail, walked out and back. */
function trailRoute(n: NPCState): P[] {
  let bestT = -1;
  let bestI = 0;
  let bestD = 90 * 90;
  for (let ti = 0; ti < TRAILS.length; ti++) {
    const t = TRAILS[ti];
    for (let i = 0; i < t.length; i += 3) {
      const dx = t[i].x - n.home.x;
      const dz = t[i].z - n.home.z;
      const d2 = dx * dx + dz * dz;
      if (d2 < bestD) { bestD = d2; bestT = ti; bestI = i; }
    }
  }
  if (bestT < 0) return ringRoute(n);
  const t = TRAILS[bestT];
  const a = Math.max(0, bestI - 9);
  const b = Math.min(t.length - 1, bestI + 9);
  const pts: P[] = [];
  for (let i = a; i <= b; i += 3) pts.push({ x: t[i].x, z: t[i].z });
  return pts.length >= 2 ? pts : ringRoute(n);
}

export function createAi(n: NPCState): NpcAi {
  const role = roleFor(n);
  const ang = (n.id * 2.399) % (Math.PI * 2); // spreads NPCs round the circle
  const home = n.home;
  const ai: NpcAi = {
    role,
    state: "idle",
    wait: Math.random() * 3,
    tx: n.pos.x,
    tz: n.pos.z,
    route: [],
    routeI: 0,
    routeDir: 1,
    post: { x: home.x + Math.cos(ang) * rnd(8, 14), z: home.z + Math.sin(ang) * rnd(8, 14) },
    spot: { x: home.x, z: home.z },
    spotB: { x: home.x, z: home.z },
    face: ang,
    fleeT: 0,
    fx: 0,
    fz: 0,
    stuck: 0,
    sidestep: 0,
    sideDir: 1,
    noiseSeen: 0,
    acc: 0,
    lookT: 0,
  };
  switch (role) {
    case "patrol":
      ai.route = trailRoute(n);
      ai.routeI = Math.floor(Math.random() * ai.route.length);
      break;
    case "gather": {
      // Each kingdom has a meeting spot near its headquarters, and everyone takes a place round it.
      const g = n.gang * 1.57;
      const cx = home.x + Math.cos(g) * 18;
      const cz = home.z + Math.sin(g) * 18;
      ai.spot = { x: cx + Math.cos(ang) * 3, z: cz + Math.sin(ang) * 3 };
      ai.spotB = { x: cx, z: cz };
      break;
    }
    case "train": {
      const a = ang + 1;
      const ax = home.x + Math.cos(a) * 14;
      const az = home.z + Math.sin(a) * 14;
      ai.spot = { x: ax, z: az };
      ai.spotB = { x: ax + Math.cos(a + 1.6) * 12, z: az + Math.sin(a + 1.6) * 12 };
      break;
    }
    case "hide": {
      const d = rnd(34, 44);
      ai.spot = { x: home.x + Math.cos(ang) * d, z: home.z + Math.sin(ang) * d };
      break;
    }
    default:
      break;
  }
  return ai;
}

// ---- Who is near whom (a coarse grid, rebuilt once a frame) -----------------------------------
const CELL = 8;
const grid = new Map<number, NPCState[]>();
let gridStamp = -1;
const cellKey = (ix: number, iz: number) => ix * 100003 + iz;
const scratch: NPCState[] = [];

export function ensureGrid(stamp: number, all: NPCState[]) {
  if (stamp === gridStamp) return;
  gridStamp = stamp;
  grid.clear();
  for (const n of all) {
    if (n.dead || n.boarded) continue;
    const k = cellKey(Math.floor(n.pos.x / CELL), Math.floor(n.pos.z / CELL));
    const list = grid.get(k);
    if (list) list.push(n);
    else grid.set(k, [n]);
  }
}

function neighbors(x: number, z: number): NPCState[] {
  scratch.length = 0;
  const cx = Math.floor(x / CELL);
  const cz = Math.floor(z / CELL);
  for (let dx = -1; dx <= 1; dx++) {
    for (let dz = -1; dz <= 1; dz++) {
      const list = grid.get(cellKey(cx + dx, cz + dz));
      if (list) for (const o of list) scratch.push(o);
    }
  }
  return scratch;
}

// ---- Moving ------------------------------------------------------------------------------------

/** Turns the NPC smoothly toward a heading. */
function turnToward(n: NPCState, hx: number, hz: number, dt: number) {
  const l = Math.hypot(hx, hz);
  if (l < 1e-5) return;
  const k = Math.min(1, dt * 5);
  n.dir.x += (hx / l - n.dir.x) * k;
  n.dir.z += (hz / l - n.dir.z) * k;
  const m = Math.hypot(n.dir.x, n.dir.z) || 1;
  n.dir.x /= m;
  n.dir.z /= m;
}

/** One step toward (gx, gz). Returns true when it has arrived (or has given up because it is stuck). */
function advance(n: NPCState, ai: NpcAi, gx: number, gz: number, speed: number, dt: number): boolean {
  let dx = gx - n.pos.x;
  let dz = gz - n.pos.z;
  const d = Math.hypot(dx, dz);
  if (d < 0.8) return true;
  dx /= d;
  dz /= d;

  // Keep clear of everyone else.
  let sx = 0;
  let sz = 0;
  for (const o of neighbors(n.pos.x, n.pos.z)) {
    if (o === n) continue;
    const ox = n.pos.x - o.pos.x;
    const oz = n.pos.z - o.pos.z;
    const od = Math.hypot(ox, oz) || 0.01;
    if (od < 2.6) {
      const w = (2.6 - od) / 2.6;
      sx += (ox / od) * w;
      sz += (oz / od) * w;
    }
  }
  dx += sx * 1.2;
  dz += sz * 1.2;

  // Blocked a moment ago: veer off to one side for a bit.
  if (ai.sidestep > 0) {
    ai.sidestep -= dt;
    const c = Math.cos(ai.sideDir);
    const s = Math.sin(ai.sideDir);
    const rx = dx * c - dz * s;
    const rz = dx * s + dz * c;
    dx = rx;
    dz = rz;
  }
  turnToward(n, dx, dz, dt * 1.4);

  const step = speed * dt;
  const nx = n.pos.x + n.dir.x * step;
  const nz = n.pos.z + n.dir.z * step;
  let r = resolveCollision(n.pos.x, n.pos.z, nx, nz, 0.5);
  r = steepBlock(n.pos.x, n.pos.z, r.x, r.z);
  const moved = Math.hypot(r.x - n.pos.x, r.z - n.pos.z);
  n.pos.x = r.x;
  n.pos.z = r.z;

  if (moved < step * 0.3) {
    ai.stuck += dt;
    if (ai.stuck > 0.7 && ai.sidestep <= 0) {
      ai.sidestep = 0.8;
      ai.sideDir = Math.random() < 0.5 ? 1 : -1;
    }
    if (ai.stuck > 3.5) {
      ai.stuck = 0;
      return true; // give up on this goal
    }
  } else {
    ai.stuck = Math.max(0, ai.stuck - dt * 2);
  }
  return false;
}

// ---- What it hears ---------------------------------------------------------------------------
function react(n: NPCState, ai: NpcAi) {
  if (n.mode === "combat" || ai.state === "flee" || NOISES.length === 0) return;
  const now = performance.now() / 1000;
  const newest = NOISES[NOISES.length - 1].id;
  for (let i = NOISES.length - 1; i >= 0; i--) {
    const z = NOISES[i];
    if (z.id <= ai.noiseSeen) break;
    if (now - z.t > 6) continue;
    const d = Math.hypot(z.x - n.pos.x, z.z - n.pos.z);
    if (d > (z.kind === "death" ? 70 : 48) || d < 3) continue;
    if (ai.role === "hide") {
      ai.state = "flee";
      ai.fleeT = 5;
      ai.fx = z.x;
      ai.fz = z.z;
    } else if (Math.random() < 0.8) {
      // Go and see, but stop short of it.
      const ux = (z.x - n.pos.x) / d;
      const uz = (z.z - n.pos.z) / d;
      ai.state = "investigate";
      ai.tx = z.x - ux * 7;
      ai.tz = z.z - uz * 7;
    }
    break;
  }
  ai.noiseSeen = newest;
}

// ---- Daily life ---------------------------------------------------------------------------
const SPEED_MULT: Record<Role, number> = { guard: 0.9, patrol: 1, gather: 0.8, train: 1.8, roam: 1.15, hide: 0.8 };

export type Hostile = { x: number; z: number; dist: number } | null;

function startMove(ai: NpcAi, x: number, z: number) {
  ai.tx = x;
  ai.tz = z;
  ai.state = "move";
}

function pause(ai: NpcAi, secs: number, look = false) {
  ai.state = look ? "look" : "idle";
  ai.wait = secs;
  ai.lookT = 0;
}

/** Chooses what to do next, according to the role. */
function decide(n: NPCState, ai: NpcAi) {
  switch (ai.role) {
    case "guard": {
      if (Math.hypot(ai.post.x - n.pos.x, ai.post.z - n.pos.z) > 3) startMove(ai, ai.post.x, ai.post.z);
      else pause(ai, rnd(3, 7), true);
      break;
    }
    case "patrol": {
      if (ai.route.length < 2) { pause(ai, 2, true); break; }
      const next = ai.routeI + ai.routeDir;
      if (next < 0 || next >= ai.route.length) ai.routeDir *= -1;
      ai.routeI = Math.max(0, Math.min(ai.route.length - 1, ai.routeI + ai.routeDir));
      const p = ai.route[ai.routeI];
      startMove(ai, p.x, p.z);
      if (Math.random() < 0.25) ai.wait = 0; // sometimes stop and look around at a waypoint (see below)
      break;
    }
    case "gather": {
      const atSpot = Math.hypot(ai.spot.x - n.pos.x, ai.spot.z - n.pos.z) < 2.5;
      if (!atSpot) startMove(ai, ai.spot.x, ai.spot.z);
      else if (Math.random() < 0.3) startMove(ai, ai.spot.x + rnd(-6, 6), ai.spot.z + rnd(-6, 6)); // a short stroll
      else {
        // Stand and talk: face the middle of the group.
        ai.face = Math.atan2(ai.spotB.x - n.pos.x, ai.spotB.z - n.pos.z);
        pause(ai, rnd(6, 14));
      }
      break;
    }
    case "train": {
      const toA = Math.hypot(ai.spot.x - n.pos.x, ai.spot.z - n.pos.z);
      const toB = Math.hypot(ai.spotB.x - n.pos.x, ai.spotB.z - n.pos.z);
      const goal = toA > toB ? ai.spot : ai.spotB;
      if (Math.min(toA, toB) < 2 && Math.random() < 0.3) pause(ai, 1.5);
      else startMove(ai, goal.x, goal.z);
      break;
    }
    case "roam": {
      if (Math.random() < 0.35) pause(ai, rnd(2, 5), true); // sniff the air
      else {
        const a = rnd(0, Math.PI * 2);
        const r = rnd(10, n.wanderRadius * 1.5);
        startMove(ai, n.home.x + Math.cos(a) * r, n.home.z + Math.sin(a) * r);
      }
      break;
    }
    case "hide": {
      if (Math.hypot(ai.spot.x - n.pos.x, ai.spot.z - n.pos.z) > 4) startMove(ai, ai.spot.x, ai.spot.z);
      else pause(ai, rnd(5, 12), true);
      break;
    }
  }
}

/**
 * Everything an NPC does when it is not fighting or following the player: stand a post, walk a route,
 * train, gather, roam, hide, investigate a noise or run from one. `hostile` is the nearest enemy, if any.
 */
export function stepBrain(n: NPCState, dt: number, hostile: Hostile) {
  const ai = n.ai as NpcAi;
  ai.wait -= dt;
  react(n, ai);

  // The Outcasts run from danger instead of fighting it.
  if (ai.role === "hide" && hostile && hostile.dist < 22 && ai.state !== "flee") {
    ai.state = "flee";
    ai.fleeT = 3;
    ai.fx = hostile.x;
    ai.fz = hostile.z;
  }

  const base = n.speed * SPEED_MULT[ai.role];

  switch (ai.state) {
    case "flee": {
      const ax = n.pos.x - ai.fx;
      const az = n.pos.z - ai.fz;
      const l = Math.hypot(ax, az) || 1;
      advance(n, ai, n.pos.x + (ax / l) * 20, n.pos.z + (az / l) * 20, n.speed * 1.9, dt);
      ai.fleeT -= dt;
      if (ai.fleeT <= 0) pause(ai, rnd(2, 4), true);
      break;
    }
    case "investigate": {
      if (advance(n, ai, ai.tx, ai.tz, n.speed * 1.3, dt)) pause(ai, 3, true);
      break;
    }
    case "move": {
      if (advance(n, ai, ai.tx, ai.tz, base, dt)) {
        ai.state = "idle";
        // Patrols pause now and then at a waypoint to look around.
        ai.wait = ai.role === "patrol" && Math.random() < 0.3 ? rnd(2, 4) : 0;
        if (ai.wait > 0) ai.state = "look";
      }
      break;
    }
    case "look": {
      // Look about: pick a new heading every couple of seconds and turn to it slowly.
      ai.lookT -= dt;
      if (ai.lookT <= 0) {
        ai.lookT = rnd(1.4, 3);
        ai.face = Math.atan2(n.dir.x, n.dir.z) + rnd(-1.4, 1.4);
      }
      turnToward(n, Math.sin(ai.face), Math.cos(ai.face), dt * 0.6);
      if (ai.wait <= 0) ai.state = "idle";
      break;
    }
    default: {
      // idle
      if (hostile && hostile.dist < 34 && ai.role !== "hide") {
        // Watch a stranger without attacking until they come close.
        turnToward(n, hostile.x - n.pos.x, hostile.z - n.pos.z, dt);
        break;
      }
      if (ai.wait > 0) {
        turnToward(n, Math.sin(ai.face), Math.cos(ai.face), dt * 0.5);
        break;
      }
      decide(n, ai);
    }
  }
}
