import { createHmac, timingSafeEqual } from "node:crypto";

export const b2bSessionCookie = "b2b_session";
export const b2bSessionMaxAge = 30 * 24 * 60 * 60;

function signature(expiry: string, secret: string) {
  return createHmac("sha256", secret).update(`public-case-b2b:v1:${expiry}`).digest("hex");
}

export function issueB2BCaseSession(secret: string | undefined, now = Date.now()) {
  if (!secret) return null;
  const expiry = String(Math.floor(now / 1000) + b2bSessionMaxAge);
  return `${expiry}.${signature(expiry, secret)}`;
}

export function verifyB2BCaseSession(token: string | undefined, secret: string | undefined, now = Date.now()) {
  if (!secret || !token || token.length > 80) return false;
  const match = /^(\d{1,13})\.([a-f0-9]{64})$/.exec(token);
  if (!match) return false;
  const [, expiry, mac] = match;
  const current = Math.floor(now / 1000);
  if (Number(expiry) <= current || Number(expiry) > current + b2bSessionMaxAge) return false;
  return timingSafeEqual(Buffer.from(mac, "hex"), Buffer.from(signature(expiry, secret), "hex"));
}
