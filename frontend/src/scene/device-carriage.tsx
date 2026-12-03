import { RoundedBox } from "@react-three/drei";
import * as THREE from "three";
import { carriageLayout, MJ60, RACA_LOCK, SLIDER_ARC_STEP, type CarriageSide } from "./carriage-layout";
import { RING_TRACK } from "./scene-config";
import { boxAt, lathe, mergeParts } from "./scene-geometry";

type Layout = ReturnType<typeof carriageLayout>;
type Slider = Layout["sliders"][number];

const board = { color: "#31494a", metalness: 0.26, roughness: 0.54 };
const arm = { color: "#779491", metalness: 0.38, roughness: 0.45 };
const steel = { color: "#c4cfce", metalness: 0.57, roughness: 0.38 };
const sliderMetal = { color: "#51666c", metalness: 0.41, roughness: 0.49 };

function sector(slider: Slider, start: number, end: number, bottom: number, top: number, trackRadius: number) {
  const shape = new THREE.Shape();
  const segments = Math.ceil((end - start) / SLIDER_ARC_STEP);
  for (let index = 0; index <= segments; index++) {
    const angle = start + (end - start) * index / segments;
    const x = Math.sin(angle) * slider.outer;
    const y = -Math.cos(angle) * slider.outer;
    if (index === 0) shape.moveTo(x, y);
    else shape.lineTo(x, y);
  }
  for (let index = segments; index >= 0; index--) {
    const angle = start + (end - start) * index / segments;
    shape.lineTo(Math.sin(angle) * slider.inner, -Math.cos(angle) * slider.inner);
  }
  shape.closePath();
  return new THREE.ExtrudeGeometry(shape, { depth: top - bottom, bevelEnabled: false })
    .rotateX(-Math.PI / 2).translate(0, bottom, -trackRadius);
}

function cylinderX(radius: number, start: number, end: number, y: number, z: number, scaleY = 1, segments = 24) {
  return new THREE.CylinderGeometry(radius, radius, end - start, segments)
    .rotateZ(Math.PI / 2).scale(1, scaleY, 1).translate((start + end) / 2, y, z);
}

function knurledWheel(radius: number, start: number, length: number, y: number, z: number, scaleY: number) {
  return mergeParts([
    lathe([[0, 0], [radius - 0.65, 0], [radius - 0.28, 0.65], [radius - 0.28, length - 0.65],
      [radius - 0.65, length], [0, length]], 32),
    ...Array.from({ length: 24 }, (_, index) => {
      const yaw = index * Math.PI / 12;
      return boxAt([0.48, length - 1.3, 0.46], [Math.sin(yaw) * (radius - 0.28), length / 2,
        Math.cos(yaw) * (radius - 0.28)], yaw);
    }),
  ]).rotateZ(-Math.PI / 2).scale(1, scaleY, 1).translate(start, y, z);
}

function sliderMeshes(layout: Layout, slider: Slider) {
  const { halfAngle, reliefHalfAngle, bottomY, reliefY, topY, radius } = slider;
  const lockPosition = new THREE.Vector3(Math.sin(halfAngle) * radius, slider.lockCenterY,
    Math.cos(halfAngle) * radius - layout.trackRadius);
  const placeLock = (geometry: THREE.BufferGeometry) => geometry.scale(1, 1, RACA_LOCK.scaleZ).rotateY(halfAngle)
    .translate(lockPosition.x, lockPosition.y, lockPosition.z);
  return {
    body: mergeParts([
      sector(slider, -halfAngle, halfAngle, reliefY, topY, layout.trackRadius),
      sector(slider, -halfAngle, -reliefHalfAngle, bottomY, reliefY, layout.trackRadius),
      sector(slider, reliefHalfAngle, halfAngle, bottomY, reliefY, layout.trackRadius),
    ]),
    details: mergeParts([
      placeLock(cylinderX(RACA_LOCK.shaftRadius, 0, RACA_LOCK.shaftLength, 0, 0, RACA_LOCK.scaleY)),
      lathe([[slider.inner - 0.1, topY - 1.15], [slider.inner - 0.1, topY - 0.72]],
        20, -halfAngle + 0.007, 2 * (halfAngle - 0.007)).translate(0, 0, -layout.trackRadius),
      lathe([[slider.outer + 0.1, topY - 0.72], [slider.outer + 0.1, topY - 1.15]],
        20, -halfAngle + 0.007, 2 * (halfAngle - 0.007)).translate(0, 0, -layout.trackRadius),
    ]),
    wheel: placeLock(knurledWheel(RACA_LOCK.wheelRadius, RACA_LOCK.shaftLength, RACA_LOCK.wheelLength,
      0, 0, RACA_LOCK.scaleY)),
  };
}

