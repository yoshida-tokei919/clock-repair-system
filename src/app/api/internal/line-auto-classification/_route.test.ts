import assert from "node:assert/strict";
import test from "node:test";
import { NextRequest } from "next/server";
import { AutoRoutingStaleError } from "@/lib/line-auto-classification";
import { autoRoutingRoute } from "./_route";

function request(token?: string) {
  return new NextRequest("http://localhost/api/internal/line-auto-classification/pending", {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
}

test("internal route fails closed for missing or incorrect token", async () => {
  const old = process.env.N8N_INTERNAL_TOKEN;
  let calls = 0;
  try {
    delete process.env.N8N_INTERNAL_TOKEN;
    assert.equal((await autoRoutingRoute(request(), async () => { calls++; return {}; })).status, 503);
    process.env.N8N_INTERNAL_TOKEN = "test-token";
    assert.equal((await autoRoutingRoute(request("wrong"), async () => { calls++; return {}; })).status, 401);
    assert.equal(calls, 0);
    const response = await autoRoutingRoute(request("test-token"), async () => { throw new AutoRoutingStaleError("private"); });
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { ok: false, error: "stale" });
  } finally {
    if (old === undefined) delete process.env.N8N_INTERNAL_TOKEN;
    else process.env.N8N_INTERNAL_TOKEN = old;
  }
});
