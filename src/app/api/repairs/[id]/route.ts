import { getAdminApiIdentity } from "@/lib/admin-api-auth";

import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { findOrCreateCaliber, findOrCreateWatchReference, resolveBrand } from "@/lib/master-normalize";
import { resolveRepairMovementMaker } from "@/lib/repair-movement-maker";
import { createOrUpdatePartsMaster } from "@/lib/parts-master";
import { normalizeQuantityUnit } from "@/lib/quantity-unit";
import { mergeWatchRefs, resolvePatchCaseRef, resolvePatchProductRef } from "@/lib/parts-master-compatibility";
import { parseTimepieceType, TimepieceTypeError } from "@/lib/timepiece-type";
import { getRepairPartType, isExistingRepairPartLink, RepairPartValidationError, validateRepairPartItem } from "@/lib/repair-part-validation";
import { estimateItemSnapshots } from "@/lib/estimate-item-snapshots";
import { buildEstimateContactText, getGeneratedSectionText, isTargetEstimateCustomer, replaceOrRemoveGeneratedSection, TARGET_COMPANY_NAME_PART } from "@/lib/estimate-option-contact-text";
import { lockEstimateOptions } from "@/lib/estimate-options";
import { syncPricingRulesFromRepairLineItems } from "@/lib/pricing-rules";
import { calculateTaxableAmounts, effectivePricingTaxMode, repairPartBasePrice, sumCustomerLines } from "@/lib/pricing-tax";
import {
    estimateItemsLikeToRepairLineItemInputs,
    replaceRepairLineItems,
} from "@/lib/repair-line-items";
import {
    normalizePhotoSharing,
    newPhotoSharing,
    repairPhotoCategory,
    repairPhotoStage,
    repairPhotoStageFromStatus,
} from "@/lib/repair-photo-sharing";
import { enforceRepairPhotoPostingOptOut } from "@/lib/repair-photo-posting-opt-out";
import { getRepairStatusTransition } from "@/lib/repair-status-transition";
import { matchesExpectedEstimateItemIds } from "@/lib/repair-estimate-save-guard";
import { assertGenericRepairPatchAllowed, assertManualRepairStatusTransition, assertRepairStatus, correctManualStatusDate, ManualStatusValidationError, parseManualDate, persistManualRepairStatus } from "@/lib/repair-manual-status";

function normalizeCustomerType(value?: string | null): "business" | "individual" | null {
    if (value === "business") return "business";
    if (value === "individual") return "individual";
    return null;
}

function requireCustomerType(value?: string | null): "business" | "individual" {
    const customerType = normalizeCustomerType(value);
    if (!customerType) {
        throw new Error("customer.type must be business or individual.");
    }
    return customerType;
}

