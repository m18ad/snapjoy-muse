// Things NPCs can hear: gunfire (arrows), deaths and blasts. Anything that makes a noise calls
// makeNoise(); nearby NPCs react to it (see npcBrain.ts).

export type NoiseKind = "shot" | "death" | "blast";
export type Noise = { id: number; x: number; z: number; kind: NoiseKind; t: number };

/** Oldest first. Ids only ever go up. */
export const NOISES: Noise[] = [];
let nextId = 1;

export function makeNoise(x: number, z: number, kind: NoiseKind) {
  NOISES.push({ id: nextId++, x, z, kind, t: performance.now() / 1000 });
  if (NOISES.length > 24) NOISES.shift();
}
