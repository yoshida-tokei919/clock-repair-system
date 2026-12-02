import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { ModuleKind, ScriptTarget, transpileModule } from "typescript";

function manualApprovalRoute(transaction: (callback: (tx: unknown) => Promise<unknown>, options: unknown) => Promise<unknown>) {
  const code = transpileModule(readFileSync("src/app/api/repairs/[id]/manual-approval/route.ts", "utf8"), {
    compilerOptions: { module: ModuleKind.CommonJS, target: ScriptTarget.ES2022 },
  }).outputText;
  const exports: Record<string, any> = {};
  class PrismaClientKnownRequestError extends Error { code = "P2028"; }
  new Function("require", "exports", code)((name: string) => ({
    "next/server": { NextResponse: { json: (body: unknown, options?: { status?: number }) => ({ status: options?.status ?? 200, body }) } },
    "@prisma/client": { Prisma: { PrismaClientKnownRequestError } },
    "@/lib/admin-api-auth": { getAdminApiIdentity: async () => ({ id: 42 }) },
    "@/lib/prisma": { prisma: { $transaction: transaction } },
    "@/lib/repair-manual-status": { parseManualDate: () => new Date("2026-12-01T00:00:00Z") },
    "@/lib/estimate-options": { lockEstimateOptions: async () => undefined },
    "@/lib/repair-manual-approval": { recordManualApproval: async () => ({ id: 38 }) },
  } as Record<string, unknown>)[name] ?? {}, exports);
  return { POST: exports.POST, PrismaClientKnownRequestError };
}

test("manual approval awaits the locked transaction with a 20-second timeout", async () => {
  let receivedOptions: unknown;
  const route = manualApprovalRoute(async (callback, options) => {
    receivedOptions = options;
    return await callback({});
  });
  const response = await route.POST({ json: async () => ({ approvalAt: "2026-12-01T09:00" }) }, { params: Promise.resolve({ id: "38" }) });
  assert.equal(response.status, 200);
  assert.deepEqual(receivedOptions, { maxWait: 5_000, timeout: 20_000 });
});

test("expired manual approval transaction returns a retryable message without database internals", async () => {
  let makeError: (() => Error) | undefined;
  const route = manualApprovalRoute(async () => { throw makeError!(); });
  makeError = () => new route.PrismaClientKnownRequestError("Transaction already closed");
  const response = await route.POST({ json: async () => ({ approvalAt: "2026-12-01T09:00" }) }, { params: Promise.resolve({ id: "38" }) });
  assert.equal(response.status, 503);
  assert.match(response.body.error, /時間内に完了しませんでした/);
  assert.doesNotMatch(response.body.error, /Transaction|Prisma/);
});
