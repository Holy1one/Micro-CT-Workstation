import { useEffect, useMemo, useState } from "react";
import { useThree } from "@react-three/fiber";
import * as THREE from "three";
import { DRAIN_ANGLES, GARDEN_RADIUS, PLINTH_BOTTOM_Y, POND_RADIUS, POND_Y } from "./scene-config";
import type { SceneTheme } from "./types";

const POOL_SURFACE_RADIUS = POND_RADIUS - 3;
const FALL_HEIGHT = POND_Y - PLINTH_BOTTOM_Y;
const FALL_RADIUS = GARDEN_RADIUS + 2;
const IMPACT_RADIUS = GARDEN_RADIUS + 27;
const IMPACT_Y = PLINTH_BOTTOM_Y + 4;
const IMPACT_POOL_RADIUS = 31;
const STREAM_DIRECTIONS = DRAIN_ANGLES.map((angle) => new THREE.Vector2(Math.sin(angle), Math.cos(angle)));
const POOL_OUTLETS = STREAM_DIRECTIONS.map((direction) => direction.clone().multiplyScalar(POND_RADIUS - 15));

// A latitude lookup for the reflected sky. Tint and exposure come from the theme.
const SKY_GRADIENT = new THREE.DataTexture(
  Uint8Array.from({ length: 32 }, (_, index) => Math.round(255 * (0.28 + 0.72 * (index / 31) ** 0.65))),
  1, 32, THREE.RedFormat,
);
SKY_GRADIENT.magFilter = SKY_GRADIENT.minFilter = THREE.LinearFilter;
SKY_GRADIENT.needsUpdate = true;

const WATER_VERTEX = /* glsl */ `
  varying vec2 vUv;
  varying vec3 vWorldPosition;
  void main() {
    vUv = uv;
    vWorldPosition = (modelMatrix * vec4(position, 1.0)).xyz;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const WATER_NOISE = /* glsl */ `
  float hashCell(vec2 cell) {
    vec3 p = fract(vec3(cell.xyx) * 0.1031);
    p += dot(p, p.yzx + 33.33);
    return fract((p.x + p.y) * p.z);
  }

  // Value and analytical gradient of cubic-interpolated lattice noise.
  vec3 noiseGradient(vec2 p) {
    vec2 cell = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    vec2 du = 6.0 * f * (1.0 - f);
    float a = hashCell(cell);
    float b = hashCell(cell + vec2(1.0, 0.0));
    float c = hashCell(cell + vec2(0.0, 1.0));
    float d = hashCell(cell + vec2(1.0, 1.0));
    float crossTerm = a - b - c + d;
    return vec3(
      a + (b - a) * u.x + (c - a) * u.y + crossTerm * u.x * u.y,
      du * vec2(b - a + crossTerm * u.y, c - a + crossTerm * u.x)
    );
  }
`;

const WATER_UNIFORMS = /* glsl */ `
  uniform float uTime;
  uniform vec3 uDeep;
  uniform vec3 uShallow;
  uniform vec3 uFoam;
  varying vec2 vUv;
