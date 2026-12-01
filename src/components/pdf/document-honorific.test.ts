import assert from "node:assert/strict";
import test from "node:test";
import { formatDocumentHonorific } from "./document-honorific";

test("PDF honorific formatter normalizes plain, prior, and repeated wrong suffixes", () => {
  for (const [input, honorific, expected] of [
    ["山田 太郎", "様", "山田 太郎 様"],
    [" 山田 太郎 様 ", "様", "山田 太郎 様"],
    ["山田 太郎 御中 様様", "様", "山田 太郎 様"],
    ["時計商事", "御中", "時計商事 御中"],
    ["時計商事 御中", "御中", "時計商事 御中"],
    ["時計商事 様 御中様", "御中", "時計商事 御中"],
  ] as const) {
    assert.equal(formatDocumentHonorific(input, honorific), expected);
  }
});

test("PDF honorific formatter keeps the specified blank display", () => {
  assert.equal(formatDocumentHonorific("  ", "様", "-"), "-");
  assert.equal(formatDocumentHonorific(undefined, "様", "-"), "-");
  assert.equal(formatDocumentHonorific("様 御中", "様", "-"), "-");
  assert.equal(formatDocumentHonorific("", "御中"), "御中");
  assert.equal(formatDocumentHonorific("", "様"), "様");
});