export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
    const admin = await getAdminApiIdentity();
    if (!admin) return NextResponse.json({ error: "認証が必要です。" }, { status: 401 });
    try {
        const id = parseInt((await params).id);
        const body = await req.json();

        // Repair updates can include estimate and parts-master synchronization.
        // Keep the interactive transaction open long enough for those writes.
        const result = await prisma.$transaction(async (tx) => {
            await lockEstimateOptions(tx, id);
            await tx.$queryRaw`SELECT "id" FROM "Repair" WHERE "id" = ${id} FOR UPDATE`;
            const repairRecord = await tx.repair.findUnique({
                where: { id },
                include: { watch: { include: { brand: true, model: true, caliber: true, reference: true, caseReference: true } } }
            });

            if (!repairRecord) {
                throw new Error("修琁E��録が見つかりません");
            }
            if (body.expectedStatus !== undefined && body.expectedStatus !== repairRecord.status) {
                throw new Error("REPAIR_STATUS_CONFLICT");
            }
            assertGenericRepairPatchAllowed(repairRecord.status);
            if (body.estimate?.items && await tx.estimateOptionApproval.findUnique({ where: { repairId: id }, select: { id: true } })) {
                throw new Error("選択承認済みの見積明細は変更できません。改訂手続きが必要です。");
            }
            const [sourceCustomer, savedEstimate] = await Promise.all([
                tx.customer.findUniqueOrThrow({ where: { id: repairRecord.customerId }, select: { type: true, prefix: true, companyName: true, pricingTaxMode: true } }),
                tx.estimate.findUnique({ where: { repairId: id }, select: { pricingTaxMode: true, items: { select: { id: true }, orderBy: { id: "asc" } } } }),
            ]);
            const wasContactQuoteCustomer = isTargetEstimateCustomer(sourceCustomer, TARGET_COMPANY_NAME_PART);
            const pricingTaxMode = savedEstimate?.pricingTaxMode === "INCLUSIVE"
                ? "INCLUSIVE" : savedEstimate ? "EXCLUSIVE" : effectivePricingTaxMode(sourceCustomer);
            if (body.expectedEstimateItemIds !== undefined || body.estimate?.items !== undefined) {
                const actualIds = savedEstimate?.items.map((item) => item.id) ?? [];
                if (!matchesExpectedEstimateItemIds(body.expectedEstimateItemIds, actualIds)) {
                    throw new Error("ESTIMATE_ITEMS_CONFLICT");
                }
            }

            // Capture this Repair's persisted PART links before the replacement deletes them.
            const persistedPartLinks = new Map((await tx.repairLineItem.findMany({
                where: { repairId: id, lineType: "PART" },
                select: { id: true, partsMasterId: true },
            })).map((line) => [line.id, line.partsMasterId]));

            let brandId = repairRecord.watch.brandId;
            let modelId = repairRecord.watch.modelId;
            let caliberId = repairRecord.watch.caliberId;
            let referenceId = repairRecord.watch.referenceId;
            const productRef = resolvePatchProductRef(body.watch, repairRecord.watch.reference?.name);
            let caseReferenceId = repairRecord.watch.caseReferenceId;
            const caseRef = resolvePatchCaseRef(body.watch, repairRecord.watch.caseReference?.name);
            let movementMakerId = repairRecord.movementMakerId;
            let movementCaliberId = repairRecord.movementCaliberId;
            let baseMovementMakerId = repairRecord.baseMovementMakerId;
            let baseMovementCaliberId = repairRecord.baseMovementCaliberId;

            // 1. Update Watch Details (Smart Match)
            if (body.watch) {
                const brandNameInput = body.watch.brand;
                const brand = brandNameInput ? await resolveBrand(tx as any, brandNameInput) : null;
                if (!brand) {
                    throw new Error("ブランド名が�E力されてぁE��せん");
                }

                brandId = brand.id;

                // Model Handling
                if (body.watch.model) {
                    const model = await tx.model.findFirst({
                        where: {
                            brandId: brand.id,
                            OR: [
                                { name: body.watch.model },
                                { nameEn: body.watch.model },
                                { nameJp: body.watch.model }
                            ]
                        }
                    });

                    if (model) {
                        modelId = model.id;
                    } else {
                        const newModel = await tx.model.create({
                            data: { name: body.watch.model, nameJp: body.watch.model, brandId: brand.id }
                        });
                        modelId = newModel.id;
                    }
                }

                // Caliber Handling
                if (body.watch.caliber) {
                    const cal = await findOrCreateCaliber(tx as any, body.watch.caliber, brand.id);
                    caliberId = cal.id;
                }

                movementMakerId = await resolveRepairMovementMaker(tx, body.watch.movementMaker);

                const movementCaliberInput = (body.watch.movementCaliber || "").trim();
                movementCaliberId = movementCaliberInput
                    ? (await findOrCreateCaliber(tx as any, movementCaliberInput, movementMakerId)).id
                    : null;

                baseMovementMakerId = await resolveRepairMovementMaker(tx, body.watch.baseMovementMaker);

                const baseMovementCaliberInput = (body.watch.baseMovementCaliber || "").trim();
                baseMovementCaliberId = baseMovementCaliberInput
                    ? (await findOrCreateCaliber(tx as any, baseMovementCaliberInput, baseMovementMakerId)).id
                    : null;

                // Rebind retained refs as well when the model changes. A WatchReference
                // must belong to the Watch's current model.
                const modelChanged = modelId !== repairRecord.watch.modelId;
                if (productRef.supplied || modelChanged) {
                    if (productRef.name && !modelId) throw new Error("Model Ref にはモデルが必要です。");
                    referenceId = null;
                    if (productRef.name && modelId) {
                        referenceId = (await findOrCreateWatchReference(tx, modelId, productRef.name, caliberId)).id;
                    }
                }
                if (caseRef.supplied || modelChanged) {
                    if (caseRef.name && !modelId) throw new Error("Case Ref にはモデルが必要です。");
                    caseReferenceId = null;
                    if (caseRef.name && modelId) {
                        caseReferenceId = (await findOrCreateWatchReference(tx, modelId, caseRef.name, null)).id;
                    }
                }

                // Sync Watch Record (Always refresh to avoid "-" display)
                await tx.watch.update({
                    where: { id: repairRecord.watchId },
                    data: {
                        brandId: brandId,
                        modelId: modelId,
                        referenceId: referenceId,
                        caseReferenceId,
                        caliberId: caliberId,
                        serialNumber: body.watch.serial || null,
                        ...(body.watch.timepieceType !== undefined ? parseTimepieceType(body.watch.timepieceType) : {}),
                    }
                });
            }

            // 2. Update Customer Details
            let customerType: "business" | "individual";
            let persistedCustomer = sourceCustomer;
            if (body.customer) {
                customerType = requireCustomerType(body.customer.type);
                persistedCustomer = await tx.customer.update({
                    where: { id: repairRecord.customerId },
                    data: {
                        type: customerType,
                        isPartner: customerType === 'business',
                        ...(customerType === 'individual' ? {
                            pricingTaxMode: "EXCLUSIVE",
                            defaultShippingCarrierCode: null,
                            defaultShippingServiceCode: null,
                            defaultShippingSize: null,
                            defaultShippingFee: null,
                        } : {}),
                        prefix: customerType === 'business' ? body.customer.prefix || undefined : 'C',
                        name: body.customer.name,
                        phone: body.customer.phone || null,
                        lineId: body.customer.lineId || null,
                        address: body.customer.address || null,
                        companyName: customerType === 'business' ? body.customer.name : null
                    }
                });
            } else {
                const customer = await tx.customer.findUnique({
                    where: { id: repairRecord.customerId },
                    select: { type: true },
                });
                customerType = requireCustomerType(customer?.type);
            }
            const isContactQuoteCustomer = isTargetEstimateCustomer(persistedCustomer, TARGET_COMPANY_NAME_PART);
            if ((wasContactQuoteCustomer || isContactQuoteCustomer) &&
                (!Object.prototype.hasOwnProperty.call(body, "originalCustomerNote") ||
                    (typeof body.originalCustomerNote !== "string" && body.originalCustomerNote !== null) ||
                    body.originalCustomerNote !== repairRecord.customerNote)) {
                throw new Error("CUSTOMER_NOTE_CONFLICT");
            }

            // 3. Update Repair Fields
            const hasEstimateItems = Array.isArray(body.estimate?.items)
                ? body.estimate.items.length > 0 : (savedEstimate?.items.length ?? 0) > 0;
            const requestedStatus = body.status ?? repairRecord.status;
            const dbStatus = requestedStatus === "受付" && hasEstimateItems && repairRecord.status !== "送付待ち"
                ? "見積中"
                : requestedStatus;
            assertRepairStatus(dbStatus);
            assertManualRepairStatusTransition(repairRecord.status, dbStatus);
            if (body.statusDateUpdates !== undefined && (typeof body.statusDateUpdates !== "object" || body.statusDateUpdates === null || Array.isArray(body.statusDateUpdates))) {
                throw new ManualStatusValidationError("ステータス日付が不正です。");
            }
            const statusDateUpdates = new Map<string, Date>();
            for (const [key, value] of Object.entries(body.statusDateUpdates ?? {})) {
                assertRepairStatus(key);
                statusDateUpdates.set(key, parseManualDate(value));
            }
            const statusTransition = dbStatus !== repairRecord.status
                ? getRepairStatusTransition(repairRecord.status, dbStatus)
                : {};
            const rawEndUserName = body.customer?.endUserName ?? body.request?.endUserName ?? null;
            const endUserName = rawEndUserName && String(rawEndUserName).trim() ? String(rawEndUserName).trim() : null;
            const photoPostingOptOut = typeof body.photoPostingOptOut === "boolean"
                ? body.photoPostingOptOut
                : repairRecord.photoPostingOptOut;
            // Validate the stored delimiters even when this save leaves the target customer.
            const previousGeneratedText = wasContactQuoteCustomer || isContactQuoteCustomer
                ? getGeneratedSectionText(repairRecord.customerNote)
                : null;
            const customerNote = isContactQuoteCustomer
                ? replaceOrRemoveGeneratedSection(
                    body.request?.customerNote === undefined ? repairRecord.customerNote : body.request.customerNote,
                    previousGeneratedText,
                )
                : wasContactQuoteCustomer
                    ? replaceOrRemoveGeneratedSection(
                        body.request?.customerNote === undefined ? repairRecord.customerNote : body.request.customerNote,
                        null,
                    )
                : body.request?.customerNote ?? null;

            let updatedRepair = await tx.repair.update({
                where: { id },
                data: {
                    status: dbStatus,
                    ...statusTransition,
                    movementMakerId,
                    movementCaliberId,
                    baseMovementMakerId,
                    baseMovementCaliberId,
                    partnerRef: body.request?.partnerRef || null,
                    accessories: JSON.stringify(body.request?.accessories || []),
                    workSummary: body.request?.diagnosis || null,
                    internalNotes: body.request?.internalNotes || null,
                    customerNote,
                    endUserName,
                    photoPostingOptOut,
                }
            });

            await enforceRepairPhotoPostingOptOut(tx, id, photoPostingOptOut);

            if (hasEstimateItems && dbStatus === "見積中") {
                const receptionLog = await tx.repairStatusLog.findFirst({ where: { repairId: id, status: "受付" }, select: { id: true } });
                if (!receptionLog) await tx.repairStatusLog.create({
                    data: { repairId: id, status: "受付", changedAt: repairRecord.createdAt, changedBy: admin.id },
                });
            }

            // 4. Update Estimates
            if (body.estimate?.items) {
                const lineSum = sumCustomerLines(body.estimate.items.map((item: any) => ({ unitPrice: item.price, quantity: item.quantity ?? 1 })));
                const techFee = body.estimate.items
                    .filter((item: any) => item.type === 'labor')
                    .reduce((sum: number, item: any) => sum + item.price * (item.quantity ?? 1), 0);
                const partsFee = body.estimate.items
                    .filter((item: any) => item.type === 'part')
                    .reduce((sum: number, item: any) => sum + item.price * (item.quantity ?? 1), 0);
                const { totalAmount, taxAmount } = calculateTaxableAmounts(lineSum, pricingTaxMode);

                // Use the returned estimate from upsert directly
                const estimate = await tx.estimate.upsert({
                    where: { repairId: id },
                    create: {
                        repairId: id,
                        technicalFee: techFee,
                        partsTotal: partsFee,
                        totalAmount,
                        taxAmount,
                        pricingTaxMode,
                    },
                    update: {
                        technicalFee: techFee,
                        partsTotal: partsFee,
                        totalAmount,
                        taxAmount,
                        pricingTaxMode,
                    }
                });

                if (estimate) {
                    // Transaction-safe deletion and creation
                    await tx.estimateItem.deleteMany({ where: { estimateId: estimate.id } });

                    if (body.estimate.items.length > 0) {
                        const currentWatchRefs = mergeWatchRefs(
                            productRef.name,
                            caseRef.name
                        );
                        const syncedEstimateItems = await Promise.all(body.estimate.items.map(async (item: any) => {
                            if (item.type !== 'part') return item;
                            const isInteriorPart = getRepairPartType(item) === "interior";

                            if (item.partsMasterId) {
                                const existingMaster = await tx.partsMaster.findUnique({ where: { id: Number(item.partsMasterId) } });
                                if (!existingMaster) throw new RepairPartValidationError("指定された部品が見つかりません。");
                                const allowLegacyResave = isExistingRepairPartLink(
                                    item.repairLineItemId, item.partsMasterId, persistedPartLinks
                                );
                                const validatedName = await validateRepairPartItem(tx, item.standardPartNameId, existingMaster, {
                                    partType: isInteriorPart ? "interior" : "exterior",
                                    brandId,
                                    modelId,
                                    currentRefs: currentWatchRefs,
                                    allowLegacyResave,
                                    movementMakerId,
                                    movementCaliberId,
                                    baseMovementMakerId,
                                    baseMovementCaliberId,
                                });

                                const syncedPart = await createOrUpdatePartsMaster({
                                    id: existingMaster.id,
                                    repairLinkedMaster: true,
                                    partType: item.partType ?? existingMaster.partType,
                                    category: item.category ?? existingMaster.category,
                                    subcategory: existingMaster.subcategory,
                                    standardPartNameId: validatedName.id,
                                    brandId: existingMaster.brandId,
                                    modelId: existingMaster.modelId,
                                    watchRefs: isInteriorPart ? existingMaster.watchRefs : mergeWatchRefs(existingMaster.watchRefs, currentWatchRefs),
                                    caliberId: existingMaster.caliberId,
                                    baseCaliberId: existingMaster.baseCaliberId,
                                    movementMakerId: existingMaster.movementMakerId,
                                    baseMakerId: existingMaster.baseMakerId,
                                    nameJp: item.name ?? existingMaster.nameJp,
                                    nameEn: existingMaster.nameEn,
                                    partRefs: item.partRef ?? existingMaster.partRefs,
                                    cousinsNumber: item.cousinsNumber ?? existingMaster.cousinsNumber,
                                    grade: item.grade ?? existingMaster.grade,
                                    notes1: item.note1 ?? existingMaster.notes1,
                                    notes2: item.note2 ?? existingMaster.notes2,
                                    size: existingMaster.size,
                                    photoKey: existingMaster.photoKey,
                                    costCurrency: existingMaster.costCurrency,
                                    costOriginal: existingMaster.costOriginal,
                                    latestCostYen: item.cost ?? existingMaster.latestCostYen,
                                    markupRate: existingMaster.markupRate,
                                    retailPrice: repairPartBasePrice({ ...item, price: item.price ?? existingMaster.retailPrice }, pricingTaxMode, existingMaster.retailPrice),
                                    // A repair form carries a display snapshot only. Never let it
                                    // overwrite live unreserved stock during a repair save.
                                    stockQuantity: existingMaster.stockQuantity,
                                    minStockAlert: existingMaster.minStockAlert,
                                    minStockAlertEnabled: existingMaster.minStockAlertEnabled,
                                    location: existingMaster.location,
                                    supplierId: existingMaster.supplierId,
                                }, tx as any);

                                return { ...item, partsMasterId: syncedPart.id };
                            }

                            const validatedName = await validateRepairPartItem(tx, item.standardPartNameId, null, {
                                partType: isInteriorPart ? "interior" : "exterior",
                                brandId,
                                modelId,
                                currentRefs: currentWatchRefs,
                                movementMakerId,
                                movementCaliberId,
                                baseMovementMakerId,
                                baseMovementCaliberId,
                            });
                            const syncedPart = await createOrUpdatePartsMaster({
                                partType: item.partType,
                                category: item.category,
                                standardPartNameId: validatedName.id,
                                standardNameCandidates: [validatedName.nameJa, validatedName.displayJa],
                                brandId,
                                modelId,
                                caliberId: isInteriorPart ? movementCaliberId : caliberId,
                                baseCaliberId: baseMovementCaliberId,
                                movementMakerId,
                                baseMakerId: baseMovementMakerId,
                                watchRefs: isInteriorPart
                                    ? productRef.name
                                    : currentWatchRefs,
                                nameJp: item.name,
                                nameEn: item.name,
                                partRefs: item.partRef,
                                cousinsNumber: item.cousinsNumber,
                                grade: item.grade,
                                notes1: item.note1,
                                notes2: item.note2,
                                latestCostYen: item.cost,
                                retailPrice: repairPartBasePrice(item, pricingTaxMode),
                                stockQuantity: item.stockQuantity ?? 0,
                            }, tx as any, { strictRepairIdentity: true });

                            return { ...item, partsMasterId: syncedPart.id };
                        }));

                        await tx.estimateItem.createMany({
                            data: syncedEstimateItems.map((item: any) => ({
                                ...estimateItemSnapshots(item),
                                estimateId: estimate.id,
                                itemName: item.name,
                                type: item.type,
                                unitPrice: Math.floor(Number(item.price) || 0),
                                quantity: Math.max(1, Math.floor(Number(item.quantity) || 1)),
                                 quantityUnit: normalizeQuantityUnit(item.quantityUnit),
                                partsMasterId: item.partsMasterId ? Number(item.partsMasterId) : null,
                            }))
                        });

                        const repairLineItemInputs = estimateItemsLikeToRepairLineItemInputs(syncedEstimateItems).map((item) => ({
                            ...item,
                            relatedWorkLineItemId: null,
                        }));
                        await replaceRepairLineItems(id, repairLineItemInputs, tx);
                        await syncPricingRulesFromRepairLineItems(tx, {
                            brandId,
                            modelId,
                            caliberId,
                            customerType,
                            items: repairLineItemInputs,
                        });

                    } else {
                        await replaceRepairLineItems(id, [], tx);
                    }
                }
            }

            if (isContactQuoteCustomer) {
                const optionSet = await tx.estimateOptionSet.findUnique({ where: { repairId: id }, include: {
                    choices: { orderBy: [{ sortOrder: "asc" }, { id: "asc" }], include: {
                        lines: { orderBy: [{ sortOrder: "asc" }, { id: "asc" }] },
                    } },
                } });
                const estimate = await tx.estimate.findUnique({ where: { repairId: id }, include: {
                    items: { orderBy: { id: "asc" }, select: { itemName: true, quantity: true, unitPrice: true } },
                } });
                const watch = await tx.watch.findUniqueOrThrow({ where: { id: repairRecord.watchId }, include: {
                    brand: true, model: true, reference: true, caseReference: true,
                } });
                const commonLines = estimate?.items ?? [];
                const mode = estimate?.pricingTaxMode === "INCLUSIVE" ? "INCLUSIVE" : estimate ? "EXCLUSIVE" : effectivePricingTaxMode(persistedCustomer);
                if (estimate && sumCustomerLines(commonLines) !== estimate.totalAmount + (mode === "INCLUSIVE" ? estimate.taxAmount : 0)) {
                    throw new Error("共通見積の保存額と明細額が一致しないため、連絡文を生成できません。");
                }
                const quote = buildEstimateContactText({
                    endUserName: updatedRepair.endUserName, watch, inquiryNumber: updatedRepair.inquiryNumber, mode,
                    commonLines: commonLines.map(line => ({ itemName: line.itemName, quantity: line.quantity, unitPrice: line.unitPrice })),
                    optionSet: optionSet && { isActive: optionSet.isActive, title: optionSet.title, notes: optionSet.notes,
                        choices: optionSet.choices.map(choice => ({ kind: choice.kind, name: choice.name, notes: choice.notes,
                            lines: choice.lines.map(line => ({ itemName: line.displayNameSnapshot || line.itemNameSnapshot, quantity: line.quantity, unitPrice: line.unitPrice })) })),
                    },
                });
                const nextCustomerNote = replaceOrRemoveGeneratedSection(updatedRepair.customerNote, quote);
                if (nextCustomerNote !== (updatedRepair.customerNote ?? "")) {
                    updatedRepair = await tx.repair.update({ where: { id }, data: { customerNote: nextCustomerNote } });
                }
            }

            // Existing photos are updated in place and newly uploaded storage
            // objects are registered. Omitted photos are deliberately retained:
            // deleting a database record must remain an explicit future action.
            if (Array.isArray(body.photos)) {
                const existingPhotoIds = new Set((await tx.repairPhoto.findMany({
                    where: { repairId: id },
                    select: { id: true },
                })).map((photo) => photo.id));

                await Promise.all(body.photos.map(async (rawPhoto: any) => {
                    const photoId = Number(rawPhoto.id);
                    const existing = Number.isInteger(photoId) && existingPhotoIds.has(photoId)
                        ? await tx.repairPhoto.findUnique({ where: { id: photoId } }) : null;
                    const category = rawPhoto.category === undefined && existing ? existing.category : repairPhotoCategory(rawPhoto.category);
                    const stage = repairPhotoStage(rawPhoto.stage) ?? (!existing ? repairPhotoStageFromStatus(dbStatus) : null);
                    const preset = existing ? null : await tx.photoSharingDefault.findUnique({ where: { category } });
                    const sharing = existing
                        ? normalizePhotoSharing({
                            customerVisible: rawPhoto.customerVisible ?? existing.customerVisible,
                            publicCaseVisible: rawPhoto.publicCaseVisible ?? existing.publicCaseVisible,
                            snsVisible: rawPhoto.snsVisible ?? existing.snsVisible,
                        })
                        : { ...newPhotoSharing(stage, category, preset),
                            ...(typeof rawPhoto.customerVisible === "boolean" ? { customerVisible: rawPhoto.customerVisible } : {}),
                            ...(typeof rawPhoto.publicCaseVisible === "boolean" ? { publicCaseVisible: rawPhoto.publicCaseVisible } : {}),
                            ...(typeof rawPhoto.snsVisible === "boolean" ? { snsVisible: rawPhoto.snsVisible } : {}),
                        };
                    if (photoPostingOptOut) {
                        sharing.publicCaseVisible = false;
                        sharing.snsVisible = false;
                    }
                    const data = {
                        stage: existing && rawPhoto.stage === undefined ? existing.stage : stage,
                        category,
                        ...sharing,
                        fileName: rawPhoto.fileName === undefined && existing ? existing.fileName : rawPhoto.fileName || null,
                        mimeType: rawPhoto.mimeType === undefined && existing ? existing.mimeType : rawPhoto.mimeType || null,
                    };
                    if (Number.isInteger(photoId) && existingPhotoIds.has(photoId)) {
                        return tx.repairPhoto.update({ where: { id: photoId }, data });
                    }
                    if (!rawPhoto.storageKey || typeof rawPhoto.storageKey !== "string") {
                        return Promise.resolve(null);
                    }
                    return tx.repairPhoto.create({ data: { repairId: id, storageKey: rawPhoto.storageKey, ...data } });
                }));
            }

            updatedRepair = (await persistManualRepairStatus(tx, id, dbStatus, admin.id, statusDateUpdates.get(dbStatus))).repair;
            for (const [status, date] of statusDateUpdates) {
                if (status === dbStatus) continue;
                await correctManualStatusDate(tx, id, status, date, admin.id, updatedRepair.status);
            }

            if (statusDateUpdates.has("受付") && dbStatus !== "受付") {
                updatedRepair = await tx.repair.findUniqueOrThrow({ where: { id } });
            }

            return { repair: updatedRepair, estimateItemIds: (await tx.estimateItem.findMany({
                where: { estimate: { repairId: id } }, select: { id: true }, orderBy: { id: "asc" },
            })).map((item) => item.id) };
        }, {
            maxWait: 5000,
            timeout: 20000,
        });

        return NextResponse.json({ success: true, ...result });
    } catch (error: any) {
        if (error?.message === "REPAIR_STATUS_CONFLICT") {
            return NextResponse.json({ error: "ステータスが他の画面で更新されました。再読込してから保存してください。" }, { status: 409 });
        }
        if (error?.message === "ESTIMATE_ITEMS_CONFLICT") {
            return NextResponse.json({ error: "見積明細が他の画面で更新されました。再読込してから保存してください。" }, { status: 409 });
        }
        if (error?.message === "CUSTOMER_NOTE_CONFLICT") {
            return NextResponse.json({ error: "お客様連絡が他の画面で更新されました。再読込してから保存してください。" }, { status: 409 });
        }
        if (error instanceof TimepieceTypeError) return NextResponse.json({ error: error.message }, { status: 400 });
        if (error instanceof RepairPartValidationError) {
            return NextResponse.json({ error: error.message }, { status: error.status });
        }
        if (error instanceof ManualStatusValidationError) {
            return NextResponse.json({ error: error.message }, { status: 400 });
        }
        console.error("Update Error:", error);
        return NextResponse.json(
            { error: error.message || "予期せぬエラーが発生しました" },
            { status: 500 }
        );
    }
}

