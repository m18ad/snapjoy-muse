import { useFrame } from "@react-three/fiber";
import { useEffect, useMemo, useRef } from "react";
import * as THREE from "three";
import { createSunState, daylightPhase, daylightWeight, nightFactor, updateSun } from "./dayNightConfig";
import { hash01 } from "./city/palette";
import { forestAt, groundHeight } from "./terrain";

// Soft shafts of sunlight slanting down through the trees. They lie along the sun's rays, so they
// move with the sun, and they are strongest in thick forest when the sun is lowish. They fade out at
// midday (sun overhead), at night, and in open meadow. ?shafts=0 in the URL turns them off.

const SHAFTS_ON = typeof window === "undefined" ? true : new URLSearchParams(window.location.search).get("shafts") !== "0";
const COUNT = 14;
const CELL = 22; // shafts are placed on a coarse world grid, so they stay put as you walk
const LENGTH = 44;
const WIDTH = 3.6;

function gradientTexture() {
  const c = document.createElement("canvas");
  c.width = 64;
  c.height = 256;
  const g = c.getContext("2d");
  if (g) {
    // Across the shaft: bright in the middle, soft at the edges. Along it: fades at the top and bottom.
    const img = g.createImageData(64, 256);
    for (let y = 0; y < 256; y++) {
      const v = y / 255;
      const along = Math.min(1, v / 0.25) * Math.min(1, (1 - v) / 0.35);
      for (let x = 0; x < 64; x++) {
        const u = Math.abs(x / 63 - 0.5) * 2;
        const across = Math.pow(Math.max(0, 1 - u), 1.6);
        const a = Math.max(0, Math.min(1, across * along));
        const i = (y * 64 + x) * 4;
        img.data[i] = 255;
        img.data[i + 1] = 255;
        img.data[i + 2] = 255;
        img.data[i + 3] = Math.round(a * 255);
      }
    }
    g.putImageData(img, 0, 0);
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

type Slot = { x: number; z: number; y: number; seed: number; forest: number; on: boolean };

export function LightShafts() {
  const root = useRef<THREE.Group>(null);
  const slots = useRef<Slot[]>(
    Array.from({ length: COUNT }, () => ({ x: 0, z: 0, y: 0, seed: 0, forest: 0, on: false })),
  );
  const cellOf = useRef<string>("");
  const sun = useMemo(() => createSunState(), []);
  const up = useMemo(() => new THREE.Vector3(), []);
  const quat = useMemo(() => new THREE.Quaternion(), []);
  const Y = useMemo(() => new THREE.Vector3(0, 1, 0), []);

  const texture = useMemo(() => (SHAFTS_ON ? gradientTexture() : null), []);
  const material = useMemo(
    () =>
      new THREE.MeshBasicMaterial({
        map: texture,
        color: new THREE.Color("#ffe3a8"),
        transparent: true,
        opacity: 0,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        side: THREE.DoubleSide,
        fog: false,
        toneMapped: false,
      }),
    [texture],
  );
  const geometry = useMemo(() => new THREE.PlaneGeometry(WIDTH, LENGTH), []);

  // Each shaft is two crossed planes, so it can be seen from any side.
  useEffect(() => {
    const parent = root.current;
    if (!parent || !SHAFTS_ON) return;
    const groups: THREE.Group[] = [];
    for (let i = 0; i < COUNT; i++) {
      const g = new THREE.Group();
      const a = new THREE.Mesh(geometry, material);
      const b = new THREE.Mesh(geometry, material);
      b.rotation.y = Math.PI / 2;
      a.frustumCulled = false;
      b.frustumCulled = false;
      a.renderOrder = 5;
      b.renderOrder = 5;
      g.add(a, b);
      g.visible = false;
      parent.add(g);
      groups.push(g);
    }
    return () => {
      groups.forEach((g) => g.removeFromParent());
      geometry.dispose();
      material.dispose();
      texture?.dispose();
    };
  }, [geometry, material, texture]);

  useFrame(({ camera, clock }) => {
    const parent = root.current;
    if (!parent || !SHAFTS_ON) return;

    const t = clock.elapsedTime;
    const phase = daylightPhase(t);
    updateSun(phase, sun);
    const weight = daylightWeight(phase);
    const night = nightFactor(phase);
    // Strongest with the sun at about 15 to 50 degrees; weak when it is overhead or on the horizon.
    const alt = Math.max(0, sun.altitude);
    const sunFactor = smooth(0.05, 0.25, alt) * (1 - smooth(0.62, 0.95, alt)) * weight * (1 - night);

    // Choose where the shafts are, from the grid cells round the camera.
    const cx = Math.floor(camera.position.x / CELL);
    const cz = Math.floor(camera.position.z / CELL);
    const key = `${cx},${cz}`;
    if (key !== cellOf.current) {
      cellOf.current = key;
      let n = 0;
      for (let dx = -2; dx <= 2 && n < COUNT; dx++) {
        for (let dz = -2; dz <= 2 && n < COUNT; dz++) {
          const ix = cx + dx;
          const iz = cz + dz;
          if (hash01(ix, iz, 77) < 0.4) continue;
          const x = (ix + hash01(ix, iz, 78)) * CELL;
          const z = (iz + hash01(ix, iz, 79)) * CELL;
          const forest = forestAt(x, z);
          const s = slots.current[n++];
          s.x = x;
          s.z = z;
          s.y = groundHeight(x, z);
          s.seed = hash01(ix, iz, 80) * 6.28;
          s.forest = forest;
          s.on = true;
        }
      }
      for (; n < COUNT; n++) slots.current[n].on = false;
    }

    up.set(sun.lightX, sun.lightY, sun.lightZ);
    quat.setFromUnitVectors(Y, up);

    let maxOpacity = 0;
    for (let i = 0; i < COUNT; i++) {
      const g = parent.children[i];
      const s = slots.current[i];
      if (!g || !s) continue;
      const dist = Math.hypot(s.x - camera.position.x, s.z - camera.position.z);
      const near = 1 - smooth(30, 50, dist);
      const flicker = 0.75 + 0.25 * Math.sin(t * 0.7 + s.seed);
      const o = s.on ? sunFactor * (0.25 + 0.75 * s.forest) * near * flicker : 0;
      g.visible = o > 0.01;
      if (!g.visible) continue;
      g.userData.o = o;
      maxOpacity = Math.max(maxOpacity, o);
      // The lower end of the shaft touches the ground; the rest slants up the sun's ray.
      g.position.set(s.x + up.x * LENGTH * 0.5, s.y + up.y * LENGTH * 0.5, s.z + up.z * LENGTH * 0.5);
      g.quaternion.copy(quat);
    }
    // One shared material: its brightness follows the strongest shaft (the others are dimmed by distance
    // and forest through their own visibility, so the effect stays soft and cheap).
    material.opacity = 0.2 * Math.min(1, maxOpacity * 1.4);
  });

  return <group ref={root} />;
}

function smooth(a: number, b: number, x: number) {
  const u = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return u * u * (3 - 2 * u);
}
