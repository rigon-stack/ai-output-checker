// The speed limit: at most speedLimit.perMinute checks started per visitor (web routes) or per person (POST /check)
// in one fixed minute. Only starting a check counts; reading, explaining again and leaving don't.
import { createHmac, hkdfSync, randomBytes } from "node:crypto";
import { isIP } from "node:net";
import type { Request } from "express";
import { pool } from "./db.js";
import { speedLimit } from "./limits.js";

// Fixed, so the same address always gives the same bucket, on every copy of the app.
const KEY_LABEL = "ai-output-checker speed limit v1";
// Without GATE_SECRET every copy of the app makes its own key, so the limit is per copy. That is acceptable:
// without the secret our own server is down anyway, and OpenRouter keeps its daily limits.
const fallbackKey = randomBytes(32);
let derived: { secret: string; key: Buffer } | null = null;

function hmacKey(): Buffer {
  const secret = process.env.GATE_SECRET?.trim();
  if (!secret) return fallbackKey;
  if (derived?.secret !== secret) {
    derived = { secret, key: Buffer.from(hkdfSync("sha256", secret, "", KEY_LABEL, 32)) };
  }
  return derived.key;
}

// What is stored instead of the address or the name: it can be compared, never read back.
function bucket(kind: "visitor" | "person", value: string): string {
  return createHmac("sha256", hmacKey()).update(`${kind}:${value}`).digest("hex");
}

// The first four groups of an IPv6 address (its /64): one home or one server usually has the whole /64,
// so a visitor can't get a fresh limit by changing the last part.
function ipv6Prefix(address: string): string | null {
  const [head = "", tail, extra] = address.toLowerCase().split("::");
  if (extra !== undefined) return null;
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  // An IPv4 tail (::ffff:1.2.3.4) takes two groups; it never matters for the /64 part.
  const groups = left.length + right.length + right.filter((g) => g.includes(".")).length;
  const missing = tail === undefined ? 0 : 8 - groups;
  if (missing < 0) return null;
  const full = [...left, ...Array(missing).fill("0"), ...right];
  return full.slice(0, 4).map((g) => Number.parseInt(g || "0", 16).toString(16)).join(":");
}

// The visitor as an address, or the /64 of an IPv6 address. null if there is no usable address.
export function visitorAddress(raw: string | undefined): string | null {
  if (!raw) return null;
  let address = raw.trim().replace(/%.*$/, "");
  // An IPv4 address seen through an IPv6 socket.
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1];
  if (mapped) address = mapped;
  const version = isIP(address);
  if (version === 4) return address;
  if (version === 6) return ipv6Prefix(address);
  return null;
}

// On Vercel the visitor's address is in x-forwarded-for, which Vercel overwrites itself, so a visitor can't fake it
// (https://vercel.com/docs/headers/request-headers). Everywhere else headers are ignored and the socket is the visitor.
export function visitorOf(req: Request): string {
  const raw = process.env.VERCEL
    ? String(req.headers["x-forwarded-for"] ?? "").split(",")[0]
    : req.socket.remoteAddress;
  // Without a usable address everyone shares one bucket: stricter, never a way around the limit.
  return bucket("visitor", visitorAddress(raw) ?? "unknown");
}

export const personOf = (keyName: string) => bucket("person", keyName);

export type SpeedCheck = { ok: true } | { ok: false; retryAfterSeconds: number };

// Counts one start for this bucket in the current minute, in one statement, so copies of the app running at the same
// time can't both see room for one more. The same statement deletes windows older than an hour (an index scan).
export async function takeStart(bucketId: string): Promise<SpeedCheck> {
  const { rows } = await pool.query<{ counted: boolean; retry_after: number }>(
    `WITH old AS (
       DELETE FROM speed_limits WHERE window_start < now() - interval '1 hour'
     ), hit AS (
       INSERT INTO speed_limits AS s (bucket, window_start, count) VALUES ($1, date_trunc('minute', now()), 1)
       ON CONFLICT (bucket, window_start) DO UPDATE SET count = s.count + 1 WHERE s.count < $2
       RETURNING 1
     )
     SELECT EXISTS (SELECT 1 FROM hit) AS counted,
            ceil(extract(epoch FROM date_trunc('minute', now()) + interval '1 minute' - now()))::int AS retry_after`,
    [bucketId, speedLimit.perMinute],
  );
  const row = rows[0]!;
  return row.counted ? { ok: true } : { ok: false, retryAfterSeconds: Math.max(1, row.retry_after) };
}
