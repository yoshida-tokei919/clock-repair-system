import assert from "node:assert/strict";
import test from "node:test";
import { EstimateDocument, type EstimateDocumentProps } from "./EstimateDocument";

function texts(node: unknown): string[] {
  if (typeof node === "string") return [node];
  if (Array.isArray(node)) return node.flatMap(texts);
  if (node && typeof node === "object" && "props" in node) {
    return texts((node as { props: { children?: unknown } }).props.children);
  }
  return [];
}

test("browser estimate normalizes business recipient and end-user names", () => {
  const data: EstimateDocumentProps["data"] = {
    estimateNumber: "BE-001", date: "2026/12/02",
    customer: { name: "時計商事 様 御中御中", type: "business" },
    jobs: [
      { id: "1", inquiryNumber: "K-001", endUserName: "佐藤 花子 御中 様様", watch: { brand: "A", model: "M" }, items: [] },
      { id: "2", inquiryNumber: "K-002", endUserName: " ", watch: { brand: "A", model: "M" }, items: [] },
    ],
  };
  const output = texts(EstimateDocument({ data }));
  assert.ok(output.includes("時計商事 御中"));
  assert.ok(output.includes("佐藤 花子 様"));
  assert.ok(output.includes("-"));
});

test("browser estimate keeps the personal recipient suffix", () => {
  const output = texts(EstimateDocument({ data: {
    estimateNumber: "CE-001", date: "2026/12/02",
    customer: { name: "山田 太郎 御中 様", type: "individual" }, jobs: [],
  } }));
  assert.ok(output.includes("山田 太郎 様"));
});