function slideSeats(layout: Layout, screwScaleY: number) {
  const x = layout.slidePinX;
  const scaleY = layout.guideScaleY;
  const seatHalfWidth = 4.5;
  const seatHalfHeight = Math.max(4.65 * scaleY, 2.45 * screwScaleY + 0.25);
  const addGuideHoles = (shape: THREE.Shape, offsets: readonly number[]) => {
    for (const offset of offsets) {
      shape.holes.push(new THREE.Path().absellipse(offset, 0, 4.07, 4.07 * scaleY, 0, Math.PI * 2, true));
    }
    return shape;
  };
  const extrude = (shape: THREE.Shape, y: number) => new THREE.ExtrudeGeometry(shape,
    { depth: 7, bevelEnabled: false, curveSegments: 12 }).rotateY(Math.PI / 2).translate(x - 3.5, y, 0);
  const block = (left: number, right: number) => new THREE.Shape().moveTo(left, -seatHalfHeight)
    .lineTo(right, -seatHalfHeight).lineTo(right, seatHalfHeight).lineTo(left, seatHalfHeight).closePath();
  const upper = addGuideHoles(block(-29.5, 29.5), MJ60.guideOffsets);
  upper.holes.push(new THREE.Path().absellipse(0, 0, 2.45, 2.45 * screwScaleY, 0, Math.PI * 2, true));
  return [extrude(upper, layout.upperPinY), ...MJ60.guideOffsets.map(offset => extrude(
    addGuideHoles(block(offset - seatHalfWidth, offset + seatHalfWidth), [offset]), layout.lowerPinY,
  ))];
}

function armAt(layout: Layout, startY: number, endY: number, z: number, pinRadius: number) {
  const radius = layout.armHalfWidth;
  const length = MJ60.armPinDistance;
  const shape = new THREE.Shape()
    .moveTo(0, -radius).lineTo(length, -radius)
    .absarc(length, 0, radius, -Math.PI / 2, Math.PI / 2, false)
    .lineTo(0, radius).absarc(0, 0, radius, Math.PI / 2, 3 * Math.PI / 2, false);
  shape.closePath();
  for (const x of [0, length / 2, length]) {
    shape.holes.push(new THREE.Path().absarc(x, 0, pinRadius + 0.07, 0, Math.PI * 2, true));
  }
  return new THREE.ExtrudeGeometry(shape, { depth: 3, bevelEnabled: false, curveSegments: 12 })
    .rotateZ(Math.atan2(endY - startY, layout.slidePinX - MJ60.fixedPinX))
    .translate(MJ60.fixedPinX, startY, z - 1.5);
}

