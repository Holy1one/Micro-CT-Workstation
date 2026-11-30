/**
 * Read-only data contract for Three.js visualization.
 * The scene receives already-decided safety and motion state and cannot expose
 * commands back to the engine, which prevents a second control path.
 */

export type SceneThemeName = "light" | "dark";
export type ViewPreset = "iso" | "front" | "top";
export type ViewLock = "equipment" | "sample";
export type SceneFallbackReason = "webgl-unavailable" | "context-lost";

export interface SceneViewModel {
  dataState: "ready" | "scanning" | "paused" | "fault";
  angleDeg: number;
  feedbackId: string;
  feedbackValid: boolean;
  rotationDirection: -1 | 1;
  taskId: string;
  theme: SceneThemeName;
  beamOn: boolean;
  xrayLatched: boolean;
}

export interface SceneTheme {
  accent: string;
  beam: string;
  sceneLine: string;
  optics: string;
  textPrimary: string;
  panel: string;
  panelHeader: string;
  well: string;
  chassis: string;
  stageTable: string;
  stageWall: string;
  stageRock: string;
  stageGrass: string;
  stageStone: string;
  stageGlow: number;
  water: {
    deep: string;
    shallow: string;
    foam: string;
    sky: string;
    reflection: number;
    specular: number;
  };
  rayReady: number;
  rayScanning: number;
  rayPaused: number;
  rayFault: number;
}
