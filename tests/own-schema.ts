// A schema of its own for a test file, with all migrations, so tests about deleting and counting never touch other rows.
// Call it before importing anything from src/ (with a dynamic import): it points DATABASE_URL at the new schema.
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import pg from "pg";

export async function useOwnSchema(): Promise<{ drop: () => Promise<void> }> {
  const original = process.env.DATABASE_URL!;
  const schema = `test_${randomUUID().replace(/-/g, "")}`;
  const db = new pg.Client({ connectionString: original });
  await db.connect();
  await db.query(`CREATE SCHEMA ${schema}`);
  await db.query(`SET search_path TO ${schema}`);
  const dir = new URL("../migrations/", import.meta.url);
  for (const file of (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort()) {
    await db.query(await readFile(new URL(file, dir), "utf8"));
  }
  const url = new URL(original);
  url.searchParams.set("options", `-c search_path=${schema}`);
  process.env.DATABASE_URL = url.href;
  return {
    drop: async () => {
      await db.query(`DROP SCHEMA ${schema} CASCADE`);
      await db.end();
    },
  };
}

// Every row of every table of the schema, as text.
export async function everything(db: pg.Pool): Promise<string> {
  const { rows: tables } = await db.query<{ name: string }>(
    "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema() ORDER BY 1",
  );
  let all = "";
  for (const { name } of tables) {
    const { rows } = await db.query<{ row: string }>(`SELECT t::text AS row FROM ${name} t`);
    all += rows.map(({ row }) => `${name}: ${row}\n`).join("");
  }
  return all;
}
