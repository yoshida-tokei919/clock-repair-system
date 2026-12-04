import { requireAdminApi } from "@/lib/admin-api-auth";
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { loadOrderDemand, lockOrderRepairs, ORDER_EXCLUSION_HISTORY, sumOrderQuantities } from "@/lib/order-exclusion";
import { orderListInclude, toOrderListItem } from "@/lib/order-list-context";
import { canAllocateRepairParts, getPreapprovalPendingOrderTarget, reconcileRepairPartAllocations } from "@/lib/repair-part-allocation";
import {
  canApplyPartsOrderStatus,
  getRepairStatusFromActiveOrderStatuses,
  syncRepairStatusForOrderCoverage,
  type OrderRequestStatus,
} from "@/lib/repair-parts-status";

export async function GET(req: Request) {
  const unauthorized = await requireAdminApi();
  if (unauthorized) return unauthorized;
  const { searchParams } = new URL(req.url);
  const repairId = searchParams.get("repairId");
  const history = searchParams.get("history") === "excluded";
  const orders = await prisma.orderRequest.findMany({
    where: repairId
      ? { repairId: Number(repairId) }
      : { status: { in: history ? ORDER_EXCLUSION_HISTORY : ["pending", "ordered", "received"] } },
    include: orderListInclude,
    orderBy: history && !repairId ? { updatedAt: "desc" } : { createdAt: "asc" },
  });
  return NextResponse.json(orders.map(toOrderListItem));
}

export async function POST(req: Request) {
  const unauthorized = await requireAdminApi();
  if (unauthorized) return unauthorized;
  const { repairId, partsMasterId, quantity, totalRequiredQuantity } = await req.json();
  const normalizedRepairId = Number(repairId);
  const normalizedPartsMasterId = Number(partsMasterId);
  const requestedQuantity = quantity === undefined ? 1 : Number(quantity);
  const requiredQuantity = Number(totalRequiredQuantity);

  if (![normalizedRepairId, normalizedPartsMasterId, requestedQuantity].every(
    value => Number.isInteger(value) && value > 0 && value <= 2147483647)) {
    return NextResponse.json({ error: "repairId and partsMasterId are required" }, { status: 400 });
  }

  const result = await prisma.$transaction(async (tx) => {
    await lockOrderRepairs(tx, [normalizedRepairId]);
    const repair = await tx.repair.findUnique({
      where: { id: normalizedRepairId },
      select: { status: true, approvalStatus: true, partsAllocationLegacy: true, customer: { select: { type: true } } },
    });
    if (!repair) throw new Error("Repair not found");
    const canAllocate = canAllocateRepairParts({
      status: repair.status,
      approvalStatus: repair.approvalStatus,
      customerType: repair.customer.type,
    });

    const master = await tx.partsMaster.findUnique({ where: { id: normalizedPartsMasterId } });
    if (!master) throw new Error("partsMaster not found");

    // The UI sends a shortage target, not an increment. Repair save derives
    // existing preapproval pending quantities from persisted requirements.
    let pending = await tx.orderRequest.findFirst({
      where: { repairId: normalizedRepairId, partsMasterId: normalizedPartsMasterId, status: "pending" },
      select: { id: true, quantity: true },
    });
    const previousPending = pending;
    let created = false;
    let pendingTarget = requestedQuantity;
    const exclusion = await tx.orderRequest.findFirst({
      where: { repairId: normalizedRepairId, partsMasterId: normalizedPartsMasterId, status: { in: ORDER_EXCLUSION_HISTORY } },
      select: { id: true },
    });
    if (exclusion) {
      // A stale draft POST must never recreate an excluded or obsolete order.
      // Saving new demand first allows the normal quantity reconciliation to run.
      const demand = await loadOrderDemand(tx, normalizedRepairId, normalizedPartsMasterId);
      if (Number.isInteger(requiredQuantity) && requiredQuantity > demand.requiredQuantity) {
        return { error: "追加の部品数量を案件に保存してから発注状況を確認してください。" };
      }
      const shortage = canAllocate && !repair.partsAllocationLegacy ? demand.durableShortage : demand.shortageAfterStock;
      pendingTarget = Math.max(0, shortage - sumOrderQuantities(demand.excluded));
      if (!pending && pendingTarget === 0) {
        return { order: null, created: false, updated: false, excluded: demand.excluded.length > 0 };
      }
    } else if (!canAllocate) {
      if (!pending && (!Number.isInteger(requiredQuantity) || requiredQuantity <= 0)) {
        return { error: "必要数量を指定してください。" };
      }
      const ordered = pending ? [] : await tx.orderRequest.findMany({
        where: { repairId: normalizedRepairId, partsMasterId: normalizedPartsMasterId, status: "ordered" },
        select: { quantity: true },
      });
      pendingTarget = getPreapprovalPendingOrderTarget({
        pendingQuantity: pending?.quantity,
        totalRequiredQuantity: requiredQuantity,
        availableStock: master.stockQuantity,
        orderedQuantity: ordered.reduce((total, order) => total + Math.max(0, order.quantity), 0),
      });
      if (!pending && pendingTarget === 0) {
        return { order: null, created: false, updated: false };
      }
    }
    if (!pending) {
      created = true;
      pending = await tx.orderRequest.create({
        data: {
          repairId: normalizedRepairId,
          partsMasterId: normalizedPartsMasterId,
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
        select: { id: true, quantity: true },
      });
    }

    if (repair.partsAllocationLegacy && canAllocate) {
      // This remains a user-created legacy order. Keep the pre-Task166F
      // parts-status synchronization, but never derive allocation work from it.
      const activeOrders = await tx.orderRequest.findMany({
        where: { repairId: normalizedRepairId, status: { in: ["pending", "ordered", "received", "excluded"] } },
        select: { status: true },
      });
      const statuses = activeOrders.map(order => order.status as OrderRequestStatus);
      if (statuses.includes("excluded")) {
        await syncRepairStatusForOrderCoverage(tx, normalizedRepairId, repair);
      } else {
        const nextStatus = getRepairStatusFromActiveOrderStatuses(statuses);
        if (nextStatus && nextStatus !== repair.status && canApplyPartsOrderStatus(repair.status)) {
          await tx.repair.update({ where: { id: normalizedRepairId }, data: { status: nextStatus } });
        }
      }
    } else if (canAllocate) {
      await reconcileRepairPartAllocations(tx, normalizedRepairId);
    }
    const order = await tx.orderRequest.findUniqueOrThrow({
      where: { id: pending.id },
      include: {
        supplier: { select: { name: true } },
        repair: { select: { inquiryNumber: true, customer: { select: { name: true } } } },
        partsMaster: { select: { nameJp: true, nameEn: true, partRefs: true, cousinsNumber: true } },
      },
    });
    return {
      order,
      created,
      updated: !created && previousPending !== null &&
        (order.quantity !== previousPending.quantity || order.status !== "pending"),
    };
  });

  if ("error" in result) {
    return NextResponse.json({ error: result.error }, { status: 400 });
  }
  return NextResponse.json(result);
}
