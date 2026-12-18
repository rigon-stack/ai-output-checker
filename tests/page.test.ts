import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { app } from "../src/app.js";
import { pool } from "../src/db.js";

let server: Server;
let baseUrl: string;
const PUBLIC = new URL("../public/", import.meta.url);

before(async () => {
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  await pool.end();
});

test("GET / serves the web page", async () => {
  const res = await fetch(`${baseUrl}/`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /^text\/html/);
  const html = await res.text();
  assert.match(html, /<title>ai-output-checker: check AI text against your own rules<\/title>/);
  assert.match(html, /<script src="\/app\.js" defer><\/script>/);
});

test("the page's files are served with their types", async () => {
  for (const [path, type] of [
    ["/styles.css", /^text\/css/],
    ["/app.js", /javascript/],
    ["/fonts/courier-prime-700-latin.woff2", /^font\/woff2/],
    ["/icon.svg", /^image\/svg\+xml/],
  ] as const) {
    const res = await fetch(`${baseUrl}${path}`);
    assert.equal(res.status, 200, path);
    assert.match(res.headers.get("content-type") ?? "", type, path);
    await res.arrayBuffer();
  }
});

test("the API routes and the JSON 404 are unchanged by the page", async () => {
  const health = await fetch(`${baseUrl}/health`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });

  const missing = await fetch(`${baseUrl}/no-such-page`);
  assert.equal(missing.status, 404);
  assert.match(missing.headers.get("content-type") ?? "", /^application\/json/);
  assert.deepEqual(await missing.json(), { error: "This route doesnt exist" });

  const check = await fetch(`${baseUrl}/check`, { method: "POST" });
  assert.equal(check.status, 401);
  assert.match(check.headers.get("content-type") ?? "", /^application\/json/);
  await check.arrayBuffer();
});

test("public/ holds no API key: the only key-like text is YOUR_API_KEY", async () => {
  const files = (await readdir(PUBLIC, { recursive: true })).filter((f) => /\.(html|js|css|txt|svg)$/.test(f));
  assert.ok(files.includes("index.html") && files.includes("app.js"));
  for (const file of files) {
    const text = await readFile(new URL(file, PUBLIC), "utf8");
    assert.doesNotMatch(text, /aoc_[A-Za-z0-9_-]{8,}/, `${file} contains something like a real key`);
    assert.doesNotMatch(text, /Bearer (?!YOUR_API_KEY)/, `${file} sends a bearer token`);
    assert.doesNotMatch(text, /postgres(ql)?:\/\//, `${file} contains a connection string`);
  }
  // The page stores only the theme and the view.
  const js = await readFile(new URL("app.js", PUBLIC), "utf8");
  const stored = [...js.matchAll(/storage\.set\('([^']+)'/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(stored)].sort(), ["aoc-theme", "aoc-view"]);
});
