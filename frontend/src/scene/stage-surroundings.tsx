/**
 * Decorative stage, floor, backdrop, and lighting geometry for the 3D view.
 * All exported behavior is visual. Optical equipment positions remain in
 * scene-config.ts and safety state remains outside this module.
 */

import { useEffect } from "react";
import { useThree } from "@react-three/fiber";
import * as THREE from "three";
import { GARDEN_RADIUS, PLINTH_BOTTOM_Y, POND_Y, TABLE_Y } from "./scene-config";
import { StageLandscape } from "./stage-landscape";
import { StageWater } from "./stage-water";
import type { SceneTheme } from "./types";

// The stage: a fabric-covered table under a dome whose shell carries the wall
// paper. One half sphere instead of a wall plus a ceiling, so there is no seam
// to leak through - whichever way the camera looks, including straight up, it is
// looking at the inside of the same shell.
//
const STAGE_RADIUS = 4000;
export const STAGE_SHADOW_Y = PLINTH_BOTTOM_Y - 11;

/** Builds a tiling greyscale grain map. Grey-only on purpose: the surface takes
 *  its colour from `material.color`, so the same map survives a theme switch and
 *  only darkens or lightens with it. It is served as both a roughness map and a
 *  bump map, which is why the mean has to sit near 1 - otherwise every surface
 *  inherits a roughness offset from the texture instead of its own setting. */
function createGrainMap(pattern: (ctx: CanvasRenderingContext2D, size: number) => void, repeat: [number, number]): THREE.Texture {
  const size = 256;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (ctx) pattern(ctx, size);
  const texture = new THREE.CanvasTexture(canvas);
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.repeat.set(repeat[0], repeat[1]);
  texture.anisotropy = 4;
  return texture;
}

/** Per-pixel jitter. Applied last so it sits under the pattern. */
function addGrain(ctx: CanvasRenderingContext2D, size: number, amount: number): void {
  const image = ctx.getImageData(0, 0, size, size);
  for (let index = 0; index < image.data.length; index += 4) {
    const jitter = (Math.random() - 0.5) * amount;
    image.data[index] += jitter;
    image.data[index + 1] += jitter;
    image.data[index + 2] += jitter;
  }
  ctx.putImageData(image, 0, 0);
}

// Cloth: warp and weft drawn as alternating stripes, one dark and one light, so
// the weave reads as relief once the same map is used as a bump map rather than
// as a flat print. Eight tiles across a 3000-unit table puts a thread roughly
// every 6 units - visible from the presets, not readable as stripes.
const CLOTH_MAP = createGrainMap((ctx, size) => {
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, size, size);
  const step = 4;
  ctx.fillStyle = "rgba(0,0,0,0.035)";
  for (let x = 0; x < size; x += step) ctx.fillRect(x, 0, 2, size);
  ctx.fillStyle = "rgba(255,255,255,0.035)";
  for (let y = 0; y < size; y += step) ctx.fillRect(0, y, size, 2);
  addGrain(ctx, size, 5);
}, [8, 8]);

// Paper: soft blotches rather than lines. Radial gradients instead of hard
// circles - a wall covering has no visible repeat, and at this scale a regular
// pattern would turn into moire long before it read as texture.
const PAPER_MAP = createGrainMap((ctx, size) => {
  ctx.fillStyle = "#f2f2f2";
  ctx.fillRect(0, 0, size, size);
  for (let index = 0; index < 180; index += 1) {
    const x = Math.random() * size;
    const y = Math.random() * size;
    const radius = 20 + Math.random() * 70;
    const tint = Math.random() > 0.5 ? "255,255,255" : "0,0,0";
    const gradient = ctx.createRadialGradient(x, y, 0, x, y, radius);
    gradient.addColorStop(0, `rgba(${tint},0.05)`);
    gradient.addColorStop(1, `rgba(${tint},0)`);
    ctx.fillStyle = gradient;
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.fill();
  }
  addGrain(ctx, size, 10);
}, [10, 3]);

/** A quiet high-to-low wash. Canvas values stay close to white so this map
 *  modulates the token colour without tinting it or competing with the scene. */
const BACKDROP_GRADIENT_MAP = createGrainMap((ctx, size) => {
  const gradient = ctx.createLinearGradient(0, 0, 0, size);
  gradient.addColorStop(0, "#d8d8d8");
  // SphereGeometry's upper half uses texture V=1 at its pole and V=0.5 at the
  // horizon. Finish the wash over that used half instead of wasting it below.
  gradient.addColorStop(0.5, "#ffffff");
  gradient.addColorStop(1, "#ffffff");
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, size, size);
  addGrain(ctx, size, 1.5);
}, [1, 1]);

/** The oversized floor gets a broad centre lift and gentle edge falloff.
 *  Colour stays smooth while the fine roughness and relief catch the light. */
function createGroundFalloffMap(edge: string): THREE.Texture {
  const size = 512;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (ctx) {
    const gradient = ctx.createRadialGradient(size / 2, size / 2, size * 0.02, size / 2, size / 2, size * 0.26);
    gradient.addColorStop(0, "#ffffff");
    gradient.addColorStop(0.38, "#fafafa");
    gradient.addColorStop(1, edge);
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, size, size);
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.anisotropy = 4;
  return texture;
}

const GROUND_FALLOFF_LIGHT = createGroundFalloffMap("#e6e6e6");
const GROUND_FALLOFF_DARK = createGroundFalloffMap("#ededed");

