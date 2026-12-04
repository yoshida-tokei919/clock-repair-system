import type { Prisma } from "@prisma/client";
import { getLegacyAssignedCoverage, isCancelledForOrderExclusion, isClosedForOrderExclusion, loadOrderDemand, ORDER_EXCLUSION_HISTORY, retainExcludedQuantity, sumOrderQuantities } from "@/lib/order-exclusion";
import { isIncomingPartOrder } from "@/lib/repair-parts-readiness";
import {
    addConfirmedRepairStatusLog,
    canApplyPartsOrderStatus,
    getRepairStatusAfterPartsFlowCompletion,
    getRepairStatusFromActiveOrderStatuses,
    syncRepairStatusForOrderCoverage,
    type OrderRequestStatus,
    type RepairPartsOrderStatus,
} from "@/lib/repair-parts-status";

export { addConfirmedRepairStatusLog } from "@/lib/repair-parts-status";

const ACTIVE_ORDER_STATUSES = ["pending", "ordered", "received"] as const;

type AllocationState = "RESERVED" | "CONSUMED" | "RELEASED";
type AllocationRow = { partsMasterId: number; quantity: number; state: AllocationState };
const PRE_ALLOCATION_REPAIR_STATUSES = new Set(["受付", "見積中", "承認待ち"]);

export type AllocationPlanInput = {
    requiredQuantity: number;
    reservedQuantity: number;
    availableStock: number;
};

export type AllocationPlan = {
    reserveQuantity: number;
    releaseQuantity: number;
    nextReservedQuantity: number;
    orderShortage: number;
};

export class RepairPartAssignmentError extends Error {
    constructor(message = "案件へ割当できません。利用可能在庫が不足しています。") {
        super(message);
        this.name = "RepairPartAssignmentError";
    }
}

/**
 * Estimate editing must not reserve physical stock before a repair enters its
 * parts/work flow. Individual customers additionally require the actual
 * customer approval; the approval endpoint opts in explicitly inside its
 * transaction.
 */
export function canAllocateRepairParts({
    status,
    approvalStatus,
    customerType,
    allowAdvanceFromApproval = false,
}: {
    status: string;
    approvalStatus: string | null;
    customerType: string;
    allowAdvanceFromApproval?: boolean;
}): boolean {
    if (allowAdvanceFromApproval) return true;
    // A terminal return must release reservations even if approval is pending.
    if (status === "修理不可返却" || status === "キャンセル返却") return true;
    if (customerType === "individual" && approvalStatus !== "approved") return false;
    return !PRE_ALLOCATION_REPAIR_STATUSES.has(status);
}

/** Legacy repairs have no trustworthy allocation ledger and must not be reconciled. */
export function shouldReconcileRepairPartAllocations(partsAllocationLegacy: boolean): boolean {
    return !partsAllocationLegacy;
}

/** Only assignment transfers physical stock into a repair reservation. */
export function shouldAllocateForOrderStatus(status: string): boolean {
    return status === "assigned";
}

/** A physical receipt reaches stock exactly once, for both legacy and new repairs. */
export function shouldReceiveOrderIntoStock(previousStatus: string, nextStatus: string): boolean {
    return previousStatus !== "received" && nextStatus === "received";
}

/**
 * The quantity a received order must be able to reserve when it is assigned.
 * Existing reservations cover the same repair/part first, so repeat handling
 * never consumes stock twice.
 */
export function getRequiredAllocationForReceivedOrder({
    requiredQuantity,
    alreadyAllocatedQuantity,
    receivedOrderQuantity,
}: {
    requiredQuantity: number;
    alreadyAllocatedQuantity: number;
    receivedOrderQuantity: number;
}): number {
    return Math.min(
        Math.max(0, receivedOrderQuantity),
        Math.max(0, requiredQuantity - alreadyAllocatedQuantity),
    );
}

