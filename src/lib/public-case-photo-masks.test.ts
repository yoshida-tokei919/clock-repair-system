import assert from "node:assert/strict";
import test from "node:test";
import sharp from "sharp";
import { parseCaseEdit } from "./public-case-channels";
import { renderPublicCasePhoto } from "./public-case-photo-derivative";
import { maskFitsPhoto, maskGeometry, maxPhotoMasks, type PhotoMask } from "./public-case-photo-masks";

const black: PhotoMask = { x: 0.4, y: 0.5, width: 0.4, height: 0.16, angle: 35, color: "black" };

test("only bounded repair-photo masks are accepted as private draft inputs", () => {
  const parse = (masks: unknown, kind = "repair") => parseCaseEdit({
    channel: "b2c", action: "save", revision: null,
    content: {
      fields: { brand: "", model: "", modelRef: "", caseRef: "", caliber: "", title: "", body: "" },
      work: [], parts: [], mainPhoto: `${kind}:7`, photos: [{ kind, id: 7, confirmed: true, masks }],
    },
  });
  assert.deepEqual(parse([black]).content?.photos[0].masks, [black]);
  assert.equal(parse(undefined).content?.photos[0].masks, undefined);
  for (const masks of [null, {}, [null], [{ ...black, opacity: 0.5 }], [{ ...black, color: "red" }],
    [{ ...black, x: NaN }], [{ ...black, y: 0 }], [{ ...black, width: 0 }], [{ ...black, height: 1.1 }],
    [{ ...black, angle: Infinity }], [{ ...black, angle: 181 }], Array(maxPhotoMasks + 1).fill(black)]) {
    assert.throws(() => parse(masks), /マスク/);
  }
  assert.throws(() => parse([black], "saved"), /修理写真から/);
});

test("rotated non-square preview uses the same pixel center and extents as the derivative", async () => {
  const size = { width: 100, height: 50 };
  const geometry = maskGeometry(black, size);
  assert.equal(geometry.x, 40);
  assert.equal(geometry.y, 25);
  assert.equal(geometry.halfWidth, 20);
  assert.equal(geometry.halfHeight, 4);
  assert.ok(geometry.extentY > 14 && geometry.extentY < 16);
  const outside = { ...black, y: 0.08 };
  assert.equal(maskFitsPhoto(outside, size), false);

  const source = await sharp({ create: { ...size, channels: 4, background: { r: 120, g: 200, b: 30, alpha: 0.5 } } })
    .png().withMetadata().toBuffer();
  const original = Buffer.from(source);
  await assert.rejects(renderPublicCasePhoto(source, [outside]), /outside/);
  const result = await renderPublicCasePhoto(source, [
    black,
    { x: 0.4, y: 0.5, width: 0.06, height: 0.08, angle: 0, color: "gray" },
    { x: 0.8, y: 0.25, width: 0.12, height: 0.2, angle: -18, color: "white" },
  ]);
  const { data, info } = await sharp(result).raw().toBuffer({ resolveWithObject: true });
  const pixel = (x: number, y: number) => [...data.subarray((y * info.width + x) * 4, (y * info.width + x) * 4 + 4)];
  assert.deepEqual(pixel(53, 34), [0, 0, 0, 255]);
  assert.deepEqual(pixel(40, 25), [128, 128, 128, 255]);
  assert.deepEqual(pixel(80, 12), [255, 255, 255, 255]);
  assert.deepEqual(pixel(53, 25), [120, 200, 30, 128]);
  assert.deepEqual(source, original);
  const metadata = await sharp(result).metadata();
  assert.equal(metadata.format, "webp");
  assert.equal(metadata.exif, undefined);
  assert.equal(metadata.icc, undefined);
});

test("EXIF rotations and reflections are applied before normalized masks", async () => {
  for (const orientation of [2, 6]) {
    const source = await sharp({ create: { width: 64, height: 32, channels: 3, background: "red" } })
      .composite([{ left: 4, top: 4, input: { create: { width: 12, height: 12, channels: 3, background: "blue" } } }])
      .jpeg({ quality: 100 }).withMetadata({ orientation }).toBuffer();
    const original = Buffer.from(source);
    const mask = { ...black, x: orientation === 2 ? 0.86 : 0.7, y: orientation === 2 ? 0.3 : 0.14,
      width: 0.22, height: 0.22, angle: 0 };
    const result = await renderPublicCasePhoto(source, [mask]);
    const { data, info } = await sharp(result).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    assert.deepEqual([info.width, info.height], orientation === 2 ? [64, 32] : [32, 64]);
    const pixel = (x: number, y: number) => [...data.subarray((y * info.width + x) * 4, (y * info.width + x) * 4 + 4)];
    assert.deepEqual(pixel(Math.floor(mask.x * info.width), Math.floor(mask.y * info.height)), [0, 0, 0, 255]);
    assert.ok(pixel(3, 3)[0] > 240);
    assert.equal((await sharp(result).metadata()).orientation, undefined);
    assert.deepEqual(source, original);
  }
});
