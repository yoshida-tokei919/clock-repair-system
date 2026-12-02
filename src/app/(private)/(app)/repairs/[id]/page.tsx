import { prisma } from "@/lib/prisma";
import { notFound } from "next/navigation";
import { RepairEntryForm } from "@/components/repairs/RepairEntryForm";
import { EstimateOptionsPanel } from "@/components/repairs/EstimateOptionsPanel";
import { RepairSchedulePanel } from "@/components/repairs/RepairSchedulePanel";
import { RepairWorkTimerPanel } from "@/components/repairs/RepairWorkTimerPanel";
import { RepairPlanningPanel } from "@/components/repairs/RepairPlanningPanel";
import { PhysicalTagPanel } from "@/components/repairs/PhysicalTagPanel";
import { RepairPrepaymentPanel } from "@/components/repairs/RepairPrepaymentPanel";
import { recommendZoneForRepair } from "@/lib/storage-zone-repair";
import { compareStorageZone, STORAGE_COMPARISON_LABELS } from "@/lib/storage-zone-recommendation";
import { isApprovalAuditStatus } from "@/lib/repair-approval-audit";

export const dynamic = "force-dynamic";

export default async function RepairDetailPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ tab?: string; conversation?: string; messageId?: string }> }) {
    const repairId = parseInt((await params).id);
    const query = await searchParams;
    if (isNaN(repairId)) return notFound();

    const repair = await prisma.repair.findUnique({
        where: { id: repairId },
        include: {
            _count: { select: { scheduleSegments: true } },
            customer: true,
            movementMaker: true,
            movementCaliber: true,
            baseMovementMaker: true,
            baseMovementCaliber: true,
            watch: {
                include: {
                    brand: true,
                    model: true,
                    caliber: true,
                    reference: true,
                    caseReference: true
                }
            },
            estimate: {
                include: {
                    items: {
                        orderBy: { id: "asc" },
                        include: {
                            partsMaster: {
                                select: {
                                    partType: true,
                                    standardPartNameId: true,
                                    grade: true,
                                    notes1: true,
                                    notes2: true,
                                    partRefs: true,
                                    cousinsNumber: true,
                                    stockQuantity: true,
                                    latestCostYen: true,
                                    supplier: { select: { name: true } }
                                }
                            }
                        }
                    }
                }
            },
            repairLineItems: {
                orderBy: { id: "asc" },
                select: {
                    id: true,
                    lineType: true,
                    itemNameSnapshot: true,
                    estimateDisplayNameSnapshot: true,
                    partsMasterId: true,
                    repairWorkCategoryId: true,
                    repairWorkCategory: { select: { repairType: true } },
                    repairWorkActionId: true,
                    targetPartNameId: true,
                    b2cDisplayNameSnapshot: true,
                    gradeNameSnapshot: true,
                    detailLabelSnapshot: true,
                    categoryNameSnapshot: true,
                    targetPartNameSnapshot: true,
                    actionNameSnapshot: true,
                }
            },
            orderRequests: {
                select: { id: true, repairId: true, partsMasterId: true, quantity: true, status: true, expectedArrivalDate: true, receivedAt: true }
            },
            planningState: { select: { blocked: true, blockReason: true } },
            partAllocations: { select: { partsMasterId: true, quantity: true, state: true } },
            photos: true,
            logs: {
                where: { AND: [
                    { status: { not: { startsWith: "EVENT:PRE_RETURN_ESTIMATE:" } } },
                    { status: { not: { startsWith: "EVENT:RETURN_ESTIMATE_BIND:" } } },
                ] },
                orderBy: { id: 'asc' },
                select: { status: true, changedAt: true }
            },
            customerMessages: {
                orderBy: { createdAt: 'desc' },
                select: { id: true, body: true, createdAt: true, readAt: true }
            },
            // 書類タブ用：発行済み帳票への参照
            estimateDocument: {
                select: { id: true, estimateNumber: true }
            },
            deliveryNote: {
                select: { id: true, slipNumber: true }
            },
            invoice: {
                select: { id: true, invoiceNumber: true }
            },
            warranty: {
                select: { id: true, warrantyNumber: true }
            }
        }
    });

    if (!repair) return notFound();

    const [prepayments, activeTagAssignment, activeLocationAssignment, locationNodes, publicCase] = await Promise.all([
        prisma.payment.findMany({
            where: { repairId: repair.id, kind: "REPAIR_PREPAYMENT" },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            select: {
                id: true, amount: true, purpose: true, status: true,
                provider: true, method: true, createdAt: true, paidAt: true,
                refunds: { select: { id: true, amount: true, status: true, reason: true } },
                allocations: { select: { allocatedAmount: true, releases: { select: { amount: true } } } },
            },
        }),

        prisma.physicalTagAssignment.findFirst({
            where: { repairId: repair.id, releasedAt: null },
            select: {
                physicalTag: { select: { id: true, shortCode: true, qrToken: true, nfcUid: true } },
            },
        }),

        prisma.storageLocationAssignment.findFirst({
            where: { repairId: repair.id, releasedAt: null },
            select: {
                storageLocationId: true,
                assignedAt: true,
                storageLocation: {
                    select: { name: true, shortCode: true, locationType: true },
                },
            },
        }),
        prisma.storageLocation.findMany({
            select: { id: true, name: true, locationType: true, parentId: true, isActive: true },
        }),
        prisma.publicCase.findUnique({
            where: {
                sourceType_sourceRepairId: {
                    sourceType: "WEB_APP",
                    sourceRepairId: String(repair.id),
                },
            },
            select: { id: true },
        }),
    ]);
    const zoneRecommendation = recommendZoneForRepair(repair);
    const zoneComparison = compareStorageZone(
        zoneRecommendation,
        activeLocationAssignment?.storageLocationId ?? null,
        new Map(locationNodes.map(location => [location.id, location])),
    );

    // RepairEntryForm のステータスバーは日本語ステータス名をキーにして日付を読む。
    const statusLog: Record<string, string> = {};
    repair.logs.forEach(log => {
        if (isApprovalAuditStatus(log.status)) return;
        // 同一ステータスが複数ある場合は最新を使用
        statusLog[log.status] = log.changedAt.toLocaleDateString("ja-JP", { timeZone: "Asia/Tokyo" });
    });

    // JSON.parse(JSON.stringify(...)) で Date オブジェクトを文字列化してクライアントへ渡す
    const laborRepairLineItems = repair.repairLineItems.filter((item) => item.lineType === "LABOR");
    const partRepairLineItems = repair.repairLineItems.filter((item) => item.lineType === "PART");
    let laborLineIndex = 0;
    let partLineIndex = 0;
    const estimateItemsWithStructuredFields = repair.estimate?.items.map((item) => {
        const partRepairLineItem = item.type === "part" ? partRepairLineItems[partLineIndex++] : null;
        const repairLineItem = item.type === "labor"
            ? laborRepairLineItems[laborLineIndex++]
            : null;
        if (!repairLineItem) {
            return {
                ...item,
                repairLineItemId: partRepairLineItem?.partsMasterId === item.partsMasterId
                    ? partRepairLineItem.id : null,
                repairWorkCategoryId: null,
                repairWorkActionId: null,
                targetPartNameId: null,
            };
        }

        return {
            ...item,
            repairWorkCategoryId: repairLineItem.repairWorkCategoryId,
            sourceAreaSnapshot: repairLineItem.repairWorkCategory?.repairType === 'EXTERNAL'
                ? 'external'
                : repairLineItem.repairWorkCategory?.repairType === 'INTERNAL'
                    ? 'internal' : item.sourceAreaSnapshot,
            repairWorkActionId: repairLineItem.repairWorkActionId,
            targetPartNameId: repairLineItem.targetPartNameId,
            b2cDisplayNameSnapshot: repairLineItem.b2cDisplayNameSnapshot ?? item.b2cDisplayNameSnapshot,
            gradeNameSnapshot: repairLineItem.gradeNameSnapshot ?? item.gradeNameSnapshot,
            detailLabelSnapshot: repairLineItem.detailLabelSnapshot ?? item.detailLabelSnapshot,
            categoryNameSnapshot: repairLineItem.categoryNameSnapshot ?? item.categoryNameSnapshot,
            targetPartNameSnapshot: repairLineItem.targetPartNameSnapshot ?? item.targetPartNameSnapshot,
            actionNameSnapshot: repairLineItem.actionNameSnapshot ?? item.actionNameSnapshot,
        };
    });

    const initialData = JSON.parse(JSON.stringify({
        ...repair,
        estimate: repair.estimate
            ? { ...repair.estimate, items: estimateItemsWithStructuredFields }
            : null,
        statusLog,
        // 帳票情報をフラットに渡す
        issuedEstimate: repair.estimateDocument
            ? { id: repair.estimateDocument.id, number: repair.estimateDocument.estimateNumber }
            : null,
        issuedDelivery: repair.deliveryNote
            ? { id: repair.deliveryNote.id, number: repair.deliveryNote.slipNumber }
            : null,
        issuedInvoice: repair.invoice
            ? { id: repair.invoice.id, number: repair.invoice.invoiceNumber }
            : null,
        issuedWarranty: repair.warranty
            ? { id: repair.warranty.id, number: repair.warranty.warrantyNumber }
            : null,
        publicCaseId: publicCase?.id ?? null,
    }));

    return (
        <div className="bg-zinc-100 min-h-screen">
            <RepairEntryForm
                mode="view"
                initialData={initialData}
                initialTab={query.tab === "work" || query.tab === "photo" || query.tab === "document" || query.tab === "line" ? query.tab : "main"}
                initialConversation={query.conversation === "comments" ? "comments" : "line"}
                focusMessageId={/^\d+$/.test(query.messageId ?? "") ? Number(query.messageId) : undefined}
                detailPanels={{
                    tagSummary: activeTagAssignment?.physicalTag.shortCode ?? "未登録",
                    storageSummary: activeLocationAssignment?.storageLocation.name ?? "未登録",
                    storageAlert: zoneComparison.comparison === "MISMATCH" ? STORAGE_COMPARISON_LABELS[zoneComparison.comparison] : undefined,
                    attentionLabels: [
                        ...(repair.planningState?.blocked ? [repair.planningState.blockReason === "WAITING_PARTS" ? "部品待ち" : "作業中断中"] : []),
                        ...(prepayments.some(payment => payment.status === "PENDING") ? ["前受金未入金"] : []),
                    ],
                    work: (
                        <>
                            <RepairSchedulePanel
                repairId={repair.id}
                scheduledDate={repair.scheduledDate?.toISOString() ?? null}
                estimatedWorkMinutes={repair.estimatedWorkMinutes}
                deliveryDateExpected={repair.deliveryDateExpected?.toISOString() ?? null}
                scheduleLocked={repair.scheduleLocked}
                hasScheduleSegments={repair._count.scheduleSegments > 0}
                priorityScore={repair.priorityScore}
            />
            <RepairPlanningPanel repairId={repair.id} />
            <PhysicalTagPanel
                repairId={repair.id}
                inquiryNumber={repair.inquiryNumber}
                customerType={repair.customer.type === "business" ? "business" : "individual"}
                customerName={repair.customer.name}
                companyName={repair.customer.companyName}
                endUserName={repair.endUserName}
                partnerRef={repair.partnerRef}
                brand={repair.watch.brand.nameJp || repair.watch.brand.name}
                model={repair.watch.model?.nameJp || repair.watch.modelNameInput || ""}
                reference={repair.watch.reference?.name || ""}
                caseReference={repair.watch.caseReference?.name || ""}
                serialNumber={repair.watch.serialNumber}
                movementCaliber={repair.movementCaliber?.name ?? null}
                watchCaliber={repair.watch.caliber?.name ?? null}
                receptionDate={repair.receptionDate?.toLocaleDateString("ja-JP", { timeZone: "Asia/Tokyo" }) ?? null}
                initialTag={activeTagAssignment ? {
                    physicalTagId: activeTagAssignment.physicalTag.id,
                    shortCode: activeTagAssignment.physicalTag.shortCode,
                    qrToken: activeTagAssignment.physicalTag.qrToken,
                    nfcUid: activeTagAssignment.physicalTag.nfcUid,
                } : null}
            />
            <section className="mx-8 mt-4 rounded-lg border bg-white p-4" aria-label="現在の保管場所">
                <h2 className="font-semibold">現在の保管場所</h2>
                {activeLocationAssignment ? (
                    <div className="mt-2 text-sm text-gray-700">
                        <p className="font-medium text-gray-900">{activeLocationAssignment.storageLocation.name}</p>
                        <p>管理コード: {activeLocationAssignment.storageLocation.shortCode ?? "未設定"}</p>
                        <p>種別: {activeLocationAssignment.storageLocation.locationType}</p>
                        <p>割当日時: {activeLocationAssignment.assignedAt.toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" })}</p>
                    </div>
                ) : <p className="mt-2 text-sm text-gray-700">保管場所未登録</p>}
                <div className="mt-3 space-y-1 border-t pt-3 text-sm text-gray-700">
                    <p>所属ゾーン: {zoneComparison.currentZone ?? (activeLocationAssignment ? "不明（階層・ゾーン要確認）" : "なし")}</p>
                    <p>推奨ゾーン: {zoneRecommendation.recommendedZone ?? "なし"}</p>
                    <p>許容ゾーン: {zoneRecommendation.allowedZones.join("、") || "なし"}</p>
                    <p>判定: <span className={zoneComparison.comparison === "MISMATCH" ? "font-semibold text-red-700" : ""}>{STORAGE_COMPARISON_LABELS[zoneComparison.comparison]}</span></p>
                    <p>根拠: {zoneRecommendation.reason}</p>
                    {zoneRecommendation.attention.length > 0 && <p className="text-amber-800">要確認: {zoneRecommendation.attention.join(" ")}</p>}
                </div>
            </section>
            <RepairWorkTimerPanel repairId={repair.id} laborLines={laborRepairLineItems.map(item => ({
                id: item.id,
                itemNameSnapshot: item.itemNameSnapshot,
                estimateDisplayNameSnapshot: item.estimateDisplayNameSnapshot,
            }))} />
                        </>
                    ),
                    prepayments: <RepairPrepaymentPanel repairId={repair.id} isBusiness={repair.customer.type === "business"} payments={prepayments} />,
                    estimateOptions: <EstimateOptionsPanel repairId={repair.id} />,
                }}
            />
        </div>
    );
}
