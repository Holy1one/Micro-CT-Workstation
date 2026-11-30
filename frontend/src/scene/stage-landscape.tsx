import * as THREE from "three";
import { DRAIN_ANGLES, GARDEN_RADIUS, PLINTH_BOTTOM_Y, POND_RADIUS, POND_Y, TABLE_Y } from "./scene-config";
import { boxAt, InstanceBatch, lathe, mergeParts, polar, type InstancePose } from "./scene-geometry";
import type { SceneTheme } from "./types";

const DRAIN_HALF_ANGLE = 0.055;
const ARCS = [
  [0, DRAIN_ANGLES[0] - DRAIN_HALF_ANGLE],
  [DRAIN_ANGLES[0] + DRAIN_HALF_ANGLE, DRAIN_ANGLES[1] - DRAIN_HALF_ANGLE],
  [DRAIN_ANGLES[1] + DRAIN_HALF_ANGLE, Math.PI * 2],
] as const;

function distanceFromDrain(angle: number) {
  return Math.min(...DRAIN_ANGLES.map(drain => Math.abs(Math.atan2(Math.sin(angle - drain), Math.cos(angle - drain)))));
}

function rockEdge(angle: number, layer: number) {
  const irregularity = 9 * Math.sin(angle * 5 + layer * 0.63)
    + 6 * Math.sin(angle * 11 - layer * 0.44) + 3 * Math.sin(angle * 23 + layer * 0.23);
  // Keep the two waterfall mouths registered to the existing streams.
  return GARDEN_RADIUS + irregularity * THREE.MathUtils.smoothstep(distanceFromDrain(angle), 0.045, 0.19);
}

function surfaceY(radius: number, angle: number) {
  const relief = THREE.MathUtils.smoothstep(radius, 448, 512)
    * THREE.MathUtils.smoothstep(distanceFromDrain(angle), 0.055, 0.14);
  return TABLE_Y + 0.3 + relief * (3 + 2.4 * Math.sin(angle * 9) + 1.8 * Math.cos(angle * 15 + radius * 0.03));
}

type SurfaceRow = (angle: number) => readonly [radius: number, y: number];

/** Join concentric rows with triangles, leaving intentional breaks at the drains. */
function terrainStrip(rows: SurfaceRow[], tones: number[]) {
  const geometry = new THREE.BufferGeometry();
  const vertices: number[] = [];
  const colors: number[] = [];
  const indices: number[] = [];
  for (const [start, end] of ARCS) {
    const steps = Math.ceil((end - start) * 13);
    const offset = vertices.length / 3;
    for (let row = 0; row < rows.length; row += 1) {
      for (let step = 0; step <= steps; step += 1) {
        const angle = THREE.MathUtils.lerp(start, end, step / steps);
        const [radius, y] = rows[row](angle);
        const shade = tones[row] * (0.94 + 0.06 * Math.cos(17 * angle + row * 0.7));
        vertices.push(...polar(radius, y, angle));
        colors.push(shade, shade, shade);
      }
    }
    for (let row = 0; row < rows.length - 1; row += 1) {
      for (let step = 0; step < steps; step += 1) {
        const a = offset + row * (steps + 1) + step;
        const b = a + steps + 1;
        if ((row + step) % 2 === 0) indices.push(a, a + 1, b, a + 1, b + 1, b);
        else indices.push(a, a + 1, b + 1, a, b + 1, b);
      }
    }
  }
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(vertices, 3));
  geometry.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

const rockStrata = terrainStrip([
  a => [rockEdge(a, 0) + 15, PLINTH_BOTTOM_Y],
  a => [rockEdge(a, 1) + 12, PLINTH_BOTTOM_Y + 26 + 7 * Math.sin(7 * a)],
  a => [rockEdge(a, 2) + 16, PLINTH_BOTTOM_Y + 51 + 5 * Math.sin(7 * a + 0.4)],
  a => [rockEdge(a, 3) + 4, PLINTH_BOTTOM_Y + 62 + 6 * Math.sin(7 * a + 0.7)],
  a => [rockEdge(a, 4) + 7, TABLE_Y - 36 + 5 * Math.sin(9 * a)],
  a => [rockEdge(a, 5) + 10, TABLE_Y - 31 + 6 * Math.sin(9 * a)],
  a => [rockEdge(a, 6) + 4, TABLE_Y - 14 + 4 * Math.sin(9 * a)],
  a => [rockEdge(a, 7), surfaceY(rockEdge(a, 7), a)],
], [0.71, 0.91, 1.07, 0.71, 0.86, 1.08, 0.86, 1.05]);

