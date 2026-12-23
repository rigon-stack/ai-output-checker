// npm run create-key -- "Anna" [--limit 10]
// npm run rotate-key -- "Anna"
import { parseArgs } from "node:util";
import { pool } from "./db.js";
import { createKey, KeyError, rotateKey } from "./keys.js";
import { describeError } from "./log.js";

const MAX_LIMIT = 2_147_483_647; // largest value of a Postgres INTEGER

function parse(args: string[]): { command: "create" | "rotate"; name: string; limit?: number } {
  const [command, ...rest] = args;
  if (command !== "create" && command !== "rotate") throw new KeyError("Expected create or rotate");
  let parsed;
  try {
    parsed = parseArgs({ args: rest, allowPositionals: true, options: { limit: { type: "string" } } });
  } catch (err) {
    throw new KeyError((err as Error).message);
  }
  const { values, positionals } = parsed;
  const name = positionals[0]?.trim();
  if (positionals.length !== 1 || !name) throw new KeyError(`Give exactly one name: npm run ${command}-key -- "Anna"`);
  if (values.limit === undefined) return { command, name };
  if (command === "rotate") throw new KeyError("rotate-key keeps the old limit and doesn't take --limit");
  const limit = Number(values.limit);
  if (!/^\d+$/.test(values.limit) || limit > MAX_LIMIT) {
    throw new KeyError(`--limit must be a whole number from 0 to ${MAX_LIMIT}`);
  }
  return { command, name, limit };
}

try {
  const { command, name, limit } = parse(process.argv.slice(2));
  const key = command === "create" ? await createKey(name, limit) : await rotateKey(name);
  console.log(`Key for ${name} (shown only this once, store it now):\n${key}`);
} catch (err) {
  console.error(err instanceof KeyError ? err.message : describeError(err));
  process.exitCode = 1;
} finally {
  await pool.end();
}
