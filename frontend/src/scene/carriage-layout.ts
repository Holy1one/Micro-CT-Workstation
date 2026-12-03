type Track = {
  radius: number;
  innerRadius: number;
  outerRadius: number;
  railTopY: number;
  raceWidth: number;
};

export type CarriageSide = "source" | "camera";

export const RAIL_SEAMS = { count: 16, width: 1.7, height: 0.12, centerOffsetY: 0.05 } as const;
export const SLIDER_ARC_STEP = 0.012;
export const RACA_LOCK = { shaftRadius: 3, shaftLength: 10, wheelRadius: 8, wheelLength: 5, scaleY: 0.39, scaleZ: 0.3 } as const;
export const MJ60 = {
  boardLength: 120,
  boardDepth: 80,
  fixedPinX: -54,
  armPinDistance: 95,
  guideOffsets: [-25, 25],
  guideRadius: 4,
} as const;

const poses = {
  source: { topY: -1.5, boardThickness: 8, sliderHeight: 9, pivotInset: 6, armHalfWidth: 3.8, guideScaleY: 1 },
  camera: { topY: -42.8, boardThickness: 6, sliderHeight: 8, pivotInset: 2.6, armHalfWidth: 2.45, guideScaleY: 0.35 },
} as const;

export function carriageLayout(track: Track, side: CarriageSide) {
  const { topY, boardThickness, sliderHeight, pivotInset, armHalfWidth, guideScaleY } = poses[side];
  const sliderTopY = track.railTopY + sliderHeight;
  const lowerBoardTopY = sliderTopY + boardThickness;
  const upperBoardBottomY = topY - boardThickness;
  const lowerPinY = lowerBoardTopY + pivotInset;
  const upperPinY = upperBoardBottomY - pivotInset;
  const slidePinX = MJ60.fixedPinX + Math.sqrt(MJ60.armPinDistance ** 2 - (upperPinY - lowerPinY) ** 2);
  const races = [
    { id: "inner", inner: track.innerRadius, outer: track.innerRadius + track.raceWidth, insetInner: 1, insetOuter: 0.3 },
    { id: "outer", inner: track.outerRadius - track.raceWidth, outer: track.outerRadius, insetInner: 1.25, insetOuter: 1 },
  ] as const;

  const sliders = races.map(race => {
    const inner = race.inner + race.insetInner;
    const outer = race.outer - race.insetOuter;
    const radius = (inner + outer) / 2;
    const halfAngle = Math.asin(38 / radius);
    // Each carriage is centered on a seam and spans less than one seam interval.
    const reliefHalfAngle = Math.asin((RAIL_SEAMS.width / 2 + 0.25) / inner);
    return {
      race: race.id,
      inner,
      outer,
      radius,
      halfAngle,
      reliefHalfAngle,
      bottomY: track.railTopY,
      reliefY: track.railTopY + 0.25,
      topY: sliderTopY,
      lockCenterY: sliderTopY - 3.5,
    };
  });

  return {
    side,
    trackRadius: track.radius,
    sliders,
    boardThickness,
    lowerBoardBottomY: sliderTopY,
    lowerBoardTopY,
    upperBoardBottomY,
    topY,
    lowerPinY,
    upperPinY,
    slidePinX,
    armHalfWidth,
    guideScaleY,
  };
}
