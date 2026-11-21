import { useFrame, useThree } from "@react-three/fiber";
import { useEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";
import { Character, type CharacterRefs } from "./Character";
import { characterVariant, hasMonsterEyes } from "./characterAppearance";
import { lodLevel, PROXY_GEO, PROXY_Y } from "./characterLod";
import { solidMaterial } from "./city/textures";
import { GANGS, PLAYER_GANG, type GangId } from "./gangs";
import { NPCS, npcRoster, spawnNPC, respawnPosition, type NPCState } from "./npcState";
import { createAi, ensureGrid, stepBrain } from "./npcBrain";
import { resolveCollision, districtAt } from "./worldData";
import { groundHeight } from "./terrain";
import { playerState, damagePlayer } from "./playerState";
import { territoryState } from "./territoryState";
import { spawnTracer } from "./tracerState";
import { isFollowing, FOLLOW_RADIUS, FOLLOW_MAX_SPEED } from "./squadState";
import { pilotState, damageHeli, damageCar } from "./vehicleState";
import { nearestHostile } from "./targets";
import { carPilot } from "./carState";
import { CHARACTER_PALETTE } from "./characterAppearance";
import { RiggedNpc, RIG_ENABLED, type RigHandle } from "./npcRig";

const DETECT_RANGE = 22;
const NPC_FIRE_RATE = 0.9;
const NPC_DAMAGE = 5;
const NPC_MOVE_COMBAT = 3.2;
const NPC_FIRE_RANGE = 40;
const NPC_HIT_RANGE = 36;
const ROSTER_POLL_MS = 300;
const FOLLOWER_ENGAGE_RANGE = 22;
const FOLLOWER_HOLD_DIST = 10;
const HOSTILE_SCAN_RANGE = DETECT_RANGE * 2;
// NPCs further than this from the camera only think a couple of times a second.
const AI_FAR = 150;
const AI_FAR_INTERVAL = 0.4;

export function NPCs({ count = 12 }: { count?: number }) {
  useEffect(() => {
    for (let i = NPCS.length - 1; i >= 0; i--) {
      if (NPCS[i].kind === "gang") NPCS.splice(i, 1);
    }
    for (let i = 0; i < count; i++) {
      NPCS.push(spawnNPC(i, (i % 4) as GangId));
    }
    npcRoster.version++;
  }, [count]);

  const [version, setVersion] = useState(npcRoster.version);
  useEffect(() => {
    const id = setInterval(() => {
      if (npcRoster.version !== version) setVersion(npcRoster.version);
    }, ROSTER_POLL_MS);
    return () => clearInterval(id);
  }, [version]);

  if (NPCS.length === 0) return null;
  return (
    <group>
      {NPCS.map((n) => <NPCUnit key={`${n.id}-${n.kind}`} npc={n} />)}
    </group>
  );
}

const _screenV = new THREE.Vector3();

function NPCUnit({ npc }: { npc: NPCState }) {
  const refs = useRef<CharacterRefs>(null!);
  const proxy = useRef<THREE.Mesh>(null!);
  const rig = useRef<RigHandle>(null);
  const gang = GANGS[npc.gang];
  const baseColor = useMemo(() => new THREE.Color(gang.color), [gang.color]);
  const hitColor = useMemo(() => new THREE.Color(CHARACTER_PALETTE.drip), []);
  const walkPhase = useRef(0);
  const marker = useRef<THREE.Mesh>(null!);
  const { camera, size } = useThree();

  useFrame((state, dt) => {
    let dtc = Math.min(dt, 0.05);
    const r = refs.current;
    if (!r || !r.root) return;

    if (npc.dead) {
      npc.respawn -= dtc;
      r.root.visible = false;
      rig.current?.sync(r.root, dtc, false);
      if (proxy.current) proxy.current.visible = false;
      npc.screenVisible = false;
      if (npc.respawn <= 0) {
        npc.pos.copy(respawnPosition(npc));
        npc.dir.set(Math.random() * 2 - 1, 0, Math.random() * 2 - 1).normalize();
        npc.hp = 100;
        npc.dead = false;
        npc.mode = "patrol";
      }
      return;
    }

    if (npc.boarded) {
      r.root.visible = false;
      rig.current?.sync(r.root, dtc, false);
      if (proxy.current) proxy.current.visible = false;
      npc.screenVisible = false;
      return;
    }

    // Daily-life brain (role, route, reactions). Created the first time this NPC is simulated.
    const ai = (npc.ai ??= createAi(npc));
    ensureGrid(state.clock.elapsedTime, NPCS);

    // Distance-based simulation: NPCs far from the camera think only a few times a second, using the
    // time collected in between, so a large population stays cheap.
    const camD = Math.hypot(npc.pos.x - camera.position.x, npc.pos.z - camera.position.z);
    if (camD > AI_FAR) {
      ai.acc += dtc;
      if (ai.acc < AI_FAR_INTERVAL) return;
      dtc = Math.min(ai.acc, 0.6);
      ai.acc = 0;
    } else {
      ai.acc = 0;
    }

    const pp = playerState.pos;
    // Hostile can be the local player OR any remote human on another client —
    // bots must not be able to tell the difference.
    const hostile = nearestHostile(npc.pos.x, npc.pos.z, npc.gang, HOSTILE_SCAN_RANGE);
    const hx = hostile ? hostile.target.x : pp.x;
    const hz = hostile ? hostile.target.z : pp.z;
    const distToHostile = hostile ? hostile.dist : Infinity;
    const hostileIsLocal = hostile ? hostile.target.isLocal : false;
    const hostileInVehicle = hostile
      ? hostile.target.inVehicle
      : pilotState.piloting || carPilot.driving;

    let wantsCombat = false;
    const following = isFollowing(npc.id) && npc.gang === PLAYER_GANG;
    let nearestThreat: NPCState | null = null;

    if (hostile) {
      const npcDistrict = districtAt(npc.pos.x, npc.pos.z);
      const hostileDistrict = districtAt(hx, hz);
      const ownsThis = territoryState.owners[npcDistrict] === npc.gang;
      if (ownsThis && hostileDistrict === npcDistrict) wantsCombat = true;
      if (npc.kind === "defender" && npc.district === hostileDistrict) wantsCombat = true;
      if (distToHostile < DETECT_RANGE) wantsCombat = true;
    }
    if (following && playerState.health > 0) {
      let bestD = Infinity;
      for (const o of NPCS) {
        if (o.dead || o.gang === PLAYER_GANG) continue;
        const d = Math.hypot(o.pos.x - pp.x, o.pos.z - pp.z);
        if (d < DETECT_RANGE && d < bestD) { bestD = d; nearestThreat = o; }
      }
      if (nearestThreat) wantsCombat = true;
    }

    // The Outcasts do not pick fights: unless they are hurt, or defending, they run instead.
    if (wantsCombat && ai.role === "hide" && npc.kind !== "defender" && npc.hp >= 100 && !following && !nearestThreat) {
      wantsCombat = false;
    }

    if (wantsCombat) npc.mode = "combat";
    else if (npc.mode === "combat" && distToHostile > DETECT_RANGE * 1.5 && !nearestThreat) npc.mode = "patrol";

    if (npc.mode === "combat" && hostile) {
      const dx = hx - npc.pos.x, dz = hz - npc.pos.z;
      const d = Math.hypot(dx, dz) || 1;
      const nx = npc.pos.x + (dx / d) * NPC_MOVE_COMBAT * dtc;
      const nz = npc.pos.z + (dz / d) * NPC_MOVE_COMBAT * dtc;
      const resolved = resolveCollision(npc.pos.x, npc.pos.z, nx, nz, 0.5);
      npc.pos.x = resolved.x; npc.pos.z = resolved.z;
      npc.dir.set(dx / d, 0, dz / d);

      npc.fireCd = Math.max(0, npc.fireCd - dtc);
      if (distToHostile < NPC_FIRE_RANGE && npc.fireCd === 0) {
        npc.fireCd = NPC_FIRE_RATE;
        const from = new THREE.Vector3(npc.pos.x, 1.4, npc.pos.z);
        const to = new THREE.Vector3(hx, 1.4, hz).sub(from).normalize();
        spawnTracer(from, to);
        // Damage authority is local-only: a remote player's own client runs
        // the same bot simulation and applies their damage there.
        if (distToHostile < NPC_HIT_RANGE && hostileIsLocal) {
          if (hostileInVehicle) {
            if (pilotState.piloting) damageHeli(pilotState.heliIndex, NPC_DAMAGE, true);
            else if (carPilot.driving) damageCar(carPilot.drivingIndex, NPC_DAMAGE);
          } else {
            damagePlayer(NPC_DAMAGE);
          }
        }
      }
    } else if (following && npc.mode === "combat" && nearestThreat) {
      // A following ally actively fights whoever is threatening the player,
      // instead of just standing near them.
      const target = nearestThreat;
      const dx = target.pos.x - npc.pos.x, dz = target.pos.z - npc.pos.z;
      const d = Math.hypot(dx, dz) || 1;
      if (d > FOLLOWER_HOLD_DIST) {
        const nx = npc.pos.x + (dx / d) * NPC_MOVE_COMBAT * dtc;
        const nz = npc.pos.z + (dz / d) * NPC_MOVE_COMBAT * dtc;
        const resolved = resolveCollision(npc.pos.x, npc.pos.z, nx, nz, 0.5);
        npc.pos.x = resolved.x; npc.pos.z = resolved.z;
      }
      npc.dir.set(dx / d, 0, dz / d);

      npc.fireCd = Math.max(0, npc.fireCd - dtc);
      if (d < FOLLOWER_ENGAGE_RANGE && npc.fireCd === 0) {
        npc.fireCd = NPC_FIRE_RATE;
        const from = new THREE.Vector3(npc.pos.x, 1.4, npc.pos.z);
        const to = new THREE.Vector3(target.pos.x, 1.4, target.pos.z).sub(from).normalize();
        spawnTracer(from, to);
        damageNPCFollowerTarget(target);
      }
    } else if (following) {
      const slot = npc.id % 6;
      const angle = (slot / 6) * Math.PI * 2;
      const targetX = pp.x + Math.cos(angle) * 3;
      const targetZ = pp.z + Math.sin(angle) * 3;
      const dx = targetX - npc.pos.x, dz = targetZ - npc.pos.z;
      const d = Math.hypot(dx, dz);
      if (d > FOLLOW_RADIUS) {
        const s = Math.min(FOLLOW_MAX_SPEED, d);
        const nx = npc.pos.x + (dx / d) * s * dtc;
        const nz = npc.pos.z + (dz / d) * s * dtc;
        const resolved = resolveCollision(npc.pos.x, npc.pos.z, nx, nz, 0.5);
        npc.pos.x = resolved.x; npc.pos.z = resolved.z;
        npc.dir.set(dx / d, 0, dz / d);
      }
    } else {
      // Not fighting and not following: live a day (post, route, training, gathering, roaming, hiding,
      // investigating noises). See npcBrain.ts.
      stepBrain(npc, dtc, hostile ? { x: hx, z: hz, dist: distToHostile } : null);
    }

    // Level of detail: the full body up close, one simple figure at mid range, nothing far away.
    // Everyone stands on the rolling ground of the Kings' village.
    const gy = groundHeight(npc.pos.x, npc.pos.z);
    const lvl = lodLevel(Math.hypot(npc.pos.x - camera.position.x, npc.pos.z - camera.position.z));
    r.root.visible = lvl === 0;
    if (proxy.current) {
      proxy.current.visible = lvl === 1;
      proxy.current.position.set(npc.pos.x, PROXY_Y + gy, npc.pos.z);
    }

    if (lvl === 0) {
      const yaw = Math.atan2(npc.dir.x, npc.dir.z);
      r.root.position.set(npc.pos.x, gy, npc.pos.z);
      r.root.rotation.y = yaw;

      walkPhase.current += dtc * 8 * npc.speed * 0.5;
      const swing = Math.sin(walkPhase.current) * 0.7;
      if (r.legL) r.legL.rotation.x = swing;
      if (r.legR) r.legR.rotation.x = -swing;
      if (r.armL) r.armL.rotation.x = -swing * 0.7;
      if (r.armR) r.armR.rotation.x = swing * 0.7;

      if (npc.hitFlash > 0) {
        npc.hitFlash -= dtc;
        if (r.torsoMat) r.torsoMat.color.copy(hitColor);
      } else if (r.torsoMat) {
        r.torsoMat.color.copy(baseColor);
      }
    } else if (npc.hitFlash > 0) {
      npc.hitFlash -= dtc;
    }

    // Real skinned body (on by default, ?rignpc=0 turns it off): follows the blocky one's root. The old
    // blocky body stays hidden from the first frame and only comes back if the real one cannot be used.
    const rg = rig.current;
    if (rg) {
      if (r.body) r.body.visible = rg.failed();
      rg.sync(r.root, dtc, npc.hitFlash > 0);
    }

    const isAlly = npc.gang === PLAYER_GANG;
    if (marker.current) {
      marker.current.visible = isAlly && lvl < 2;
      marker.current.position.set(npc.pos.x, 2.4 + gy, npc.pos.z);
      if (isAlly) marker.current.rotation.y += dtc * 3;
    }

    if (isAlly) {
      _screenV.set(npc.pos.x, 1.8 + gy, npc.pos.z).project(camera);
      const inFront = _screenV.z < 1 && _screenV.z > -1;
      npc.screenX = (_screenV.x * 0.5 + 0.5) * size.width;
      npc.screenY = (-_screenV.y * 0.5 + 0.5) * size.height;
      npc.screenVisible = inFront;
    } else {
      npc.screenVisible = false;
    }
  });

  return (
    <group>
      <Character variant={characterVariant(npc.id)} monster={hasMonsterEyes(npc.id, npc.gang)} ref={refs} color={gang.color} accent={gang.accent} />
      {RIG_ENABLED && <RiggedNpc ref={rig} npcId={npc.id} color={gang.color} />}
      <mesh ref={proxy} geometry={PROXY_GEO} material={solidMaterial(gang.color)} visible={false} scale={1.15} />
      <mesh ref={marker} position={[0, 2.4, 0]} visible={false}>
        <coneGeometry args={[0.18, 0.35, 4]} />
        <meshBasicMaterial color={isFollowing(npc.id) ? "#5cff8a" : GANGS[PLAYER_GANG].accent} />
      </mesh>
    </group>
  );
}

function damageNPCFollowerTarget(target: NPCState) {
  target.hp -= NPC_DAMAGE;
  target.hitFlash = 0.25;
  target.mode = "combat";
  if (target.hp <= 0) {
    target.dead = true;
    target.respawn = target.kind === "defender" ? 25 : 4;
  }
}