const terrain = terrainStrip([
  a => [rockEdge(a, 7), surfaceY(rockEdge(a, 7), a)],
  a => [533 + 5 * Math.sin(a * 11), surfaceY(533 + 5 * Math.sin(a * 11), a)],
  a => [494 + 7 * Math.cos(a * 8), surfaceY(494 + 7 * Math.cos(a * 8), a)],
  a => [451, surfaceY(451, a)],
  a => [435, surfaceY(435, a)],
], [0.76, 0.94, 1.12, 0.85, 0.93]);

const paving = terrainStrip([a => [435, surfaceY(435, a)], () => [POND_RADIUS + 9, TABLE_Y + 0.3]], [0.94, 1.06]);

const pondLip = mergeParts(ARCS.map(([start, end]) =>
  lathe([[POND_RADIUS + 2, TABLE_Y - 8], [POND_RADIUS + 12, TABLE_Y - 2],
    [POND_RADIUS + 12, TABLE_Y + 1.2], [POND_RADIUS + 9, TABLE_Y + 4.3],
    [POND_RADIUS - 1, TABLE_Y + 4.3], [POND_RADIUS - 4, TABLE_Y + 1.2],
    [POND_RADIUS - 4, TABLE_Y - 8], [POND_RADIUS + 2, TABLE_Y - 8]],
  Math.ceil((end - start) * 23), start, end - start),
));
const basinLining = mergeParts(ARCS.map(([start, end]) =>
  lathe([[POND_RADIUS - 4, TABLE_Y - 7.95], [POND_RADIUS - 3, TABLE_Y - 13],
    [POND_RADIUS - 1, TABLE_Y - 16]],
  Math.ceil((end - start) * 23), start, end - start),
));
const wetLining = mergeParts(ARCS.map(([start, end]) =>
  lathe([[POND_RADIUS - 1, TABLE_Y - 16], [POND_RADIUS - 5, TABLE_Y - 17],
    [POND_RADIUS - 7, POND_Y + 2], [POND_RADIUS - 7, POND_Y - 1]],
  Math.ceil((end - start) * 23), start, end - start),
));

function drainPart(size: readonly [number, number, number], angle: number, radius: number, y: number, offset = 0) {
  const [x, , z] = polar(radius, y, angle);
  return boxAt(size, [x + Math.cos(angle) * offset, y, z - Math.sin(angle) * offset], angle);
}

const channelWalls = mergeParts(DRAIN_ANGLES.flatMap(angle => [
  ...[-1, 1].map(side => drainPart([5, 26, 244], angle, 433, TABLE_Y - 12.9, side * 23)),
  drainPart([46, 4, 4], angle, 333, TABLE_Y + 0.2),
]));
const drainGrates = mergeParts(DRAIN_ANGLES.flatMap(angle => [
  ...Array.from({ length: 9 }, (_, i) => drainPart([1.7, 2.5, 17], angle, 321.5, TABLE_Y - 3.1, (i - 4) * 4.8)),
  ...[-1, 1].map(side => drainPart([43, 2.8, 2.4], angle, 321.5 + side * 8.5, TABLE_Y - 3.1)),
]));

const pebble = new THREE.IcosahedronGeometry(1, 0);
const grass = mergeParts([
  new THREE.ConeGeometry(1.35, 9, 3).rotateZ(0.25).translate(-1.5, 3.4, 0),
  new THREE.ConeGeometry(1.05, 12, 3).translate(0, 5.4, 0.45),
  new THREE.ConeGeometry(1.6, 7, 3).rotateZ(-0.45).translate(2.1, 2.65, 1.4),
  new THREE.ConeGeometry(1.25, 8, 3).rotateX(0.39).translate(-0.1, 2.8, -2.1),
]);
const treeTrunk = new THREE.CylinderGeometry(4, 5, 40, 6).translate(0, 20, 0);
const treeCanopy = mergeParts([
  new THREE.ConeGeometry(22, 51, 7).translate(0, 49, 0),
  new THREE.ConeGeometry(15, 39, 7).rotateY(0.28).translate(1, 68, 0),
]);

