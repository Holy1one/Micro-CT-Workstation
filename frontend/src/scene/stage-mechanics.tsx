import * as THREE from "three";
import { CARRIAGE, RING_TRACK, TURNTABLE } from "./scene-config";
import { boxAt, InstanceBatch, lathe, mergeParts, polar } from "./scene-geometry";
import type { SceneTheme } from "./types";

const boltHead = new THREE.CylinderGeometry(1, 1.05, 1, 6);
const baseBottom = TURNTABLE.baseY - TURNTABLE.baseHeight / 2;
const baseTop = TURNTABLE.baseY + TURNTABLE.baseHeight / 2;
export const PLATTER_FACE_Y = TURNTABLE.platterY + TURNTABLE.platterHeight / 2;
const platterBottom = PLATTER_FACE_Y - TURNTABLE.platterHeight;
const platterRadius = TURNTABLE.platterRadius;

// Profiles follow the turned surface from the underside to the top face.
const pedestal = mergeParts([
  lathe([[0, baseBottom], [32, baseBottom], [34, baseBottom + 2], [34, baseBottom + 9],
    [31, baseBottom + 12], [22, baseBottom + 12], [22, baseTop - 14], [25, baseTop - 12],
    [25, baseTop - 6], [32, baseTop - 6], [34, baseTop - 4], [34, baseTop - 1],
    [32, baseTop], [0, baseTop]], 36),
  ...Array.from({ length: 8 }, (_, index) => {
    const yaw = index * Math.PI / 4;
    return boxAt([5, 41, 6], polar(22, baseBottom + 34, yaw), yaw);
  }),
]);
const pedestalCollars = mergeParts([baseBottom + 15, baseTop - 12, baseTop - 3].map(y =>
  lathe([[22, y - 1], [25.5, y - 1], [26, y], [25.5, y + 1], [22, y + 1]], 36),
));
const pedestalBolts = [baseBottom + 12, baseTop].flatMap(y =>
  Array.from({ length: 8 }, (_, index) => {
    const yaw = index * Math.PI / 4;
    return { position: polar(29, y + 0.9, yaw), scale: [2.25, 1.8, 2.25] as const, yaw };
  }),
);

const platter = mergeParts([
  lathe([[0, baseTop], [TURNTABLE.spindleRadius, baseTop], [24, baseTop + 3],
    [20, baseTop + 4], [20, platterBottom - 3], [25, platterBottom - 3],
    [25, platterBottom], [0, platterBottom]], 36),
  lathe([[0, platterBottom], [platterRadius - 2.4, platterBottom],
    [platterRadius, platterBottom + 2], [platterRadius, PLATTER_FACE_Y - 2.2],
    [platterRadius - 2.3, PLATTER_FACE_Y], [0, PLATTER_FACE_Y]], 64),
  boxAt([31, 1.7, 22], [0, PLATTER_FACE_Y + 0.84, 0], Math.PI / 7),
]);
const jaws = mergeParts([-1, 1].flatMap(side => [
  boxAt([8, 6, 18], [side * 9, PLATTER_FACE_Y + 3.3, 0]),
  boxAt([4, 9, 11], [side * 6.7, PLATTER_FACE_Y + 4.65, 0]),
  new THREE.CylinderGeometry(2, 2.4, 4, 8).rotateZ(Math.PI / 2)
    .translate(side * 14, PLATTER_FACE_Y + 3.1, 0),
]));
const graduations = mergeParts(Array.from({ length: 48 }, (_, index) => {
  const yaw = index * Math.PI / 24;
  const length = index % 4 === 0 ? 6 : 2.8;
  return boxAt([index % 4 === 0 ? 1.1 : 0.55, 0.16, length],
    polar(platterRadius - 3 - length / 2, PLATTER_FACE_Y + 0.09, yaw), yaw);
}));

export function TurntablePedestal({ theme }: { theme: SceneTheme }) {
  return (
    <group userData={{ excludeFromFit: true }}>
      <mesh geometry={pedestal}>
        <meshStandardMaterial color={theme.sceneLine} metalness={0.22} roughness={0.56} />
      </mesh>
      <mesh geometry={pedestalCollars}>
        <meshStandardMaterial color={theme.well} metalness={0.37} roughness={0.44} />
      </mesh>
      <InstanceBatch geometry={boltHead} poses={pedestalBolts} color={theme.textPrimary} metalness={0.45} roughness={0.34} />
    </group>
  );
}

export function SamplePlatter({ theme }: { theme: SceneTheme }) {
  return (
    <>
      <mesh geometry={platter}>
        <meshStandardMaterial color={theme.chassis} metalness={0.22} roughness={0.45} />
      </mesh>
      <group userData={{ excludeFromFit: true }}>
        <mesh geometry={jaws}>
          <meshStandardMaterial color={theme.sceneLine} metalness={0.43} roughness={0.32} />
        </mesh>
        <mesh geometry={graduations}>
          <meshStandardMaterial color={theme.textPrimary} metalness={0.14} roughness={0.7} />
        </mesh>
      </group>
    </>
  );
}

