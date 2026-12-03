import assert from "node:assert/strict";
import test from "node:test";
import { buildCandidateWhere, classifyCandidate, parseCandidateFilters, type CandidateLine } from "./public-case-candidates";

const line = (action: string | null, part: string | null, area: "INTERNAL" | "EXTERNAL" = "INTERNAL"): CandidateLine => ({
  lineType: "LABOR", itemNameSnapshot: "作業", repairWorkCategory: { repairType: area },
  repairWorkAction: action ? { name: action } : null, targetPartName: part ? { key: part } : null,
});

// Evaluate the Prisma predicate subset used by the work filters without a database.
function matchesWhere(value: unknown, where: unknown): boolean {
  if (where === null || typeof where !== "object") return value === where;
  return Object.entries(where).every(([key, condition]) => {
    switch (key) {
      case "AND": return condition.every((clause: unknown) => matchesWhere(value, clause));
      case "OR": return condition.some((clause: unknown) => matchesWhere(value, clause));
      case "is": return value != null && matchesWhere(value, condition);
      case "some": return (value as unknown[]).some(row => matchesWhere(row, condition));
      case "none": return !(value as unknown[]).some(row => matchesWhere(row, condition));
      case "not": return !matchesWhere(value, condition);
      case "notIn": return !condition.includes(value);
      default: {
        assert.ok(value && typeof value === "object" && Object.hasOwn(value, key), key);
        return matchesWhere((value as Record<string, unknown>)[key], condition);
      }
    }
  });
}

test("canonical structured work takes OH priority and permits battery tests only", () => {
  assert.deepEqual(classifyCandidate([line("exchange", "movement"), line("exchange", "battery")]), { group: "oh", ambiguous: false });
  assert.deepEqual(classifyCandidate([line("exchange", "battery"), line("inspection", null)]), { group: "battery", ambiguous: false });
  assert.deepEqual(classifyCandidate([line("exchange", "battery"), line("repair", "crown", "EXTERNAL")]), { group: "limited", ambiguous: false });
  assert.deepEqual(classifyCandidate([line(null, null)]), { group: null, ambiguous: true });
  assert.deepEqual(classifyCandidate([]), { group: null, ambiguous: true });
});

test("work query and classification agree for incomplete and mixed labor lines", () => {
  const battery = line("exchange", "battery");
  const movement = line("exchange", "movement");
  const repair = line("repair", "crown", "EXTERNAL");
  const testWork = line("inspection", null);
  const missingCategory = { ...testWork, repairWorkCategory: null };
  const missingAction = line(null, null);
  const blankAction = { ...missingAction, repairWorkAction: { name: "" } };
  const missingTarget = line("exchange", null);
  const missingExternalTarget = line("exchange", null, "EXTERNAL");
  const partOnly = { ...missingTarget, lineType: "PART" } as const;
  const incomplete = [missingCategory, missingAction, blankAction, missingTarget, missingExternalTarget];
  const scenarios = [
    { lines: [], group: null, ambiguous: true },
    { lines: [testWork, partOnly], group: null, ambiguous: true },
    { lines: [battery, testWork, partOnly], group: "battery", ambiguous: false },
    { lines: [battery, repair, testWork], group: "limited", ambiguous: false },
    { lines: [movement, battery, repair], group: "oh", ambiguous: false },
    { lines: [line("overhaul", null)], group: "oh", ambiguous: false },
    { lines: [line("exchange", "crown")], group: "limited", ambiguous: false },
    { lines: [line("exchange", "battery", "EXTERNAL")], group: "limited", ambiguous: false },
    { lines: [line("overhaul", null, "EXTERNAL")], group: "limited", ambiguous: false },
    ...incomplete.flatMap(unknown => [
      { lines: [unknown], group: null, ambiguous: true },
      { lines: [battery, unknown], group: null, ambiguous: true },
      { lines: [battery, repair, unknown], group: "limited", ambiguous: true },
      { lines: [movement, unknown], group: "oh", ambiguous: true },
    ]),
  ];
  const groups = ["oh", "battery", "limited"] as const;
  for (const { lines, group, ambiguous } of scenarios) {
    const context = JSON.stringify(lines);
    assert.deepEqual(classifyCandidate(lines), { group, ambiguous }, context);
    const row = { repairLineItems: lines.map(line => ({
      ...line,
      repairWorkCategoryId: line.repairWorkCategory ? 1 : null,
      repairWorkActionId: line.repairWorkAction ? 1 : null,
      targetPartNameId: line.targetPartName ? "part" : null,
    })) };
    const matched = groups.filter(work => {
      const { AND } = buildCandidateWhere(parseCandidateFilters({ work }));
      assert.ok(Array.isArray(AND));
      return matchesWhere(row, AND.at(-1));
    });
    assert.deepEqual(matched, group ? [group] : [], context);
  }
});

test("a selected partner narrows only the B2B branch", () => {
  const business = { customer: { is: { type: "business", isPartner: true, id: 42 } } };
  const individual = { customer: { is: { type: "individual" } } };
  for (const [customer, expected] of [
    [undefined, [business]],
    ["b2b", [business]],
    ["b2c", [individual]],
    [["b2b", "b2c"], [business, individual]],
  ] as const) {
    const { AND } = buildCandidateWhere(parseCandidateFilters({
      customer: typeof customer === "string" || customer === undefined ? customer : [...customer],
      partner: "42",
    }));
    assert.ok(Array.isArray(AND));
    assert.deepEqual(AND.slice(3), [{ OR: expected }]);
  }
});

test("filter groups combine with AND, selections within each group with OR", () => {
  const filters = parseCandidateFilters({ work: ["oh", "battery"], customer: ["b2b", "b2c"], order: "desc", page: "3" });
  assert.deepEqual(filters.work, ["oh", "battery"]);
  assert.deepEqual(filters.customer, ["b2b", "b2c"]);
  assert.equal(filters.page, 3);
  const where = buildCandidateWhere(filters);
  assert.ok(Array.isArray(where.AND));
  const groups = where.AND as Array<{ OR?: unknown[] }>;
  assert.equal(groups.filter(group => group.OR?.length === 2).length, 2);
  assert.deepEqual(where.AND[0], { status: "納品済み", photoPostingOptOut: false });
  assert.match(JSON.stringify(where), /PUBLISHED/);
  assert.match(JSON.stringify(where), /コピー/);
  assert.equal(parseCandidateFilters({ page: "-1", partner: "x" }).page, 1);
  assert.equal(parseCandidateFilters({ page: "1" }).partnerId, null);
});
