export const maskColors = { black: 0, white: 255, gray: 128 } as const;
export const maxPhotoMasks = 20;
export const minMaskSize = 0.002;

export type PhotoMask = {
  // Center and size are normalized against the EXIF-oriented photo dimensions.
  x: number;
  y: number;
  width: number;
  height: number;
  angle: number;
  color: keyof typeof maskColors;
};
export type PhotoSize = { width: number; height: number };

export class InvalidPhotoMaskError extends Error {}

export function isPhotoMask(value: unknown): value is PhotoMask {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const mask = value as PhotoMask;
  const keys = ["x", "y", "width", "height", "angle", "color"];
  return Object.keys(mask).length === keys.length && keys.every((key) => Object.hasOwn(mask, key))
    && [mask.x, mask.y, mask.width, mask.height, mask.angle].every(Number.isFinite)
    && mask.x > 0 && mask.x < 1 && mask.y > 0 && mask.y < 1
    && mask.width >= minMaskSize && mask.width <= 1 && mask.height >= minMaskSize && mask.height <= 1
    && mask.angle >= -180 && mask.angle <= 180
    && typeof mask.color === "string" && Object.hasOwn(maskColors, mask.color);
}

export function maskGeometry(mask: PhotoMask, size: PhotoSize) {
  const x = mask.x * size.width;
  const y = mask.y * size.height;
  const halfWidth = mask.width * size.width / 2;
  const halfHeight = mask.height * size.height / 2;
  const radians = mask.angle * Math.PI / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  const extentX = Math.abs(cos) * halfWidth + Math.abs(sin) * halfHeight;
  const extentY = Math.abs(sin) * halfWidth + Math.abs(cos) * halfHeight;
  return { x, y, halfWidth, halfHeight, cos, sin, extentX, extentY };
}

export function maskFitsPhoto(mask: PhotoMask, size: PhotoSize) {
  const { x, y, extentX, extentY } = maskGeometry(mask, size);
  const epsilon = 1e-7;
  return x - extentX >= -epsilon && x + extentX <= size.width + epsilon
    && y - extentY >= -epsilon && y + extentY <= size.height + epsilon;
}

export function preparePhotoMasks(masks: readonly PhotoMask[], size: PhotoSize) {
  if (masks.length > maxPhotoMasks || masks.some((mask) => !isPhotoMask(mask) || !maskFitsPhoto(mask, size))) {
    throw new InvalidPhotoMaskError("Photo mask is outside the image or invalid.");
  }
  return masks.map((mask) => ({ ...maskGeometry(mask, size), fill: maskColors[mask.color] }));
}