/** Pure, per-part allocation calculation. stockQuantity is always unreserved stock. */
export function getRepairPartAllocationPlan({
    requiredQuantity,
    reservedQuantity,
    availableStock,
}: AllocationPlanInput): AllocationPlan {
    const required = Math.max(0, requiredQuantity);
    const reserved = Math.max(0, reservedQuantity);
    const stock = Math.max(0, availableStock);

    if (required < reserved) {
        const releaseQuantity = reserved - required;
        return {
            reserveQuantity: 0,
            releaseQuantity,
            nextReservedQuantity: required,
            orderShortage: 0,
        };
    }

    const additionalRequired = required - reserved;
    const reserveQuantity = Math.min(additionalRequired, stock);
    const nextReservedQuantity = reserved + reserveQuantity;
    return {
        reserveQuantity,
        releaseQuantity: 0,
        nextReservedQuantity,
        orderShortage: required - nextReservedQuantity,
    };
}

/** A pending order is a shortage target, never an increment on every save. */
export function getPendingOrderTarget({
    requiredQuantity,
    allocatedQuantity,
    availableStock,
    incomingQuantity,
}: {
    requiredQuantity: number;
    allocatedQuantity: number;
    availableStock: number;
    incomingQuantity: number;
}): number {
    return Math.max(0, requiredQuantity - allocatedQuantity - availableStock - incomingQuantity);
}

/** A retry cannot replace a pending quantity already synchronized by Repair save. */
export function getPreapprovalPendingOrderTarget({
    pendingQuantity,
    totalRequiredQuantity,
    availableStock,
    orderedQuantity,
}: {
    pendingQuantity?: number;
    totalRequiredQuantity: number;
    availableStock: number;
    orderedQuantity: number;
}): number {
    return pendingQuantity ?? getPendingOrderTarget({
        requiredQuantity: totalRequiredQuantity,
        allocatedQuantity: 0,
        availableStock,
        incomingQuantity: orderedQuantity,
    });
}

/** Before allocation is allowed, synchronize only parts already requested or explicitly selected. */
export async function syncExistingPendingRepairOrders(
    tx: Prisma.TransactionClient,
    repairId: number,
    explicitlyRequestedPartIds: readonly number[] = [],
    { legacy = false, closeExclusions = false } = {},
) {
    const trackedOrders = await tx.orderRequest.findMany({
        where: { repairId, status: { in: ["pending", ...ORDER_EXCLUSION_HISTORY] } },
        select: { id: true, partsMasterId: true, status: true, quantity: true },
        orderBy: { id: "asc" },
    });
    const excluded = trackedOrders.filter(order => order.status === "excluded");
    const previouslyExcluded = trackedOrders.filter(order => ORDER_EXCLUSION_HISTORY.includes(order.status));
    const partIds = new Set<number>(explicitlyRequestedPartIds);
    for (const order of legacy ? previouslyExcluded : trackedOrders) {
        if (order.partsMasterId !== null) partIds.add(order.partsMasterId);
    }
    if (!partIds.size) return false;

    const [estimateItems, activeOrders, allocations] = await Promise.all([
        tx.estimateItem.findMany({
            where: { estimate: { repairId }, type: "part", partsMasterId: { not: null } },
            select: { partsMasterId: true, quantity: true },
        }),
        tx.orderRequest.findMany({
            where: { repairId, status: previouslyExcluded.length
                ? { in: legacy ? ["ordered", "received", "assigned"] : ["ordered", "received"] }
                : legacy ? { in: ["ordered", "assigned"] } : "ordered" },
            select: { partsMasterId: true, quantity: true, status: true },
        }),
        tx.repairPartAllocation.findMany({
            where: { repairId },
            select: { partsMasterId: true, quantity: true, state: true },
        }),
    ]);

    for (const partsMasterId of Array.from(partIds)) {
        const pendingOrders = trackedOrders.filter(order => order.partsMasterId === partsMasterId && order.status === "pending");
        const partExclusions = excluded.filter(order => order.partsMasterId === partsMasterId);
        const hadExclusion = previouslyExcluded.some(order => order.partsMasterId === partsMasterId);
        const requiredQuantity = estimateItems
            .filter(item => item.partsMasterId === partsMasterId)
            .reduce((total, item) => total + Math.max(0, item.quantity ?? 1), 0);
        const orderedQuantity = activeOrders
            .filter(order => order.partsMasterId === partsMasterId && order.status === "ordered")
            .reduce((total, order) => total + Math.max(0, order.quantity), 0);
        const receivedQuantity = hadExclusion ? sumOrderQuantities(activeOrders.filter(order =>
            order.partsMasterId === partsMasterId && order.status === "received")) : 0;
        const allocatedQuantity = allocations
            .filter(row => row.partsMasterId === partsMasterId && (row.state === "RESERVED" || row.state === "CONSUMED"))
            .reduce((total, row) => total + row.quantity, 0);
        const legacyCoverage = legacy ? getLegacyAssignedCoverage(allocatedQuantity,
            sumOrderQuantities(activeOrders.filter(order => order.partsMasterId === partsMasterId && order.status === "assigned"))) : 0;
        const durableShortage = closeExclusions && hadExclusion ? 0 : getPendingOrderTarget({
            requiredQuantity,
            allocatedQuantity: allocatedQuantity + legacyCoverage,
            availableStock: 0,
            incomingQuantity: orderedQuantity + receivedQuantity,
        });
        const waived = await retainExcludedQuantity(tx, partExclusions, durableShortage);
        const master = durableShortage > 0 ? await tx.partsMaster.findUnique({
            where: { id: partsMasterId },
            select: { stockQuantity: true, nameJp: true, nameEn: true, partRefs: true, cousinsNumber: true, supplierId: true },
        }) : null;
        const target = Math.max(0, durableShortage - waived -
            Math.max(0, (master?.stockQuantity ?? 0) - legacyCoverage - receivedQuantity));
        const [pending, ...duplicates] = pendingOrders;
        for (const duplicate of duplicates) {
            await tx.orderRequest.update({ where: { id: duplicate.id }, data: { status: "cancelled" } });
        }
        if (pending) {
            await tx.orderRequest.update({
                where: { id: pending.id },
                data: target > 0 ? { quantity: target } : { status: "cancelled" },
            });
            continue;
        }
        if (target === 0) continue;
        if (!master) throw new Error("partsMaster not found");
        await tx.orderRequest.create({
            data: {
                repairId,
                partsMasterId,
                quantity: target,
                partNameJp: master.nameJp,
                partNameEn: master.nameEn,
                partRefs: master.partRefs,
                cousinsNumber: master.cousinsNumber,
                supplierId: master.supplierId,
                searchWordJp: master.nameJp,
                searchWordEn: master.nameEn,
                status: "pending",
            },
        });
    }
    return previouslyExcluded.length > 0 && !closeExclusions;
}