/** The room the bench stands in: cloth table under a papered dome. Nothing here
 *  participates in the camera fit (see `sceneBounds`) - it is an order of
 *  magnitude wider than the bench, and fitting to it would frame the shell
 *  instead of the machine.
 *
 *  Emissive carries most of the brightness here, and that is not a shortcut - it
 *  is the only way these surfaces can be white at all. Physically lit, a wall
 *  takes the hemisphere light's ground colour (its inward normal points down: the
 *  hemisphere term is a 50/50 sky/ground mix), and three divides directional
 *  contributions by PI, so the light theme lands somewhere near 0.3 linear no
 *  matter how bright the albedo is. Pushing colour towards white to compensate
 *  clips the surface flat instead. The glow adds its light directly and touches
 *  nothing else, which a real light could not do - a light in the scene lights
 *  the machine too.
 *
 *  The same grain map serves as map, roughnessMap, bumpMap and emissiveMap, so
 *  the cloth and the paper still read once the surface is this bright: the weave
 *  is carried by the colour it multiplies as well as by the relief. */
export function StageSurroundings({ theme, reducedMotion }: { theme: SceneTheme; reducedMotion: boolean }) {
  const night = theme.stageGlow < 0.3;
  const { scene, invalidate } = useThree();
  useEffect(() => {
    const previousFog = scene.fog;
    const fog = new THREE.FogExp2(theme.stageWall, night ? 0.00003 : 0.00004);
    scene.fog = fog;
    invalidate();
    return () => {
      if (scene.fog === fog) scene.fog = previousFog;
      invalidate();
    };
  }, [invalidate, night, scene, theme.stageWall]);

  return (
    <group>
      <mesh position={[0, STAGE_SHADOW_Y - 1, 0]} rotation={[-Math.PI / 2, 0, 0]} receiveShadow userData={{ excludeFromFit: true }}>
        <circleGeometry args={[STAGE_RADIUS, 96]} />
        <meshStandardMaterial
          color={theme.stageTable}
          emissive={theme.stageTable}
          emissiveMap={night ? GROUND_FALLOFF_DARK : GROUND_FALLOFF_LIGHT}
          emissiveIntensity={theme.stageGlow}
          roughness={0.95}
          metalness={0}
          roughnessMap={CLOTH_MAP}
          bumpMap={CLOTH_MAP}
          bumpScale={0.15}
        />
      </mesh>
      {/* The raised miniature landscape participates in camera fit. The rail
          and optical equipment keep their original coordinates above it. */}
      <group>
        <mesh position={[0, PLINTH_BOTTOM_Y - 5, 0]}>
          <cylinderGeometry args={[GARDEN_RADIUS + 38, GARDEN_RADIUS + 41, 10, 48]} />
          <meshStandardMaterial color={night ? "#303f47" : "#b4aa93"} roughness={1} flatShading />
        </mesh>
        <StageLandscape theme={theme} />
        <mesh position={[0, (TABLE_Y + POND_Y) / 2, 0]}>
          <cylinderGeometry args={[55, 67, TABLE_Y - POND_Y, 16]} />
          <meshStandardMaterial color={night ? "#6a746b" : "#c5bea3"} roughness={1} flatShading />
        </mesh>
        <mesh position={[0, TABLE_Y + 0.5, 0]} rotation={[-Math.PI / 2, 0, 0]}>
          <circleGeometry args={[55, 16]} />
          <meshStandardMaterial color={night ? "#7d8474" : "#d4ceb5"} roughness={1} />
        </mesh>
        <StageWater theme={theme} reducedMotion={reducedMotion} />
        {/* The lamp is outside the rail and illuminates only a small garden
            patch; it never stands in the source/sample/detector corridor. */}
        <group position={[-510, TABLE_Y, -140]}>
          <mesh position={[0, 73, 0]}>
            <cylinderGeometry args={[3, 5, 146, 8]} />
            <meshStandardMaterial color={night ? "#59636d" : "#66717a"} roughness={0.75} />
          </mesh>
          <mesh position={[0, 148, 0]}>
            <cylinderGeometry args={[15, 10, 8, 8]} />
            <meshStandardMaterial color={night ? "#a98564" : "#8b8274"} roughness={0.8} />
          </mesh>
          <mesh position={[0, 140, 0]}>
            <sphereGeometry args={[9, 8, 6]} />
            <meshStandardMaterial color={night ? "#ffdda1" : "#f6e2b9"} emissive={night ? "#ffc879" : "#000000"} emissiveIntensity={night ? 0.75 : 0} />
          </mesh>
          {night && (
            <>
              <mesh position={[0, 1.6, 0]} rotation={[-Math.PI / 2, 0, 0]}>
                <circleGeometry args={[82, 24]} />
                <meshBasicMaterial color="#e9b87c" transparent opacity={0.11} depthWrite={false} />
              </mesh>
              <pointLight position={[0, 136, 0]} color="#ffc58a" intensity={1.9} distance={270} decay={2} />
            </>
          )}
        </group>
      </group>
      {/* Upper half only: theta sweep of PI/2 from the pole down to the rim,
          which lands the rim exactly on the table edge. */}
      <mesh position={[0, TABLE_Y, 0]} userData={{ excludeFromFit: true }}>
        <sphereGeometry args={[STAGE_RADIUS, 96, 48, 0, Math.PI * 2, 0, Math.PI / 2]} />
        <meshStandardMaterial
          color={theme.stageWall}
          map={BACKDROP_GRADIENT_MAP}
          emissive={theme.stageWall}
          emissiveMap={BACKDROP_GRADIENT_MAP}
          emissiveIntensity={theme.stageGlow}
          roughness={1}
          metalness={0}
          roughnessMap={PAPER_MAP}
          bumpMap={PAPER_MAP}
          bumpScale={0.6}
          side={THREE.BackSide}
        />
      </mesh>
    </group>
  );
}
