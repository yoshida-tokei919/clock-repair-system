import sharp from "sharp";
import { preparePhotoMasks, type PhotoMask } from "./public-case-photo-masks";

export async function renderPublicCasePhoto(source: Uint8Array, masks: readonly PhotoMask[] = []) {
  const oriented = sharp(source, { limitInputPixels: 40_000_000, failOn: "warning" }).autoOrient();
  if (!masks.length) return oriented.webp({ quality: 92 }).toBuffer();

  const { autoOrient: size } = await oriented.metadata();
  const rectangles = preparePhotoMasks(masks, size);
  // Materialize the EXIF-oriented pixels before applying the rectangles.
  const { data, info } = await oriented.toColourspace("srgb").ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const { width, height, channels } = info;
  if (channels !== 4 || width !== size.width || height !== size.height) throw new Error("Unexpected photo pixel format.");
  for (const mask of rectangles) {
    const { x, y, halfWidth, halfHeight, cos, sin, extentX, extentY, fill } = mask;
    // Cover boundary pixels conservatively so that no source color blends through the edge.
    const edge = (Math.abs(cos) + Math.abs(sin)) / 2;
    const left = Math.max(0, Math.floor(x - extentX));
    const right = Math.min(width, Math.ceil(x + extentX));
    const top = Math.max(0, Math.floor(y - extentY));
    const bottom = Math.min(height, Math.ceil(y + extentY));
    for (let row = top; row < bottom; row++) {
      const dy = row + 0.5 - y;
      for (let column = left; column < right; column++) {
        const dx = column + 0.5 - x;
        if (Math.abs(dx * cos + dy * sin) > halfWidth + edge || Math.abs(dy * cos - dx * sin) > halfHeight + edge) continue;
        const offset = (row * width + column) * channels;
        data[offset] = fill;
        data[offset + 1] = fill;
        data[offset + 2] = fill;
        data[offset + 3] = 255;
      }
    }
  }
  // The raw input carries no source metadata or alternate image frames.
  return sharp(data, { raw: { width, height, channels } }).webp({ lossless: true }).toBuffer();
}