type ReconcileOptions = {
    /** Requested UI status. It is normalized against the actual allocation/order state. */
    requestedStatus?: string | null;
    /** Customer approval may enter the parts/work flow, but estimating/approval states otherwise remain unchanged. */
    allowAdvanceFromApproval?: boolean;
    /** Parts that must be reservable outside protected order coverage; used by received -> assigned. */
    requiredAllocationPartsMasterIds?: readonly number[];
};

export type ReconcileResult = {
    status: string;
    activeOrderStatuses: RepairPartsOrderStatus[];
    allRequiredPartsAllocated: boolean;
    skippedForLegacy: boolean;
};

export async function assertReceivedOrderCanBeAssigned(
    tx: Prisma.TransactionClient,
    input: { repairId: number; partsMasterId: number; quantity: number },
) {
    const demand = await loadOrderDemand(tx, input.repairId, input.partsMasterId);
    if (demand.stockQuantity === null) throw new RepairPartAssignmentError("案件へ割当できません。対象部品が見つかりません。");
    const waived = Math.min(sumOrderQuantities(demand.excluded), demand.durableShortage);
    const requiredForThisAssignment = getRequiredAllocationForReceivedOrder({
        requiredQuantity: demand.requiredQuantity - waived,
        alreadyAllocatedQuantity: demand.allocatedQuantity,
        receivedOrderQuantity: input.quantity,
    });

    if (demand.stockQuantity < requiredForThisAssignment) {
        throw new RepairPartAssignmentError();
    }
}

/**
 * Reconciles the durable per-repair allocation ledger with the current part
 * estimate. This is intentionally the only place that reserves/releases
 * PartsMaster stock or creates/adjusts repair-specific pending orders.
 */
