import {
  Box3,
  Matrix4,
  Vector3,
  type Camera,
  type Mesh,
  type Object3D,
  type OrthographicCamera,
} from "three";

export const FRUSTUM_HEIGHT = 1200;
export const FIT_WIDTH = 0.88;
export const FIT_HEIGHT = 0.82;
const ISO_STAGE_WIDTH_FRACTION = 0.88;
const ISO_EDGE_LIMIT = 0.98;

/** Keep the aspect comparison away from a divide-by-zero on a collapsed box. */
const MIN_EXTENT = 1e-6;

/**
 * Rewrite an orthographic camera's frustum so that
 * `(right - left) / (top - bottom)` equals `viewWidth / viewHeight` exactly,
 * while the vertical extent stays pinned at FRUSTUM_HEIGHT.
 *
 * The vertical extent is the anchor, not the vertical extent *of the canvas*:
 * the rig deliberately keeps a constant vertical world-height and widens only
 * horizontally, so a wide canvas reveals more of the bench instead of shrinking
 * it. Whatever the horizontal half-width comes out as, the pair must share the
 * canvas aspect ratio or the image is stretched; that invariant is what this
 * helper exists to restore.
 *
 * Returns true when it changed the frustum, so callers can avoid re-uploading
 * an identical projection matrix.
 */
export function applyFrustumHeight(
  camera: OrthographicCamera,
  viewWidth: number,
  viewHeight: number,
): boolean {
  // The renderer reports fractional CSS sizes, so a collapsed or nonsensical box
  // must not be allowed to poison the projection with Infinity/NaN.
  if (!(viewWidth > 0) || !(viewHeight > 0)) return false;

  const halfHeight = FRUSTUM_HEIGHT / 2;
  const halfWidth = FRUSTUM_HEIGHT * (viewWidth / viewHeight) / 2;
  if (!Number.isFinite(halfWidth) || !Number.isFinite(halfHeight)) return false;

  const unchanged = camera.left === -halfWidth
    && camera.right === halfWidth
    && camera.bottom === -halfHeight
    && camera.top === halfHeight;
  if (unchanged) return false;

  camera.left = -halfWidth;
  camera.right = halfWidth;
  camera.bottom = -halfHeight;
  camera.top = halfHeight;
  camera.updateProjectionMatrix();
  return true;
}

/** Aspect ratio of the live projection, or null when it cannot be measured. */
export function measuredFrustumAspect(camera: OrthographicCamera): number | null {
  const width = camera.right - camera.left;
  const height = camera.top - camera.bottom;
  if (!Number.isFinite(width) || !Number.isFinite(height)) return null;
  if (Math.abs(height) < MIN_EXTENT || Math.abs(width) < MIN_EXTENT) return null;
  return width / height;
}

/** Use the same reference pose for preset and resize fits at every device angle. */
export function withNeutralStageRotation<T>(root: Object3D, fit: () => T): T {
  const rotatingGroups: { group: Object3D; yaw: number }[] = [];
  root.traverse((group) => {
    if (!group.userData.stageRotation || group.rotation.y === 0) return;
    rotatingGroups.push({ group, yaw: group.rotation.y });
    group.rotation.y = 0;
    group.updateWorldMatrix(true, true);
  });
  try {
    return fit();
  } finally {
    for (const { group, yaw } of rotatingGroups) {
      group.rotation.y = yaw;
      group.updateWorldMatrix(true, true);
    }
  }
}

function visitFitMeshes(root: Object3D, visit: (mesh: Mesh) => void): void {
  root.traverse((object) => {
    const mesh = object as Mesh;
    if (!mesh.isMesh) return;

    let excluded = false;
    let ancestor: Object3D | null = object;
    while (ancestor) {
      if (!ancestor.visible) return;
      if (ancestor.userData?.excludeFromFit) excluded = true;
      ancestor = ancestor.parent;
    }
    if (excluded && !object.userData?.includeInFit) return;

    visit(mesh);
  });
}

/** Collect visible mesh bounds, ignoring helpers excluded by this scene. */
export function collectSceneBounds(root: Object3D): Box3 {
  const bounds = new Box3();
  const scratch = new Box3();
  visitFitMeshes(root, (mesh) => {
    scratch.setFromObject(mesh);
    if (!scratch.isEmpty()) bounds.union(scratch);
  });
  return bounds;
}

/** Fit around the fixed stage centre, leaving clearance for the fitted geometry. */
export function computeIsoZoom(
  root: Object3D,
  camera: Camera,
  viewWidth: number,
  viewHeight: number,
  stageDiameter: number,
): number | null {
  if (!(viewWidth > 0) || !(viewHeight > 0)) return null;
  const frustumWidth = FRUSTUM_HEIGHT * viewWidth / viewHeight;
  const meshToCamera = new Matrix4();
  const point = new Vector3();
  let halfWidth = MIN_EXTENT;
  let halfHeight = MIN_EXTENT;
  root.updateMatrixWorld();
  // World-space boxes overestimate the diagonal extent of the circular stage.
  visitFitMeshes(root, (mesh) => {
    const positions = mesh.geometry.getAttribute("position");
    if (!positions) return;
    meshToCamera.multiplyMatrices(camera.matrixWorldInverse, mesh.matrixWorld);
    for (let index = 0; index < positions.count; index += 1) {
      point.fromBufferAttribute(positions, index).applyMatrix4(meshToCamera);
      halfWidth = Math.max(halfWidth, Math.abs(point.x));
      halfHeight = Math.max(halfHeight, Math.abs(point.y));
    }
  });
  return Math.min(
    frustumWidth * ISO_STAGE_WIDTH_FRACTION / stageDiameter,
    frustumWidth * ISO_EDGE_LIMIT / (2 * halfWidth),
    FRUSTUM_HEIGHT * ISO_EDGE_LIMIT / (2 * halfHeight),
  );
}

/** Fit the projected bounds rather than world axes: each preset has a different screen extent. */
export function computeFitZoom(
  root: Object3D,
  camera: Camera,
  viewWidth: number,
  viewHeight: number,
): number | null {
  const bounds = collectSceneBounds(root);
  if (bounds.isEmpty() || viewWidth <= 0 || viewHeight <= 0) return null;

  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const x of [bounds.min.x, bounds.max.x]) {
    for (const y of [bounds.min.y, bounds.max.y]) {
      for (const z of [bounds.min.z, bounds.max.z]) {
        const local = new Vector3(x, y, z).applyMatrix4(camera.matrixWorldInverse);
        minX = Math.min(minX, local.x);
        maxX = Math.max(maxX, local.x);
        minY = Math.min(minY, local.y);
        maxY = Math.max(maxY, local.y);
      }
    }
  }
  const aspect = viewWidth / viewHeight;
  return Math.min(
    FRUSTUM_HEIGHT * aspect * FIT_WIDTH / Math.max(maxX - minX, 1),
    FRUSTUM_HEIGHT * FIT_HEIGHT / Math.max(maxY - minY, 1),
  );
}
