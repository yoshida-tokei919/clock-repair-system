ALTER TABLE public."DeliveryNote"
  ADD COLUMN "goodsItems" JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN "goodsSubtotalAmount" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE public."DeliveryNote"
  ADD CONSTRAINT "DeliveryNote_goodsSubtotalAmount_range" CHECK ("goodsSubtotalAmount" >= 0 AND "goodsSubtotalAmount" <= 2147483647),
  ADD CONSTRAINT "DeliveryNote_goodsItems_array" CHECK (jsonb_typeof("goodsItems") = 'array');

ALTER TABLE public."InvoiceRepairSnapshot"
  ADD COLUMN "goodsSubtotalAmount" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE public."InvoiceRepairSnapshot"
  ADD CONSTRAINT "InvoiceRepairSnapshot_goodsSubtotalAmount_range" CHECK ("goodsSubtotalAmount" >= 0 AND "goodsSubtotalAmount" <= 2147483647);

-- Existing server-side Prisma connection uses the table owner's privileges.
-- No new table, Data API exposure, role GRANT, or RLS policy is needed.
