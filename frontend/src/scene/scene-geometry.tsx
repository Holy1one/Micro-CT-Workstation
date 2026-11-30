import { useLayoutEffect, useRef } from "react";
import * as THREE from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";

type Point = readonly [number, number, number];
export type InstancePose = {
  position: Point;
  scale?: Point;
  yaw?: number;
  pitch?: number;
  tone?: number;
};

/** Transfer a set of one-use primitives into a single material batch. */
export function mergeParts(parts: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const indexed = parts.every(part => part.index !== null);
  const compatible = indexed ? parts : parts.map(part => part.index ? part.toNonIndexed() : part);
  const merged = mergeGeometries(compatible);
  for (const geometry of new Set([...parts, ...compatible])) geometry.dispose();
  if (!merged) throw new Error("Incompatible scene geometry batch");
  return merged;
}

export function lathe(profile: readonly (readonly [number, number])[], segments: number, start = 0, length = Math.PI * 2) {
  return new THREE.LatheGeometry(profile.map(([r, y]) => new THREE.Vector2(r, y)), segments, start, length);
}

export function boxAt(size: Point, position: Point, yaw = 0) {
  return new THREE.BoxGeometry(...size).rotateY(yaw).translate(...position);
}

export function polar(radius: number, y: number, angle: number): Point {
  return [Math.sin(angle) * radius, y, Math.cos(angle) * radius];
}

export function InstanceBatch({ geometry, poses, color, roughness, metalness = 0 }: {
  geometry: THREE.BufferGeometry;
  poses: readonly InstancePose[];
  color: THREE.ColorRepresentation;
  roughness: number;
  metalness?: number;
}) {
  const mesh = useRef<THREE.InstancedMesh>(null);
  useLayoutEffect(() => {
    const batch = mesh.current;
    if (!batch) return;
    const transform = new THREE.Object3D();
    const tint = new THREE.Color();
    for (const [index, pose] of poses.entries()) {
      transform.position.set(...pose.position);
      transform.rotation.set(pose.pitch ?? 0, pose.yaw ?? 0, 0);
      if (pose.scale) transform.scale.set(...pose.scale);
      else transform.scale.setScalar(1);
      transform.updateMatrix();
      batch.setMatrixAt(index, transform.matrix);
      batch.setColorAt(index, tint.setScalar(pose.tone ?? 1));
    }
    batch.instanceMatrix.needsUpdate = true;
    if (batch.instanceColor) batch.instanceColor.needsUpdate = true;
    batch.computeBoundingSphere();
  }, [poses]);
  return (
    <instancedMesh ref={mesh} args={[geometry, undefined, poses.length]}>
      <meshStandardMaterial color={color} roughness={roughness} metalness={metalness} />
    </instancedMesh>
  );
}