export async function reconcileRepairPartAllocations(
    tx: Prisma.TransactionClient,
    repairId: number,
    options: ReconcileOptions = {},
): Promise<ReconcileResult> {
    const repair = await tx.repair.findUnique({
        where: { id: repairId },
        select: { status: true, approvalStatus: true, partsAllocationLegacy: true, customer: { select: { type: true } } },
    });
    if (!repair) throw new Error("Repair not found");

    if (!shouldReconcileRepairPartAllocations(repair.partsAllocationLegacy)) {
        const statusBasis = options.requestedStatus ?? repair.status;
        const hasExclusionHistory = await syncExistingPendingRepairOrders(tx, repairId, [], {
            legacy: true, closeExclusions: isCancelledForOrderExclusion(statusBasis),
        });
        const status = hasExclusionHistory
            ? await syncRepairStatusForOrderCoverage(tx, repairId, repair, { statusBasis, allowAdvanceFromApproval: options.allowAdvanceFromApproval })
            : repair.status;
        return {
            status,
            activeOrderStatuses: [],
            allRequiredPartsAllocated: false,
            skippedForLegacy: true,
        };
    }

    if (!canAllocateRepairParts({
        status: options.requestedStatus ?? repair.status,
        approvalStatus: repair.approvalStatus,
        customerType: repair.customer.type,
        allowAdvanceFromApproval: options.allowAdvanceFromApproval,
    })) {
        await syncExistingPendingRepairOrders(tx, repairId, [], {
            closeExclusions: isCancelledForOrderExclusion(options.requestedStatus ?? repair.status),
        });
        const activeOrders = await tx.orderRequest.findMany({
            where: { repairId, status: { in: [...ACTIVE_ORDER_STATUSES] } },
            select: { status: true },
        });
        return {
            status: repair.status,
            activeOrderStatuses: activeOrders.map(order => order.status as RepairPartsOrderStatus),
            allRequiredPartsAllocated: false,
            skippedForLegacy: false,
        };
    }

    const estimateItems = await tx.estimateItem.findMany({
        where: { estimate: { repairId }, type: "part", partsMasterId: { not: null } },
        select: { partsMasterId: true, quantity: true },
    });
    const requiredByPart = new Map<number, number>();
    for (const item of estimateItems) {
        if (!item.partsMasterId) continue;
        requiredByPart.set(
            item.partsMasterId,
            (requiredByPart.get(item.partsMasterId) ?? 0) + Math.max(0, item.quantity ?? 1),
        );
    }

    const allocations = await tx.repairPartAllocation.findMany({
        where: { repairId },
        select: { partsMasterId: true, quantity: true, state: true },
    }) as AllocationRow[];
    const allocationByPart = new Map(allocations.map(row => [row.partsMasterId, row]));
    const masterByPart = new Map<number, {
        nameJp: string; nameEn: string | null; partRefs: string | null;
        cousinsNumber: string | null; supplierId: number | null;
    }>();
    const partIds = new Set<number>([
        ...Array.from(requiredByPart.keys()),
        ...allocations.map(row => row.partsMasterId),
    ]);

    const statusBasis = options.requestedStatus ?? repair.status;
    const cancelExclusions = isCancelledForOrderExclusion(statusBasis);
    const orders = await tx.orderRequest.findMany({
        where: { repairId, status: { in: [
            ...ACTIVE_ORDER_STATUSES, ...(cancelExclusions ? ORDER_EXCLUSION_HISTORY : ["excluded"]),
        ] } },
        select: { id: true, partsMasterId: true, quantity: true, status: true },
    });
    for (const order of orders) {
        if (order.status === "excluded" && order.partsMasterId !== null) partIds.add(order.partsMasterId);
    }
    const physicalDemandByPart = new Map<number, { required: number; incoming: number }>();
    const closePending = isClosedForOrderExclusion(statusBasis);
    const strictlyRequiredPartIds = new Set(options.requiredAllocationPartsMasterIds ?? []);
    let hasWaivedDemand = false;
    for (const partsMasterId of Array.from(partIds)) {
        const requiredQuantity = requiredByPart.get(partsMasterId) ?? 0;
        const current = allocationByPart.get(partsMasterId);
        const allocated = current?.state === "CONSUMED" || current?.state === "RESERVED" ? current.quantity : 0;
        const partOrders = orders.filter(order => order.partsMasterId === partsMasterId);
        const exclusions = partOrders.filter(order => order.status === "excluded");
        const cancellingWaivedPart = cancelExclusions && partOrders.some(order => ORDER_EXCLUSION_HISTORY.includes(order.status));
        const incoming = sumOrderQuantities(partOrders.filter(order =>
            order.status === "ordered" || (exclusions.length > 0 && isIncomingPartOrder(order.status))));
        const waiverCapacity = Math.max(0, requiredQuantity - allocated - incoming);
        const waived = Math.min(waiverCapacity, sumOrderQuantities(exclusions));
        hasWaivedDemand ||= waived > 0;
        await retainExcludedQuantity(tx, exclusions, cancellingWaivedPart ? 0 : waived);
        const physicalRequired = requiredQuantity - waived;
        physicalDemandByPart.set(partsMasterId, { required: physicalRequired, incoming });

        // CONSUMED is historical and must not be silently released by an edit.
        if (current?.state === "CONSUMED") {
            if (physicalRequired !== current.quantity) {
                throw new Error("Consumed repair part allocations cannot be changed");
            }
            continue;
        }
        const reservedQuantity = current?.state === "RESERVED" ? current.quantity : 0;
        const master = await tx.partsMaster.findUnique({
            where: { id: partsMasterId },
            select: { stockQuantity: true, nameJp: true, nameEn: true, partRefs: true, cousinsNumber: true, supplierId: true },
        });
        if (!master) continue;
        masterByPart.set(partsMasterId, master);

        const plan = getRepairPartAllocationPlan({
            requiredQuantity: physicalRequired,
            reservedQuantity,
            // Keep active orders and the waiver covering disjoint quantities.
            // Cancellation retires coverage without creating a new reservation.
            availableStock: cancellingWaivedPart ? 0 : waived > 0
                ? Math.min(master.stockQuantity, Math.max(0, physicalRequired - reservedQuantity - incoming))
                : master.stockQuantity,
        });

        const remainingUncovered = plan.orderShortage - (waived > 0 ? incoming : 0);
        if (strictlyRequiredPartIds.has(partsMasterId) && remainingUncovered > 0) {
            throw new RepairPartAssignmentError();
        }

        if (plan.releaseQuantity > 0) {
            await tx.partsMaster.update({
                where: { id: partsMasterId },
                data: { stockQuantity: { increment: plan.releaseQuantity } },
            });
        } else if (plan.reserveQuantity > 0) {
            const stockUpdate = await tx.partsMaster.updateMany({
                where: { id: partsMasterId, stockQuantity: { gte: plan.reserveQuantity } },
                data: { stockQuantity: { decrement: plan.reserveQuantity } },
            });
            if (stockUpdate.count !== 1) {
                if (strictlyRequiredPartIds.has(partsMasterId)) {
                    throw new RepairPartAssignmentError();
                }
                throw new Error("Parts master stock changed while reserving repair allocation");
            }
        }

        if (requiredQuantity === 0 && current?.state === "RESERVED") {
            await tx.repairPartAllocation.update({
                where: { repairId_partsMasterId: { repairId, partsMasterId } },
                data: { quantity: 0, state: "RELEASED", releasedAt: new Date() },
            });
            allocationByPart.set(partsMasterId, { partsMasterId, quantity: 0, state: "RELEASED" });
        } else if (physicalRequired > 0 && ((!cancellingWaivedPart && waived === 0) ||
            plan.reserveQuantity > 0 || plan.releaseQuantity > 0)) {
            await tx.repairPartAllocation.upsert({
                where: { repairId_partsMasterId: { repairId, partsMasterId } },
                create: {
                    repairId,
                    partsMasterId,
                    quantity: plan.nextReservedQuantity,
                    state: "RESERVED",
                },
                update: {
                    quantity: plan.nextReservedQuantity,
                    state: "RESERVED",
                    releasedAt: null,
                },
            });
            allocationByPart.set(partsMasterId, { partsMasterId, quantity: plan.nextReservedQuantity, state: "RESERVED" });
        }
    }

    let allRequiredPartsAllocated = true;
    let hasUncoveredDemand = false;
    for (const [partsMasterId, demand] of physicalDemandByPart) {
        const allocation = allocationByPart.get(partsMasterId);
        const allocatedQuantity = allocation?.state === "RESERVED" || allocation?.state === "CONSUMED"
            ? allocation.quantity
            : 0;
        const partOrders = orders.filter(order => order.partsMasterId === partsMasterId);
        const pending = partOrders.find(order => order.status === "pending");
        const pendingTarget = closePending && partOrders.some(order => ORDER_EXCLUSION_HISTORY.includes(order.status))
            ? 0 : Math.max(0, demand.required - allocatedQuantity - demand.incoming);
        if (allocatedQuantity < (requiredByPart.get(partsMasterId) ?? 0)) allRequiredPartsAllocated = false;
        if (pendingTarget > 0) hasUncoveredDemand = true;

        if (pending) {
            if (pendingTarget > 0) {
                await tx.orderRequest.update({ where: { id: pending.id }, data: { quantity: pendingTarget } });
            } else {
                await tx.orderRequest.update({ where: { id: pending.id }, data: { status: "cancelled" } });
            }
        } else if (pendingTarget > 0) {
            const master = masterByPart.get(partsMasterId);
            if (master) {
                await tx.orderRequest.create({
                    data: {
                        repairId,
                        partsMasterId,
                        quantity: pendingTarget,
                        partNameJp: master.nameJp,
                        partNameEn: master.nameEn,
                        partRefs: master.partRefs,
                        cousinsNumber: master.cousinsNumber,
                        supplierId: master.supplierId,
                        searchWordJp: master.nameJp,
                        searchWordEn: master.nameEn,
                        status: "pending",
                    },
                });
            }
        }
    }

    const activeOrders = await tx.orderRequest.findMany({
        where: { repairId, status: { in: [...ACTIVE_ORDER_STATUSES] } },
        select: { status: true },
    });
    const activeOrderStatuses = activeOrders.map(order => order.status as RepairPartsOrderStatus);
    const activeStatus = hasUncoveredDemand ? "部品待ち(未注文)" : getRepairStatusFromActiveOrderStatuses(activeOrderStatuses);
    allRequiredPartsAllocated &&= activeOrderStatuses.length === 0;

    let nextStatus = statusBasis;
    if (activeStatus && canApplyPartsOrderStatus(statusBasis)) {
        nextStatus = activeStatus;
    } else if (!hasWaivedDemand || repair.approvalStatus === "approved") {
        nextStatus = options.allowAdvanceFromApproval
            ? activeStatus ?? "作業待ち"
            : getRepairStatusAfterPartsFlowCompletion(statusBasis, activeOrderStatuses) ?? statusBasis;
    }

    if (nextStatus !== repair.status) {
        await tx.repair.update({ where: { id: repairId }, data: { status: nextStatus } });
        await addConfirmedRepairStatusLog(tx, repairId, nextStatus);
    }

    return { status: nextStatus, activeOrderStatuses, allRequiredPartsAllocated, skippedForLegacy: false };
}

