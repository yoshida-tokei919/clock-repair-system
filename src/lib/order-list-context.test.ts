import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { toOrderListItem } from "./order-list-context";

type Order = Parameters<typeof toOrderListItem>[0];
const named = (name: string) => ({ name });
const row = {
  partRefs: "PART-01",
  partsMaster: {
    category: "external", partType: null, partRefs: "MASTER-PART", watchRefs: "MASTER-WATCH",
    brand: named("Master Brand"), model: named("Master Model"),
    movementMaker: named("Master Movement"), caliber: { name: "Master Cal", brand: null },
    baseMaker: named("Master Base"), baseCaliber: { name: "Master Base Cal", brand: null },
  },
  repair: {
    id: 7, inquiryNumber: "T-007", customer: named("Customer"),
    movementMaker: named("Case Movement"), movementCaliber: { name: "Case Cal", brand: null },
    baseMovementMaker: null, baseMovementCaliber: null,
    watch: { brand: named("Watch Brand"), model: null, modelNameInput: "Intake Model",
      reference: named("WATCH-REF"), caseReference: named("CASE-REF"), caliber: null,
      baseCaliber: { name: "Watch Base Cal", brand: named("Watch Base Maker") } },
  },
} as unknown as Order;

test("external order context uses watch information and keeps part Ref separate", () => {
  const result = toOrderListItem(row);
  assert.equal(result.partType, "exterior");
  assert.deepEqual(result.context.map(field => field.value), ["Watch Brand", "Intake Model", "WATCH-REF", "CASE-REF"]);
  assert.equal(result.partRefs, "PART-01");
  assert.deepEqual(result.repair, { id: 7, inquiryNumber: "T-007", customer: named("Customer") });
});

test("internal context uses repair movement and registered watch caliber context", () => {
  const result = toOrderListItem({ ...row, partsMaster: { ...row.partsMaster!, partType: "interior", category: "generic" } });
  assert.equal(result.partType, "interior");
  assert.deepEqual(result.context.map(field => field.value), ["Case Movement", "Case Cal", "Watch Base Maker", "Watch Base Cal"]);
  assert.ok(result.context.every(field => !field.fromPartsMaster));
});

test("unlinked orders show labeled master fallbacks and unknown or contradictory types stay unclassified", () => {
  const result = toOrderListItem({ ...row, repair: null });
  assert.equal(result.repair, null);
  assert.deepEqual(result.context.map(({ value, fromPartsMaster }) => [value, fromPartsMaster]),
    [["Master Brand", true], ["Master Model", true], ["MASTER-WATCH", true], [null, false]]);
  assert.deepEqual(toOrderListItem({ ...row, partsMaster: null }).context, []);
  assert.deepEqual(toOrderListItem({ ...row, partsMaster: { ...row.partsMaster!, partType: "interior" } }).context, []);
});

test("order cards expose only linked repair navigation and separate history controls", () => {
  const page = readFileSync("src/app/(private)/(app)/orders/page.tsx", "utf8");
  assert.match(page, /order\.repair \? \([\s\S]+?href=\{`\/repairs\/\$\{order\.repair\.id\}`\}[\s\S]+?案件を開く/);
  assert.match(page, /order\.status === 'pending' && \(\s*<Checkbox/);
  assert.match(page, /checkedRows\.length.*'indeterminate'/);
  assert.match(page, /window\.confirm\(message\)/);
  assert.ok(page.includes("選択した部品を発注不要とし、部品の準備が完了したものとして扱います。"));
  assert.match(page, /除外履歴/);
  assert.match(page, /excluded: '発注不要'/);
  assert.match(page, /exclusion_restored: '復元済み'/);
  assert.match(page, /exclusion_resolved: '発注不要の適用終了'/);
  assert.match(page, /'\/api\/orders\?history=excluded'/);
  assert.match(page, /order\.status === 'excluded' && \(/);
  assert.match(page, /部品Ref:.*部品マスタ/);
  const form = readFileSync("src/components/repairs/RepairEntryForm.tsx", "utf8");
  assert.match(form, /return '発注不要'/);
  assert.match(form, /totalRequired - stock - ordered - excluded/);
});