function stageMeshes(layout: Layout) {
  const { lowerPinY: low, upperPinY: high, slidePinX: slide, guideScaleY } = layout;
  const fixed = MJ60.fixedPinX;
  const midX = (fixed + slide) / 2;
  const midY = (low + high) / 2;
  const pinRadius = layout.armHalfWidth * 0.58;
  const arms = [-1, 1].flatMap(side => [
    armAt(layout, low, high, side * 32, pinRadius),
    armAt(layout, high, low, side * 36, pinRadius),
  ]);
  const thruPin = new THREE.CylinderGeometry(pinRadius, pinRadius, 75, 24)
    .rotateX(Math.PI / 2).translate(midX, midY, 0);
  const sleeveRadius = Math.min(3.4, (high - low) / 2 - MJ60.guideRadius * guideScaleY - 0.35);
  const sleeve = lathe([[pinRadius + 0.08, -30.5], [sleeveRadius, -30.5], [sleeveRadius, 30.5],
    [pinRadius + 0.08, 30.5], [pinRadius + 0.08, -30.5]], 24)
    .rotateX(Math.PI / 2).translate(midX, midY, 0);
  const pins = [-1, 1].flatMap(side => [
    [fixed, low, 32], [slide, high, 32], [fixed, high, 36], [slide, low, 36],
  ].map(([x, y, z]) => new THREE.CylinderGeometry(pinRadius, pinRadius, z - 29.5 + 1.5, 24)
    .rotateX(Math.PI / 2).translate(x, y, (z + 31) / 2 * side)));
  const caps = [-1, 1].flatMap(side => [
    [fixed, low, 32], [slide, high, 32], [fixed, high, 36], [slide, low, 36], [midX, midY, 36],
  ].map(([x, y, z]) => new THREE.CylinderGeometry(pinRadius + 0.55, pinRadius + 0.55, 0.85, 24)
    .rotateX(Math.PI / 2).translate(x, y, (z + 1.925) * side)));

  const guides = [low, high].flatMap(y => MJ60.guideOffsets.map(z =>
    cylinderX(MJ60.guideRadius, -51, 54, y, z, guideScaleY),
  ));
  const seats = [low, high].flatMap((y, index) => MJ60.guideOffsets.flatMap(z => {
    const face = index === 0 ? layout.lowerBoardTopY : layout.upperBoardBottomY;
    const end = y + (index === 0 ? pinRadius : -pinRadius);
    return [fixed, 57].map(x => boxAt([6, Math.abs(end - face), 9], [x, (end + face) / 2, z]));
  }));
  const bearingYScale = layout.side === "camera" ? 0.38 : 1;
  const bearingTopY = high + 5.5 * bearingYScale;
  const bracket = boxAt([8, layout.upperBoardBottomY - bearingTopY, 3],
    [62, (bearingTopY + layout.upperBoardBottomY) / 2, 0]);
  const drive = [
    cylinderX(2.35, slide - 3.5, 69, high, 0, bearingYScale),
    lathe([[2.4, 0], [5.5, 0], [5.5, 6], [2.4, 6], [2.4, 0]], 24)
      .rotateZ(-Math.PI / 2).scale(1, bearingYScale, 1).translate(60, high, 0),
  ];
  return {
    arms: mergeParts(arms),
    steel: mergeParts([...guides, ...pins, ...caps, thruPin, sleeve, ...drive]),
    seats: mergeParts([...seats, bracket, ...slideSeats(layout, bearingYScale)]),
    wheel: knurledWheel(9.5, 69, 9, high, 0, bearingYScale),
  };
}

function carriage(side: CarriageSide) {
  const layout = carriageLayout(RING_TRACK, side);
  return { layout, stage: stageMeshes(layout), sliders: layout.sliders.map(slider => sliderMeshes(layout, slider)) };
}

const carriages = { source: carriage("source"), camera: carriage("camera") };

export function DeviceCarriage({ side }: { side: CarriageSide }) {
  const { layout, stage, sliders } = carriages[side];
  return (
    <group name={`${side}-rail-carriage`}>
      {sliders.map((slider, index) => (
        <group key={layout.sliders[index].race} name={`raca-slide-${layout.sliders[index].race}`}>
          <mesh geometry={slider.body} castShadow receiveShadow><meshStandardMaterial {...sliderMetal} /></mesh>
          <mesh geometry={slider.details}><meshStandardMaterial {...steel} side={THREE.DoubleSide} /></mesh>
          <mesh geometry={slider.wheel}><meshStandardMaterial {...board} /></mesh>
        </group>
      ))}
      <group name={`${side}-mj60`}>
        {[layout.lowerBoardTopY, layout.topY].map(y => (
          <RoundedBox key={y} args={[MJ60.boardLength, layout.boardThickness, MJ60.boardDepth]} radius={0.8}
            smoothness={2} position={[0, y - layout.boardThickness / 2, 0]} castShadow receiveShadow>
            <meshStandardMaterial {...board} />
          </RoundedBox>
        ))}
        <mesh geometry={stage.arms} castShadow><meshStandardMaterial {...arm} /></mesh>
        <mesh geometry={stage.seats}><meshStandardMaterial {...board} /></mesh>
        <mesh geometry={stage.steel}><meshStandardMaterial {...steel} /></mesh>
        <mesh geometry={stage.wheel}><meshStandardMaterial {...board} /></mesh>
      </group>
    </group>
  );
}