`;

const POOL_FRAGMENT = /* glsl */ `
  ${WATER_UNIFORMS}
  ${WATER_NOISE}
  uniform float uRadius;
  uniform vec2 uOutletA;
  uniform vec2 uOutletB;
  uniform sampler2D uEnvMap;
  uniform vec3 uSky;
  uniform float uReflection;
  uniform float uSpecular;
  uniform vec2 uStageYaw;
  varying vec3 vWorldPosition;

  void main() {
    // Evaluate the existing surface in its own frame so the ripple centres
    // follow the drain mouths when the landscape shares the camera orbit.
    mat2 worldToStage = mat2(uStageYaw.x, uStageYaw.y, -uStageYaw.y, uStageYaw.x);
    vec2 p = worldToStage * vWorldPosition.xz;
    float radius = length(p) / uRadius;
    vec2 toOutletA = p - uOutletA;
    vec2 toOutletB = p - uOutletB;
    float distanceA = length(toOutletA);
    float distanceB = length(toOutletB);
    float outletDistance = min(distanceA, distanceB);

    mat2 rotateChop = mat2(0.8, 0.6, -0.6, 0.8);
    vec3 swell = noiseGradient(p * 0.034 + uTime * vec2(-0.41, 0.24));
    vec3 chop = noiseGradient(rotateChop * p * vec2(0.12, 0.074) + uTime * vec2(0.67, 0.35));
    vec2 slope = swell.yz * 0.07 + transpose(rotateChop) * chop.yz * vec2(0.16, 0.10);
    float outlet = 1.0 - smoothstep(8.0, 75.0, outletDistance);
    vec2 radial = distanceA < distanceB ? toOutletA : toOutletB;
    float ripple = sin(outletDistance * 0.49 - uTime * 5.4 + 2.0 * swell.x);
    slope += 0.17 * outlet * ripple * radial / max(outletDistance, 1.0);

    vec3 normal = normalize(vec3(-slope.x, 1.0, -slope.y));
    // All current presets are orthographic. Their eye direction is constant
    // across the pond and is the world-space third row of the view matrix.
    vec3 eye = isOrthographic
      ? vec3(viewMatrix[0][2], viewMatrix[1][2], viewMatrix[2][2])
      : normalize(cameraPosition - vWorldPosition);
    eye.xz = worldToStage * eye.xz;
    float incidence = clamp(dot(normal, eye), 0.0, 1.0);
    float fresnel = 0.02 + 0.98 * pow(1.0 - incidence, 5.0);
    vec3 reflected = reflect(-eye, normal);
    vec3 sky = uSky * texture2D(uEnvMap, vec2(0.5, max(0.0, reflected.y))).r;
    float shallows = smoothstep(0.47, 1.0, radius + 0.044 * (swell.x - 0.5));
    vec3 color = mix(uDeep, uShallow, shallows) * (0.90 + 0.15 * swell.x);
    color = mix(color, sky, uReflection * (fresnel + 0.12));

    // The rear fill light grazes the pool from opposite the ISO view.
    vec3 light = normalize(vec3(-420.0, 260.0, -360.0));
    vec3 halfVector = normalize(light + eye);
    float highlight = pow(max(dot(normal, halfVector), 0.0), 64.0);
    float ribbon = 0.5 + 0.5 * sin(dot(p, vec2(0.012, -0.009)) + uTime * 0.82 + 1.8 * swell.x);
    color += uSky * uSpecular * highlight * smoothstep(0.25, 0.96, ribbon) * (0.3 + 0.7 * chop.x);

    float shore = smoothstep(0.95, 1.0, radius + 0.025 * swell.x);
    float foamMask = smoothstep(0.63, 0.84, chop.x * 0.72 + swell.x * 0.28);
    float foamAlpha = (0.44 * shore + 0.48 * outlet * (0.5 + 0.5 * ripple)) * foamMask;
    gl_FragColor = vec4(mix(color, uFoam, foamAlpha), 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

const FALL_FRAGMENT = /* glsl */ `
  ${WATER_UNIFORMS}
  ${WATER_NOISE}
  uniform float uPhase;

  void main() {
    float down = 1.0 - vUv.y;
    float lengthwise = down * (0.78 + 0.22 * down);
    // The strongly anisotropic lattices stretch each feature along the flow.
    float body = noiseGradient(vec2(vUv.x * 8.0, lengthwise * 3.2 - uTime * 2.8) + uPhase).x;
    float strands = noiseGradient(vec2(vUv.x * 27.0 + body * 1.2, lengthwise * 8.1 - uTime * 5.5) - uPhase).x;
    float flow = body * 0.57 + strands * 0.43;
    float breakup = smoothstep(0.5, 0.88, down);
    float edge = smoothstep(0.0, 0.035 + 0.09 * breakup, min(vUv.x, 1.0 - vUv.x) + 0.045 * (body - 0.5));
    float air = smoothstep(0.45, 0.86, flow);
    vec3 color = mix(uDeep, uShallow, 0.26 + 0.74 * flow);
    color = mix(color, uFoam, air * (0.32 + 0.6 * breakup));
    float alpha = mix(0.46, 0.88, smoothstep(0.0, 0.24, down));
    alpha *= edge * mix(1.0, 0.31 + 0.69 * air, breakup);
    gl_FragColor = vec4(color, alpha);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

const IMPACT_FRAGMENT = /* glsl */ `
  ${WATER_UNIFORMS}
  ${WATER_NOISE}
  uniform float uPhase;

  void main() {
    vec2 p = vUv * 2.0 - 1.0;
    float radius = length(p);
    float turbulence = noiseGradient(p * 8.4 + vec2(uPhase + uTime * 0.36, -uTime * 0.52)).x;
    float ripple = 0.5 + 0.5 * sin(radius * 24.0 - uTime * 7.0 + turbulence * 2.5);
    float foam = smoothstep(0.47, 0.77, turbulence * 0.71 + ripple * 0.29);
    float coverage = 1.0 - smoothstep(0.65, 1.0, radius + (0.5 - turbulence) * 0.2);
    vec3 water = mix(uDeep, uShallow, 0.48 + 0.30 * ripple);
    gl_FragColor = vec4(mix(water, uFoam, foam * 0.80), coverage * (0.74 + 0.21 * foam));
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

const SPRAY_VERTEX = /* glsl */ `
  uniform float uTime;
  attribute vec3 aVelocity;
  attribute vec3 aParticle;
  varying float vOpacity;

  void main() {
    float age = fract(uTime / aParticle.x + aParticle.y);
    float seconds = age * aParticle.x;
    vec3 p = position + seconds * aVelocity;
    p.y -= 0.5 * 140.0 * seconds * seconds;
    vOpacity = smoothstep(0.0, 0.12, age) * (1.0 - smoothstep(0.32, 1.0, age));
    vOpacity *= smoothstep(position.y - 2.0, position.y + 5.0, p.y);
    gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
    gl_PointSize = aParticle.z;
  }
`;

const SPRAY_FRAGMENT = /* glsl */ `
  uniform vec3 uFoam;
  varying float vOpacity;
  void main() {
    float softEdge = 1.0 - smoothstep(0.03, 0.25, dot(gl_PointCoord - 0.5, gl_PointCoord - 0.5));
    gl_FragColor = vec4(uFoam, 0.3 * softEdge * vOpacity);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

// Baked spawn attributes shared by both outlets in a single draw. The shader
// computes the trajectory and fade, so the CPU only advances the shared clock.
const SPRAY_COUNT_PER_FALL = 36;
const SPRAY = (() => {
  const position: number[] = [];
  const velocity: number[] = [];
  const particle: number[] = [];
  let seed = 1289;
  const sample = () => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  for (const direction of STREAM_DIRECTIONS) {
    for (let i = 0; i < SPRAY_COUNT_PER_FALL; i += 1) {
      const across = (sample() - 0.5) * 46;
      const spawnRadius = FALL_RADIUS + 1 + sample() * 9;
      const spread = (sample() - 0.5) * 80;
      const outward = 9 + sample() * 32;
      position.push(
        direction.x * spawnRadius + direction.y * across,
        IMPACT_Y + 1,
        direction.y * spawnRadius - direction.x * across,
      );
      velocity.push(
        direction.x * outward + direction.y * spread,
        37 + sample() * 42,
        direction.y * outward - direction.x * spread,
      );
      particle.push(0.6 + sample() * 0.6, sample(), 2 + sample() ** 2 * 4);
    }
  }
  return {
    position: new Float32Array(position),
    velocity: new Float32Array(velocity),
    particle: new Float32Array(particle),
  };
})();

export function StageWater({ theme, reducedMotion }: { theme: SceneTheme; reducedMotion: boolean }) {
  const invalidate = useThree((state) => state.invalidate);
  const [uTime] = useState(() => ({ value: 0 }));
  const water = theme.water;
  const uniforms = useMemo(() => {
    const common = {
      uTime,
      uDeep: { value: new THREE.Color(water.deep) },
      uShallow: { value: new THREE.Color(water.shallow) },
      uFoam: { value: new THREE.Color(water.foam) },
    };
    return {
      pond: {
        ...common,
        uRadius: { value: POOL_SURFACE_RADIUS },
        uOutletA: { value: POOL_OUTLETS[0] },
        uOutletB: { value: POOL_OUTLETS[1] },
        uEnvMap: { value: SKY_GRADIENT },
        uSky: { value: new THREE.Color(water.sky) },
        uReflection: { value: water.reflection },
        uSpecular: { value: water.specular },
        uStageYaw: { value: new THREE.Vector2(1, 0) },
      },
      cascades: DRAIN_ANGLES.map((angle) => ({ ...common, uPhase: { value: angle * 47 } })),
      spray: { uTime, uFoam: common.uFoam },
    };
  }, [uTime, water]);

  useEffect(() => {
    if (reducedMotion) return;
    let timer: number | null = null;
    let previous = performance.now();
    const tick = () => {
      const now = performance.now();
      uTime.value += Math.min((now - previous) / 1000, 0.1);
      previous = now;
      invalidate();
    };
    const syncVisibility = () => {
      if (document.visibilityState === "visible" && timer === null) {
        previous = performance.now();
        timer = window.setInterval(tick, 50);
      } else if (document.visibilityState !== "visible" && timer !== null) {
        window.clearInterval(timer);
        timer = null;
      }
    };
    syncVisibility();
    document.addEventListener("visibilitychange", syncVisibility);
    return () => {
      document.removeEventListener("visibilitychange", syncVisibility);
      if (timer !== null) window.clearInterval(timer);
    };
  }, [invalidate, reducedMotion, uTime]);

  return (
    <group>
      <mesh position={[0, POND_Y, 0]} rotation={[-Math.PI / 2, 0, 0]} onBeforeRender={function (this: THREE.Mesh) {
        const basis = this.matrixWorld.elements;
        uniforms.pond.uStageYaw.value.set(basis[0], -basis[2]);
      }}>
        <circleGeometry args={[POOL_SURFACE_RADIUS, 64]} />
        <shaderMaterial vertexShader={WATER_VERTEX} fragmentShader={POOL_FRAGMENT} uniforms={uniforms.pond} />
      </mesh>
      {DRAIN_ANGLES.map((angle, index) => {
        const { x, y: z } = STREAM_DIRECTIONS[index];
        return (
          <group key={angle}>
            <mesh position={[x * 435, POND_Y - 1, z * 435]} rotation={[0, angle, 0]}>
              <boxGeometry args={[42, 2.5, 254]} />
              <meshStandardMaterial color={water.shallow} roughness={0.25} />
            </mesh>
            <mesh position={[x * FALL_RADIUS, (POND_Y + PLINTH_BOTTOM_Y) / 2, z * FALL_RADIUS]} rotation={[0, angle, 0]}>
              <planeGeometry args={[53, FALL_HEIGHT]} />
              <shaderMaterial vertexShader={WATER_VERTEX} fragmentShader={FALL_FRAGMENT}
                uniforms={uniforms.cascades[index]} side={THREE.DoubleSide} forceSinglePass transparent depthWrite={false} />
            </mesh>
            <mesh position={[x * IMPACT_RADIUS, IMPACT_Y, z * IMPACT_RADIUS]} rotation={[-Math.PI / 2, 0, 0]}>
              <circleGeometry args={[IMPACT_POOL_RADIUS, 16]} />
              <shaderMaterial vertexShader={WATER_VERTEX} fragmentShader={IMPACT_FRAGMENT}
                uniforms={uniforms.cascades[index]} transparent depthWrite={false} />
            </mesh>
          </group>
        );
      })}
      {!reducedMotion && (
        <points frustumCulled={false}>
          <bufferGeometry>
            <bufferAttribute attach="attributes-position" args={[SPRAY.position, 3]} />
            <bufferAttribute attach="attributes-aVelocity" args={[SPRAY.velocity, 3]} />
            <bufferAttribute attach="attributes-aParticle" args={[SPRAY.particle, 3]} />
          </bufferGeometry>
          <shaderMaterial vertexShader={SPRAY_VERTEX} fragmentShader={SPRAY_FRAGMENT}
            uniforms={uniforms.spray} blending={THREE.AdditiveBlending} transparent depthWrite={false} />
        </points>
      )}
    </group>
  );
}