/**
 * Synchronize only the parts status from active orders. Receiving a part is a
 * physical-stock event; it must not reserve stock for a repair until assigned.
 */
export async function syncRepairPartsStatusFromActiveOrders(
    tx: Prisma.TransactionClient,
    repairId: number,
) {
    const repair = await tx.repair.findUnique({
        where: { id: repairId },
        select: { status: true, approvalStatus: true, partsAllocationLegacy: true, customer: { select: { type: true } } },
    });
    if (!repair) throw new Error("Repair not found");

    if (!shouldReconcileRepairPartAllocations(repair.partsAllocationLegacy)) {
        return [];
    }

    if (!canAllocateRepairParts({
        status: repair.status,
        approvalStatus: repair.approvalStatus,
        customerType: repair.customer.type,
    })) {
        return [];
    }

    const activeOrders = await tx.orderRequest.findMany({
        where: { repairId, status: { in: [...ACTIVE_ORDER_STATUSES, "excluded"] } },
        select: { status: true },
    });
    const activeOrderStatuses = activeOrders.map(order => order.status as OrderRequestStatus);
    if (activeOrderStatuses.includes("excluded")) {
        await syncRepairStatusForOrderCoverage(tx, repairId, repair);
        return activeOrderStatuses;
    }
    const nextStatus = getRepairStatusFromActiveOrderStatuses(activeOrderStatuses);

    if (nextStatus && nextStatus !== repair.status && canApplyPartsOrderStatus(repair.status)) {
        await tx.repair.update({ where: { id: repairId }, data: { status: nextStatus } });
        await addConfirmedRepairStatusLog(tx, repairId, nextStatus);
    }

    return activeOrderStatuses;
}
