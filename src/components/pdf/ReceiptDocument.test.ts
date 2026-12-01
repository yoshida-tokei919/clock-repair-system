import assert from "node:assert/strict";
import test from "node:test";
import { ReceiptDocument } from "./ReceiptDocument";

function texts(node: unknown): string[] {
  if (typeof node === "string") return [node];
  if (Array.isArray(node)) return node.flatMap(texts);
  if (node && typeof node === "object" && "props" in node) {
    return texts((node as { props: { children?: unknown } }).props.children);
  }
  return [];
}

test("receipt keeps personal recipient behavior with one sama", () => {
  for (const [name, expected] of [
    ["山田 太郎", "山田 太郎 様"],
    ["山田 太郎 様", "山田 太郎 様"],
    ["山田 太郎 御中 様様", "山田 太郎 様"],
    [" ", "様"],
  ]) {
    const output = texts(ReceiptDocument({ data: { date: "2026/12/02", customerName: name, amount: 1000, proviso: "修理代" } }));
    assert.ok(output.includes(expected));
  }
});
