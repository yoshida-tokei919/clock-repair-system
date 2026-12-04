import type { Prisma } from "@prisma/client";
import { getRepairPartType, RepairPartValidationError } from "@/lib/repair-part-validation";

const name = { select: { name: true } } as const;
const caliber = { select: { name: true, brand: name } } as const;
const partIdentity = { nameJp: true, nameEn: true, partRefs: true, cousinsNumber: true } as const;
export const orderListInclude = {
  partsMaster: { select: {
    ...partIdentity, partType: true, category: true,
    brand: name, model: name, watchRefs: true,
    movementMaker: name, caliber, baseMaker: name, baseCaliber: caliber,
  } },
  supplier: name,
  procurementShippingMethod: { select: { id: true, name: true, carrierName: true, manualTransitLeadDays: true, isActive: true } },
  repair: { select: {
    id: true, inquiryNumber: true, customer: name,
    movementMaker: name, movementCaliber: caliber, baseMovementMaker: name, baseMovementCaliber: caliber,
    watch: { select: { brand: name, model: name, modelNameInput: true, reference: name, caseReference: name,
      caliber, baseCaliber: caliber } },
  } },
} satisfies Prisma.OrderRequestInclude;

type OrderContextRow = Prisma.OrderRequestGetPayload<{ include: typeof orderListInclude }>;
type ContextValue = { label: string; value: string | null; fromPartsMaster: boolean };

export function toOrderListItem({ partsMaster, repair, ...order }: OrderContextRow) {
  let partType: "interior" | "exterior" | null = null;
  if (partsMaster) {
    try {
      partType = getRepairPartType(partsMaster);
    } catch (error) {
      if (!(error instanceof RepairPartValidationError)) throw error;
    }
  }
  const watch = repair?.watch;
  const movement = repair?.movementCaliber ?? watch?.caliber;
  const base = repair?.baseMovementCaliber ?? watch?.baseCaliber;
  const field = (label: string, primary?: string | null, fallback?: string | null): ContextValue => ({
    label, value: primary || fallback || null, fromPartsMaster: !primary && Boolean(fallback),
  });
  const context = partType === "exterior" ? [
    field("ブランド", watch?.brand.name, partsMaster?.brand?.name),
    field("モデル", watch?.model?.name ?? watch?.modelNameInput, partsMaster?.model?.name),
    field("時計Ref", watch?.reference?.name, partsMaster?.watchRefs),
    field("ケースRef", watch?.caseReference?.name),
  ] : partType === "interior" ? [
    field("ムーブメントメーカー", repair?.movementMaker?.name ?? movement?.brand?.name,
      partsMaster?.movementMaker?.name ?? partsMaster?.caliber?.brand?.name),
    field("Cal", movement?.name, partsMaster?.caliber?.name),
    field("ベースメーカー", repair?.baseMovementMaker?.name ?? base?.brand?.name,
      partsMaster?.baseMaker?.name ?? partsMaster?.baseCaliber?.brand?.name),
    field("Base Cal", base?.name, partsMaster?.baseCaliber?.name),
  ] : [];
  return {
    ...order, partType, context,
    repair: repair && { id: repair.id, inquiryNumber: repair.inquiryNumber, customer: repair.customer },
    partsMaster: partsMaster && { nameJp: partsMaster.nameJp, nameEn: partsMaster.nameEn,
      partRefs: partsMaster.partRefs, cousinsNumber: partsMaster.cousinsNumber },
  };
}
