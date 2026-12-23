import { readFileSync } from "node:fs";
import type { RequestHandler } from "express";

interface Rule {
  source: string;
  headers: { key: string; value: string }[];
}

// The headers of vercel.json, for `npm run dev` and the tests, so a page behaves there as it does on Vercel. A source
// is one exact address, or "/(.*)" for all of them.
export function vercelHeaders(): RequestHandler {
  const config = JSON.parse(readFileSync(new URL("../vercel.json", import.meta.url), "utf8")) as { headers: Rule[] };
  return (req, res, next) => {
    for (const { source, headers } of config.headers) {
      if (source !== "/(.*)" && source !== req.path) continue;
      for (const { key, value } of headers) res.set(key, value);
    }
    next();
  };
}
