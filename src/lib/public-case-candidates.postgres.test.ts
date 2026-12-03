import assert from "node:assert/strict";
import test from "node:test";
import { PrismaClient, type Prisma } from "@prisma/client";
import { buildCandidateWhere, parseCandidateFilters } from "./public-case-candidates";

// Run against a disposable loopback PostgreSQL database initialized from prisma/schema.prisma.
const port = process.env.PUBLIC_CASE_PRISMA_TEST_PORT;

test("PostgreSQL candidate filters keep missing optional data and exclude copy matches", { skip: !port }, async () => {
  assert.ok(port);
  assert.match(port, /^\d{1,5}$/);
  assert.ok(Number(port) > 0 && Number(port) <= 65535);
  const db = new PrismaClient({
    datasourceUrl: `postgresql://postgres@127.0.0.1:${port}/postgres?sslmode=disable&connection_limit=1`,
  });
  const rollback = new Error("Roll back synthetic candidate fixtures");
  try {
    await db.$transaction(async tx => {
      const run = crypto.randomUUID();
      const brand = await tx.brand.create({ data: { name: run, nameJp: "テスト" } });
      const b2b = await tx.customer.create({ data: { type: "business", name: run } });
      const b2c = await tx.customer.create({ data: { type: "individual", name: run } });
      const category = await tx.repairWorkCategory.create({
        data: { repairType: "INTERNAL", name: run, displayName: "テスト" },
      });
      const action = await tx.repairWorkAction.create({
        data: { name: "overhaul", displayName: "オーバーホール" },
      });
      const labor = {
        lineType: "LABOR",
        itemNameSnapshot: "修理作業",
        repairWorkCategoryId: category.id,
        repairWorkActionId: action.id,
      } as const;
      const create = (
        label: string,
        watch: Partial<Prisma.WatchUncheckedCreateWithoutRepairsInput> = {},
        repair: Partial<Prisma.RepairCreateInput> = {},
        customerId = b2b.id,
      ) => tx.repair.create({
        data: {
          inquiryNumber: `${run}-${label}`,
          status: "納品済み",
          customer: { connect: { id: customerId } },
          watch: { create: { brandId: brand.id, customerId, ...watch } },
          repairLineItems: { create: labor },
          ...repair,
        },
        select: { id: true },
      });

      const source = { sourceArea: "test", sourceText: "fixture", normalizedSourceText: "fixture" };
      const nullable = await create("nullable");
      const draft = await create("draft", { modelNameInput: "通常モデル" }, {
        publicCases: { create: {
          sourceType: "WEB_APP",
          workItems: { create: source },
          partItems: { create: source },
        } },
      });
      const individual = await create("individual", {}, {}, b2c.id);
      const noLabor = await create("no-labor", {}, { repairLineItems: undefined });
      const copy = "製品のコピー品";
      const model = await tx.model.create({ data: { brandId: brand.id, name: "Model", nameJp: copy } });
      const reference = await tx.watchReference.create({ data: { modelId: model.id, name: copy } });
      const caliber = await tx.caliber.create({ data: { name: copy } });
      await create("copy-free-text", { modelNameInput: copy });
      await create("copy-model", { modelId: model.id });
      await create("copy-reference", { referenceId: reference.id });
      await create("copy-case-reference", { caseReferenceId: reference.id });
      await create("copy-watch-caliber", { caliberId: caliber.id });
      await create("copy-movement-caliber", {}, { movementCaliber: { connect: { id: caliber.id } } });
      await create("copy-base-caliber", {}, { baseMovementCaliber: { connect: { id: caliber.id } } });
      await create("copy-line", {}, { repairLineItems: { create: { ...labor, detailLabelSnapshot: copy } } });
      const excludedCases: Prisma.PublicCaseCreateWithoutRepairInput[] = [
        { sourceType: "WEB_APP", modelName: copy },
        { sourceType: "WEB_APP", workItems: { create: { ...source, b2cDisplayName: copy } } },
        { sourceType: "WEB_APP", partItems: { create: { ...source, displayName: copy } } },
        { sourceType: "WEB_APP", b2bPublishStatus: "PUBLISHED" },
        { sourceType: "WEB_APP", b2cPublishStatus: "PUBLISHED" },
      ];
      for (const [index, publicCase] of excludedCases.entries()) {
        await create(`excluded-case-${index}`, {}, { publicCases: { create: publicCase } });
      }
      await create("opt-out", {}, { photoPostingOptOut: true });
      await create("undelivered", {}, { status: "受付" });

      const candidates = async (params: Parameters<typeof parseCandidateFilters>[0]) =>
        (await tx.repair.findMany({
          where: { inquiryNumber: { startsWith: run }, ...buildCandidateWhere(parseCandidateFilters(params)) },
          select: { id: true },
          orderBy: { id: "asc" },
        })).map(({ id }) => id);
      assert.deepEqual(await candidates({}), [nullable.id, draft.id, individual.id, noLabor.id]);
      assert.deepEqual(await candidates({ customer: "b2b", work: "oh" }), [nullable.id, draft.id]);
      throw rollback;
    }, { timeout: 30_000 });
  } catch (error) {
    if (error !== rollback) throw error;
  } finally {
    await db.$disconnect();
  }
});