const rail = RING_TRACK;
const railFlanges = mergeParts(Array.from({ length: 16 }, (_, index) => {
  const start = index * Math.PI / 8 + 0.004;
  const length = Math.PI / 8 - 0.008;
  return [[386.5, 389], [421.2, 424.5]].map(([inner, outer]) =>
    lathe([[inner, rail.baseTopY], [outer, rail.baseTopY], [outer, rail.railTopY - 0.5],
      [outer - 0.65, rail.railTopY + 0.7], [inner + 0.65, rail.railTopY + 0.7],
      [inner, rail.railTopY - 0.5], [inner, rail.baseTopY]], 10, start, length),
  );
}).flat());
const railSlots = mergeParts(Array.from({ length: 16 }, (_, index) => {
  const start = index * Math.PI / 8;
  return [
    lathe([[432.3, rail.bottomY + 4], [432.3, rail.bottomY + 10]], 10, start, Math.PI / 8 - 0.009),
    ...[382, 428].map(radius => boxAt([1.7, 0.12, rail.raceWidth], polar(radius, rail.railTopY + 0.05, start), start)),
    boxAt([1.4, 0.12, rail.scaleOuterRadius - rail.scaleInnerRadius],
      polar(rail.radius, rail.railTopY - 1.85, start), start),
  ];
}).flat());
const railBolts = [391.1, 419.2].flatMap(radius =>
  Array.from({ length: 64 }, (_, index) => {
    const yaw = (index + 0.5) * Math.PI / 32;
    return { position: polar(radius, rail.railTopY - 1.35, yaw), scale: [1.35, 1.15, 1.35] as const, yaw };
  }),
);

export function TrackDetails({ theme }: { theme: SceneTheme }) {
  return (
    <group userData={{ excludeFromFit: true }}>
      <mesh geometry={railFlanges} receiveShadow>
        <meshStandardMaterial color={theme.sceneLine} metalness={0.42} roughness={0.35} />
      </mesh>
      <mesh geometry={railSlots}>
        <meshStandardMaterial color={theme.well} metalness={0.16} roughness={0.73} side={THREE.DoubleSide} />
      </mesh>
      <InstanceBatch geometry={boltHead} poses={railBolts} color={theme.textPrimary} metalness={0.5} roughness={0.31} />
    </group>
  );
}

function carriageDetails(side: "source" | "camera") {
  const mount = CARRIAGE.mounts[side];
  const { baseTopY, topY } = CARRIAGE.lift[side];
  const x = mount.centerX + mount.width / 2;
  const z = mount.centerZ;
  const gussets = [-1, 1].flatMap(sign => [-1, 1].map(end => {
    const section = new THREE.Shape()
      .moveTo(0, 0).lineTo(sign * 22, 0).lineTo(0, Math.min(18, topY - baseTopY - 7)).closePath();
    return new THREE.ExtrudeGeometry(section, { depth: 4, bevelEnabled: false })
      .translate(mount.centerX + sign * (mount.width / 2 - 22), baseTopY - 0.4, z + end * 48 - 2);
  }));
  const knobX = x + 2;
  const knobZ = z + 32;
  const knobY = topY - 7;
  const adjustment = lathe([[0, 0], [5, 0], [5, 4], [8, 4], [8, 9], [6, 10], [0, 10]], 12)
    .rotateZ(-Math.PI / 2).translate(knobX, knobY, knobZ);
  const cableZ = z + (side === "source" ? -60 : 45);
  const cable = new THREE.CatmullRomCurve3([
    new THREE.Vector3(x - 12, topY + (side === "source" ? 24 : 13), cableZ),
    new THREE.Vector3(x + 11, topY + 8, cableZ + 10),
    new THREE.Vector3(x + 12, baseTopY - 12, cableZ + 16),
    new THREE.Vector3(x - 7, baseTopY - 10, cableZ + 23),
    new THREE.Vector3(x - 25, baseTopY - 8, cableZ + 14),
  ]);
  return {
    hardware: mergeParts([...gussets, adjustment]),
    cable: mergeParts([new THREE.TubeGeometry(cable, 16, 2.4, 6),
      boxAt([7, 7, 8], [x - 25, baseTopY - 8, cableZ + 14])]),
  };
}
const carriage = { source: carriageDetails("source"), camera: carriageDetails("camera") };

export function CarriageDetails({ side, theme }: { side: keyof typeof carriage; theme: SceneTheme }) {
  return (
    <group userData={{ excludeFromFit: true }}>
      <mesh geometry={carriage[side].hardware}>
        <meshStandardMaterial color={theme.sceneLine} metalness={0.46} roughness={0.38} />
      </mesh>
      <mesh geometry={carriage[side].cable}>
        <meshStandardMaterial color={theme.textPrimary} metalness={0.08} roughness={0.76} />
      </mesh>
    </group>
  );
}
