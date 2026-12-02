// This codec is shared with the browser. Keep database and Node imports out of it.
export const REOPEN_EVENT_PREFIX = "EVENT:REOPENED:";
export type ReopenEvent = { boundary: number; oldDocumentId: number | null; charge: number | null;
  shipping: number | null; tax: number | null; total: number | null; taxMode: "INCLUSIVE" | "EXCLUSIVE" | null;
  mode?: "issued" | "draft" | "blank"; reason?: string; returnLogId?: number };

export function parseReopenEvent(status: string): ReopenEvent | null {
  if (!status.startsWith(REOPEN_EVENT_PREFIX)) return null;
  const body = status.slice(REOPEN_EVENT_PREFIX.length);
  const modern = /^v4:(0|[1-9]\d*):(0|[1-9]\d*):(0|[1-9]\d*):(0|[1-9]\d*):(0|[1-9]\d*):(0|[1-9]\d*):(I|E):(issued|draft|blank):([1-9]\d*):([A-Za-z0-9_-]+)$/.exec(body);
  const v3 = /^v3:(0|[1-9]\d*):(0|[1-9]\d*):(0|[1-9]\d*):(0|[1-9]\d*):(0|[1-9]\d*):(0|[1-9]\d*):(I|E):(issued|draft|blank):([A-Za-z0-9_-]+)$/.exec(body);
  const match = modern ?? v3;
  if (match) {
    const values = match.slice(1, 7).map(Number);
    const returnLogId = modern ? Number(match[9]) : undefined;
    if (values.some(value => !Number.isSafeInteger(value)) || (modern && !Number.isSafeInteger(returnLogId))) return null;
    let reason: string;
    try {
      const raw = atob((modern ? match[10] : match[9]).replace(/-/g, "+").replace(/_/g, "/"));
      reason = new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(raw, char => char.charCodeAt(0)));
    } catch { return null; }
    if (!reason.trim() || reason.length > 500) return null;
    return { boundary: values[0], oldDocumentId: values[1] || null, charge: values[2], shipping: values[3],
      tax: values[4], total: values[5], taxMode: match[7] === "I" ? "INCLUSIVE" : "EXCLUSIVE",
      mode: match[8] as "issued" | "draft" | "blank", reason, ...(modern ? { returnLogId } : {}) };
  }
  if (/^(0|[1-9]\d*)$/.test(body)) {
    const boundary = Number(body);
    return Number.isSafeInteger(boundary) ? { boundary, oldDocumentId: null, charge: null, shipping: null,
      tax: null, total: null, taxMode: null } : null;
  }
  const legacy = /^v2:(0|[1-9]\d*):(0|[1-9]\d*):(0|[1-9]\d*):(0|[1-9]\d*):(0|[1-9]\d*):(0|[1-9]\d*):(I|E)$/.exec(body);
  if (!legacy) return null;
  const values = legacy.slice(1, 7).map(Number);
  if (values.some(value => !Number.isSafeInteger(value))) return null;
  return { boundary: values[0], oldDocumentId: values[1] || null, charge: values[2], shipping: values[3],
    tax: values[4], total: values[5], taxMode: legacy[7] === "I" ? "INCLUSIVE" : "EXCLUSIVE" };
}

export function encodeReopenEvent(event: { boundary: number; oldDocumentId: number | null; charge: number;
  shipping: number; tax: number; total: number; taxMode: "INCLUSIVE" | "EXCLUSIVE";
  mode?: "issued" | "draft" | "blank"; reason?: string; returnLogId?: number }): string {
  const values = [event.boundary, event.oldDocumentId ?? 0, event.charge, event.shipping, event.tax, event.total];
  if (values.some(value => !Number.isSafeInteger(value) || value < 0)) throw new Error("再開履歴の金額または文書IDが不正です。");
  const base = `${values.join(":")}:${event.taxMode === "INCLUSIVE" ? "I" : "E"}`;
  if (!event.mode) return `${REOPEN_EVENT_PREFIX}v2:${base}`;
  if (!event.reason?.trim() || event.reason.length > 500) throw new Error("再開理由を入力してください（500文字以内）。");
  const bytes = new TextEncoder().encode(event.reason.trim());
  const reason = btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join("")).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  if (event.returnLogId !== undefined) {
    if (!Number.isSafeInteger(event.returnLogId) || event.returnLogId < 1) throw new Error("返却履歴IDが不正です。");
    return `${REOPEN_EVENT_PREFIX}v4:${base}:${event.mode}:${event.returnLogId}:${reason}`;
  }
  return `${REOPEN_EVENT_PREFIX}v3:${base}:${event.mode}:${reason}`;
}
