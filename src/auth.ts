import type { RequestHandler } from "express";
import { findActiveKey, type ApiKey } from "./keys.js";

// Lets the request through only with an active API key, leaving it in res.locals.apiKey.
// Runs before the body is parsed. Missing, wrong and revoked keys all get the same answer.
export const requireApiKey: RequestHandler = async (req, res, next) => {
  const token = /^Bearer +(\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
  const apiKey: ApiKey | null = token ? await findActiveKey(token) : null;
  if (!apiKey) {
    res.status(401).json({ error: "invalid_api_key", message: "Missing or invalid API key" });
    return;
  }
  res.locals.apiKey = apiKey;
  next();
};
