import type { Prisma } from '@prisma/client'
import { APPROVAL_EVENT_PREFIX } from './repair-approval-audit'
import { resolveRepairPartsReadiness } from './repair-parts-readiness'

export type RepairPartsOrderStatus = 'pending' | 'ordered' | 'received'
export type OrderRequestStatus = RepairPartsOrderStatus | 'assigned' | 'excluded'

export function getRepairStatusFromOrderStatuses(
    statuses: RepairPartsOrderStatus[]
): '部品待ち(未注文)' | '部品待ち(注文済み)' | '部品入荷済み' | null {
    if (statuses.length === 0) return null
    if (statuses.includes('pending')) return '部品待ち(未注文)'
    if (statuses.includes('ordered')) return '部品待ち(注文済み)'
    return statuses.every(status => status === 'received') ? '部品入荷済み' : null
}

export function getRepairStatusFromActiveOrderStatuses(
    statuses: readonly OrderRequestStatus[]
): '部品待ち(未注文)' | '部品待ち(注文済み)' | '部品入荷済み' | null {
    return getRepairStatusFromOrderStatuses(
        statuses.filter((status): status is RepairPartsOrderStatus =>
            status === 'pending' || status === 'ordered' || status === 'received'
        )
    )
}

export function getRepairStatusAfterOrderAssignment(
    repairStatus: string | null | undefined,
    remainingOrderStatuses: readonly OrderRequestStatus[]
): '作業待ち' | null {
    return repairStatus === '部品入荷済み'
        && getRepairStatusFromActiveOrderStatuses(remainingOrderStatuses) === null
        ? '作業待ち'
        : null
}

const PARTS_FLOW_REPAIR_STATUSES = new Set([
    '部品待ち(未注文)',
    '部品待ち(注文済み)',
    '部品入荷済み',
])

export function getRepairStatusAfterPartsFlowCompletion(
    repairStatus: string | null | undefined,
    activeOrderStatuses: readonly OrderRequestStatus[]
): '作業待ち' | null {
    return !!repairStatus
        && PARTS_FLOW_REPAIR_STATUSES.has(repairStatus)
        && getRepairStatusFromActiveOrderStatuses(activeOrderStatuses) === null
        ? '作業待ち'
        : null
}

const PARTS_STATUS_ENABLED_REPAIR_STATUSES = new Set([
    '部品待ち(未注文)',
    '部品待ち(注文済み)',
    '部品入荷済み',
    '作業待ち',
    '作業中',
])

export function canApplyPartsOrderStatus(repairStatus: string | null | undefined): boolean {
    return !!repairStatus && PARTS_STATUS_ENABLED_REPAIR_STATUSES.has(repairStatus)
}

export async function addConfirmedRepairStatusLog(tx: Prisma.TransactionClient, repairId: number, status: string) {
    const latest = await tx.repairStatusLog.findFirst({
        where: { repairId, status: { not: { startsWith: APPROVAL_EVENT_PREFIX } } },
        orderBy: { id: 'desc' },
        select: { status: true },
    })
    if (latest?.status !== status) {
        await tx.repairStatusLog.create({ data: { repairId, status } })
    }
}

export async function loadRepairOrderCoverage(tx: Prisma.TransactionClient, repairId: number) {
    const [estimateItems, allocations, orders] = await Promise.all([
        tx.estimateItem.findMany({
            where: { estimate: { repairId }, type: 'part' },
            select: { type: true, partsMasterId: true, quantity: true },
        }),
        tx.repairPartAllocation.findMany({
            where: { repairId },
            select: { partsMasterId: true, quantity: true, state: true },
        }),
        tx.orderRequest.findMany({
            where: { repairId, status: { in: ['pending', 'ordered', 'received', 'assigned', 'excluded'] } },
            select: { id: true, repairId: true, status: true, partsMasterId: true, quantity: true,
                expectedArrivalDate: true, receivedAt: true },
        }),
    ])
    return { estimateItems, allocations, orders }
}

/** Recalculate parts status under the caller's repair lock, without touching inventory. */
export async function syncRepairStatusForOrderCoverage(
    tx: Prisma.TransactionClient,
    repairId: number,
    repair: { status: string; approvalStatus: string; partsAllocationLegacy: boolean },
    { statusBasis = repair.status, allowAdvanceFromApproval = false } = {},
) {
    if (repair.approvalStatus !== 'approved' || (!allowAdvanceFromApproval &&
        !PARTS_FLOW_REPAIR_STATUSES.has(statusBasis) && statusBasis !== '作業待ち')) return repair.status
    if (repair.status === '作業中') return repair.status

    const coverage = await loadRepairOrderCoverage(tx, repairId)
    const readiness = resolveRepairPartsReadiness({ repairId, partsAllocationLegacy: repair.partsAllocationLegacy, ...coverage })
    const { orders } = coverage
    const activeStatus = getRepairStatusFromOrderStatuses(orders.flatMap(order =>
        order.status === 'pending' || order.status === 'ordered' || order.status === 'received' ? [order.status] : [],
    ))
    const nextStatus = readiness.uncoveredQuantity > 0 ? '部品待ち(未注文)' :
        activeStatus ?? (readiness.isReady ? '作業待ち' : null)

    if (nextStatus && nextStatus !== repair.status) {
        await tx.repair.update({ where: { id: repairId }, data: { status: nextStatus } })
        await addConfirmedRepairStatusLog(tx, repairId, nextStatus)
    }
    return nextStatus ?? repair.status
}
