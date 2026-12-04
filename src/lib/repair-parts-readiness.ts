type EstimatePart = { type: string; partsMasterId: number | null; quantity: number | null };
type Allocation = { partsMasterId: number; quantity: number | null; state: string };
type Order = {
  repairId: number | null;
  partsMasterId: number | null;
  quantity: number | null;
  status: string;
  expectedArrivalDate: Date | string | null;
  receivedAt: Date | string | null;
};

export type PartsReadiness = {
  state: "LEGACY_UNKNOWN" | "NOT_REQUIRED" | "READY" | "WAITING" | "WAITING_UNKNOWN";
  isReady: boolean | null;
  partsReadyDate: string | null;
  requiredPartCount: number;
  shortagePartCount: number;
  requiredQuantity: number;
  allocatedQuantity: number;
  waivedQuantity: number;
  uncoveredQuantity: number;
};

export function isIncomingPartOrder(status: string) {
  return status === "ordered" || status === "received";
}

function tokyoDate(value: Date | string | null): string | null {
  if (!value) return null;
  // PostgreSQL @db.Date is a calendar date represented by Prisma at UTC midnight.
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(date);
}

export function resolveRepairPartsReadiness(input: {
  repairId: number;
  partsAllocationLegacy: boolean;
  estimateItems: EstimatePart[];
  allocations: Allocation[];
  orders: Order[];
}): PartsReadiness {
  const required = new Map<number, number>();
  for (const item of input.estimateItems) {
    if (item.type !== "part" || item.partsMasterId === null) continue;
    const quantity = Math.max(0, item.quantity ?? 1);
    required.set(item.partsMasterId, (required.get(item.partsMasterId) ?? 0) + quantity);
  }
  const base = {
    partsReadyDate: null,
    requiredPartCount: required.size,
    shortagePartCount: 0,
    requiredQuantity: Array.from(required.values()).reduce((sum, quantity) => sum + quantity, 0),
    allocatedQuantity: 0,
    waivedQuantity: 0,
    uncoveredQuantity: 0,
  };
  const orders = input.orders.filter(order => order.repairId === input.repairId);
  const legacyUnknown = { ...base, state: "LEGACY_UNKNOWN", isReady: null } as const;
  if (input.partsAllocationLegacy && (
    !orders.some(order => order.status === "excluded" && order.partsMasterId !== null && (required.get(order.partsMasterId) ?? 0) > 0) ||
    input.estimateItems.some(item => item.type === "part" && item.partsMasterId === null && (item.quantity ?? 1) > 0) ||
    orders.some(order => (order.status === "pending" || isIncomingPartOrder(order.status) || order.status === "excluded") &&
      (order.partsMasterId === null || (required.get(order.partsMasterId) ?? 0) === 0))
  )) return legacyUnknown;
  if (base.requiredQuantity === 0) return { ...base, state: "NOT_REQUIRED", isReady: true };

  const allocated = new Map<number, number>();
  for (const row of input.allocations) {
    if (row.state !== "RESERVED" && row.state !== "CONSUMED") continue;
    allocated.set(row.partsMasterId, (allocated.get(row.partsMasterId) ?? 0) + Math.max(0, row.quantity ?? 0));
  }
  const shortageDates: string[] = [];
  let shortagePartCount = 0;
  let forecastKnown = true;
  let allocatedQuantity = 0;
  let waivedQuantity = 0;
  let uncoveredQuantity = 0;
  for (const [partId, quantity] of Array.from(required.entries())) {
    const reserved = Math.min(quantity, allocated.get(partId) ?? 0);
    allocatedQuantity += reserved;
    const partOrders = orders.filter(order => order.partsMasterId === partId);
    const sumStatus = (status: string) => partOrders.reduce((sum, order) =>
      sum + (order.status === status ? Math.max(0, order.quantity ?? 0) : 0), 0);
    // Legacy assigned rows can cover demand, but carry no physical allocation.
    const supplied = input.partsAllocationLegacy ? Math.max(reserved, sumStatus("assigned")) : reserved;
    const incomingQuantity = sumStatus("ordered") + sumStatus("received");
    const uncovered = Math.max(0, quantity - supplied - incomingQuantity);
    const waived = Math.min(uncovered, sumStatus("excluded"));
    waivedQuantity += waived;
    uncoveredQuantity += uncovered - waived;
    const shortage = Math.max(0, quantity - supplied - waived);
    if (shortage === 0) continue;
    shortagePartCount++;
    const supplies = partOrders
      .filter(order => isIncomingPartOrder(order.status))
      .map(order => ({
        quantity: Math.max(0, order.quantity ?? 0),
        date: order.status === "ordered" ? tokyoDate(order.expectedArrivalDate) : tokyoDate(order.receivedAt),
      }))
      .filter((supply): supply is { quantity: number; date: string } => supply.date !== null && supply.quantity > 0)
      .sort((a, b) => a.date.localeCompare(b.date));
    let incoming = 0;
    const coverage = supplies.find(supply => (incoming += supply.quantity) >= shortage);
    if (coverage) shortageDates.push(coverage.date);
    else forecastKnown = false;
  }
  if (input.partsAllocationLegacy && waivedQuantity === 0) return legacyUnknown;
  const coverage = { ...base, allocatedQuantity, waivedQuantity, uncoveredQuantity, shortagePartCount };
  if (shortagePartCount === 0) return { ...coverage, state: "READY", isReady: true };
  return {
    ...coverage,
    state: forecastKnown ? "WAITING" : "WAITING_UNKNOWN",
    isReady: false,
    partsReadyDate: forecastKnown ? shortageDates.sort().at(-1)! : null,
  };
}
