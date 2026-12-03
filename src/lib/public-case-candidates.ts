import type { Prisma } from "@prisma/client";

export type CandidateWorkGroup = "oh" | "battery" | "limited";
export type CandidateCustomerGroup = "b2b" | "b2c";

export function parseCandidateFilters(params: Record<string, string | string[] | undefined>) {
  const values = (key: string) => new Set(String(params[key] ?? "").split(","));
  const work = values("work");
  const customer = values("customer");
  const pageValue = Number(params.page);
  const partnerValue = Number(params.partner);
  return {
    work: (["oh", "battery", "limited"] as const).filter(value => work.has(value)),
    customer: (["b2b", "b2c"] as const).filter(value => customer.has(value)),
    partnerId: Number.isSafeInteger(partnerValue) && partnerValue > 0 ? partnerValue : null,
    order: params.order === "desc" ? "desc" as const : "asc" as const,
    page: Number.isSafeInteger(pageValue) && pageValue > 0 ? Math.min(pageValue, 10000) : 1,
  };
}

const internal = { repairWorkCategory: { is: { repairType: "INTERNAL" as const } } };
const overhaul: Prisma.RepairLineItemWhereInput = {
  lineType: "LABOR", AND: [internal, { OR: [
    { repairWorkAction: { is: { name: "overhaul" } } },
    { repairWorkAction: { is: { name: "exchange" } }, targetPartName: { is: { key: "movement" } } },
  ] }],
};
const battery: Prisma.RepairLineItemWhereInput = {
  lineType: "LABOR", AND: [internal, { repairWorkAction: { is: { name: "exchange" } } },
    { targetPartName: { is: { key: "battery" } } }],
};
const external = { repairWorkCategory: { is: { repairType: "EXTERNAL" as const } } };
const exchange = { repairWorkAction: { is: { name: "exchange" } } };
const limited: Prisma.RepairLineItemWhereInput = {
  lineType: "LABOR",
  repairWorkCategoryId: { not: null },
  OR: [
    { repairWorkAction: { is: { name: { notIn: ["", "inspection", "overhaul", "exchange"] } } } },
    { ...external, repairWorkAction: { is: { name: "overhaul" } } },
    { ...external, ...exchange, targetPartNameId: { not: null } },
    { ...internal, ...exchange, targetPartName: { is: { key: { notIn: ["movement", "battery"] } } } },
  ],
};
const unknown: Prisma.RepairLineItemWhereInput = {
  lineType: "LABOR",
  OR: [
    { repairWorkCategoryId: null },
    { repairWorkActionId: null },
    { repairWorkAction: { is: { name: "" } } },
    { ...exchange, targetPartNameId: null },
  ],
};

export function buildCandidateWhere(filters: ReturnType<typeof parseCandidateFilters>): Prisma.RepairWhereInput {
  const copy = "コピー";
  const and: Prisma.RepairWhereInput[] = [
    { status: "納品済み", photoPostingOptOut: false },
    { publicCases: { none: { sourceType: "WEB_APP", OR: [
      { b2bPublishStatus: "PUBLISHED" }, { b2cPublishStatus: "PUBLISHED" },
    ] } } },
    { NOT: { OR: [
      { watch: { is: { brand: { is: { name: { contains: copy } } } } } },
      { watch: { is: { brand: { is: { nameJp: { contains: copy } } } } } },
      { watch: { is: { model: { is: { name: { contains: copy } } } } } },
      { watch: { is: { model: { is: { nameJp: { contains: copy } } } } } },
      { watch: { is: { reference: { is: { name: { contains: copy } } } } } },
      { watch: { is: { caseReference: { is: { name: { contains: copy } } } } } },
      { watch: { is: { caliber: { is: { name: { contains: copy } } } } } },
      { movementCaliber: { is: { name: { contains: copy } } } },
      { baseMovementCaliber: { is: { name: { contains: copy } } } },
      { watch: { is: { modelNameInput: { contains: copy } } } },
      { repairLineItems: { some: { OR: [
        { itemNameSnapshot: { contains: copy } },
        { estimateDisplayNameSnapshot: { contains: copy } },
        { b2cDisplayNameSnapshot: { contains: copy } },
        { targetPartNameSnapshot: { contains: copy } },
        { actionNameSnapshot: { contains: copy } },
        { categoryNameSnapshot: { contains: copy } },
        { detailLabelSnapshot: { contains: copy } },
      ] } } },
      { publicCases: { some: { sourceType: "WEB_APP", OR: [
        { brandName: { contains: copy } }, { modelName: { contains: copy } },
        { workItems: { some: { OR: [{ normalizedWorkName: { contains: copy } }, { b2bDisplayName: { contains: copy } }, { b2cDisplayName: { contains: copy } }] } } },
        { partItems: { some: { displayName: { contains: copy } } } },
      ] } } },
    ] } },
  ];
  const customerGroups = filters.customer.length ? filters.customer : filters.partnerId ? ["b2b"] : [];
  if (customerGroups.length) and.push({ OR: customerGroups.map(group => ({
    customer: { is: group === "b2c"
      ? { type: "individual" }
      : { type: "business", ...(filters.partnerId ? { isPartner: true, id: filters.partnerId } : {}) } },
  })) });
  const groups: Prisma.RepairWhereInput[] = [];
  if (filters.work.includes("oh")) groups.push({ repairLineItems: { some: overhaul } });
  if (filters.work.includes("battery")) groups.push({ AND: [
    { repairLineItems: { some: battery } },
    { repairLineItems: { none: { OR: [overhaul, limited, unknown] } } },
  ] });
  if (filters.work.includes("limited")) groups.push({ AND: [
    { repairLineItems: { some: limited } }, { repairLineItems: { none: overhaul } },
  ] });
  if (groups.length) and.push({ OR: groups });
  return { AND: and };
}

export type CandidateLine = {
  lineType: "LABOR" | "PART";
  itemNameSnapshot: string;
  repairWorkCategory: { repairType: "INTERNAL" | "EXTERNAL" } | null;
  repairWorkAction: { name: string } | null;
  targetPartName: { key: string } | null;
};

export function classifyCandidate(lines: CandidateLine[]): { group: CandidateWorkGroup | null; ambiguous: boolean } {
  const works = lines.filter(line => line.lineType === "LABOR");
  const kind = (line: CandidateLine) => {
    const action = line.repairWorkAction?.name;
    if (!action || !line.repairWorkCategory) return "unknown";
    if (action === "inspection") return "test";
    if (line.repairWorkCategory.repairType === "INTERNAL") {
      if (action === "overhaul" || (action === "exchange" && line.targetPartName?.key === "movement")) return "oh";
      if (action === "exchange" && line.targetPartName?.key === "battery") return "battery";
    }
    if (action === "exchange" && !line.targetPartName) return "unknown";
    return "limited";
  };
  const kinds = works.map(kind);
  const ambiguous = !works.length || kinds.includes("unknown");
  if (kinds.includes("oh")) return { group: "oh", ambiguous };
  if (kinds.includes("battery") && kinds.every(value => value === "battery" || value === "test")) return { group: "battery", ambiguous };
  if (kinds.includes("limited")) return { group: "limited", ambiguous };
  return { group: null, ambiguous: true };
}