const trees: InstancePose[] = [[-360, -370], [370, -360], [430, 295]].map(([x, z], i) => ({
  position: [x, surfaceY(Math.hypot(x, z), Math.atan2(x, z)), z],
  yaw: i * 0.6,
  tone: 0.86 + i * 0.13,
}));

const { stones, moss, tufts, splash } = (() => {
  const stones: InstancePose[] = [];
  const moss: InstancePose[] = [];
  const tufts: InstancePose[] = [];
  const splash: InstancePose[] = [];
  let seed = 17203;
  function next() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  }
  for (let i = 0; i < 170; i += 1) {
    const angle = i * 2.39996 + next() * 0.25;
    if (distanceFromDrain(angle) < 0.087) continue;
    const edge = rockEdge(angle, 7);
    const r = 462 + (edge - 475) * next();
    const y = surfaceY(r, angle);
    const size = 0.55 + next() * 0.95;
    tufts.push({ position: polar(r, y - 0.15, angle), scale: [size, size, size], yaw: next() * Math.PI, tone: 0.66 + 0.59 * next() });
    if (i % 2 === 0) {
      stones.push({ position: polar(r + 8, surfaceY(r + 8, angle) + 0.7, angle),
        scale: [4 + next() * 9, 2 + next() * 4, 4 + next() * 6], yaw: angle, tone: 0.63 + next() * 0.53 });
    }
    if (i % 3 === 0) {
      const mossR = Math.min(edge - 9, r + 13);
      moss.push({ position: polar(mossR, surfaceY(mossR, angle) + 0.45, angle),
        scale: [5 + next() * 10, 1.25 + next() * 1.7, 4 + next() * 5], yaw: angle, tone: 0.64 + next() * 0.33 });
    }
  }
  for (const angle of DRAIN_ANGLES) {
    const [x, y, z] = polar(GARDEN_RADIUS + 27, PLINTH_BOTTOM_Y + 4, angle);
    for (let i = 0; i < 13; i += 1) {
      const phase = i * Math.PI * 2 / 13;
      const r = 23 + 12 * next();
      splash.push({
        position: [x + r * Math.sin(phase), y - 0.4 + next() * 0.6, z + r * Math.cos(phase)],
        scale: [2.5 + next() * 2.3, 0.45, 1.6 + next() * 4.2], yaw: phase, tone: 0.55 + next() * 0.42,
      });
    }
  }
  return { stones, moss, tufts, splash };
})();

export function StageLandscape({ theme }: { theme: SceneTheme }) {
  return (
    <group userData={{ excludeFromFit: true }}>
      <mesh geometry={rockStrata} receiveShadow>
        <meshStandardMaterial color={theme.stageRock} vertexColors roughness={0.96} flatShading />
      </mesh>
      <mesh geometry={terrain} receiveShadow>
        <meshStandardMaterial color={theme.stageGrass} vertexColors roughness={0.99} flatShading />
      </mesh>
      <mesh geometry={paving} receiveShadow>
        <meshStandardMaterial color={theme.stageStone} vertexColors roughness={0.86} />
      </mesh>
      <mesh geometry={pondLip}>
        <meshStandardMaterial color={theme.stageStone} roughness={0.67} metalness={0.04} />
      </mesh>
      <mesh geometry={basinLining}>
        <meshStandardMaterial color={theme.stageRock} roughness={0.82} />
      </mesh>
      <mesh geometry={wetLining}>
        <meshStandardMaterial color={theme.water.shallow} roughness={0.46} />
      </mesh>
      <mesh geometry={channelWalls} receiveShadow>
        <meshStandardMaterial color={theme.stageRock} roughness={0.87} />
      </mesh>
      <mesh geometry={drainGrates}>
        <meshStandardMaterial color={theme.textPrimary} metalness={0.54} roughness={0.4} />
      </mesh>
      <InstanceBatch geometry={grass} poses={tufts} color={theme.stageGrass} roughness={0.95} />
      <InstanceBatch geometry={pebble} poses={stones} color={theme.stageStone} roughness={0.91} />
      <InstanceBatch geometry={pebble} poses={moss} color={theme.stageGrass} roughness={1} />
      <InstanceBatch geometry={treeTrunk} poses={trees} color={theme.stageRock} roughness={0.92} />
      <InstanceBatch geometry={treeCanopy} poses={trees} color={theme.stageGrass} roughness={0.97} />
      <InstanceBatch geometry={pebble} poses={splash} color={theme.water.foam} roughness={0.52} />
    </group>
  );
}
