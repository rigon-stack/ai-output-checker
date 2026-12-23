// The site with the real gate (gate/gate.mjs, not the fake one) and a fake Ollama.
import { after, before, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { everything, useOwnSchema } from "./own-schema.js";

const schema = await useOwnSchema();
const { app } = await import("../src/app.js");
const { pool } = await import("../src/db.js");
const { speedLimit } = await import("../src/limits.js");
speedLimit.perMinute = 1_000_000;

const SECRET = "a-test-secret-that-is-long-enough-1234";
let ollama: Server;
let server: Server;
let baseUrl: string;
let gate: { url: string; process: ChildProcess; out: string };
let explainOk = true;
const logs: string[] = [];

const listen = (s: Server) => new Promise<number>((resolve) => s.listen(0, "127.0.0.1", () => resolve((s.address() as AddressInfo).port)));

async function startGate(ollamaUrl: string) {
  const free = createServer();
  const port = await listen(free);
  await new Promise((r) => free.close(r));
  const child = spawn(process.execPath, [fileURLToPath(new URL("../gate/gate.mjs", import.meta.url))], {
    env: { PATH: process.env.PATH, GATE_SECRET: SECRET, GATE_PORT: String(port), OLLAMA_URL: ollamaUrl },
  });
  gate = { url: `http://127.0.0.1:${port}`, process: child, out: "" };
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (d) => (gate.out += d));
  for (let i = 0; i < 200 && !gate.out.includes("ready"); i++) await new Promise((r) => setTimeout(r, 25));
}

before(async () => {
  // Every rule is broken; gemma quotes the marked word in the wrong case.
  ollama = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : null;
    if (req.url === "/api/ps") return void res.end(JSON.stringify({ models: [{ name: "d3:4b" }, { name: "gemma4:e4b" }] }));
    if (req.url === "/v1/systemone") {
      return void res.end(JSON.stringify({ answers: Object.fromEntries(Object.keys(body.questions).map((k) => [k, { choice: "broken" }])) }));
    }
    const word = /marker\w+/i.exec(body.messages[1].content)?.[0] ?? "hello";
    const content = explainOk
      ? JSON.stringify(Object.fromEntries(body.format.required.map((n: string) => [n, { words: word.toUpperCase(), reason: `It says ${word}.` }])))
      : `not json ${word}`;
    res.end(JSON.stringify({ message: { content } }));
  });
  const ollamaUrl = `http://127.0.0.1:${await listen(ollama)}`;
  await startGate(ollamaUrl);
  process.env.GATE_URL = gate.url;
  server = createServer(app);
  baseUrl = `http://127.0.0.1:${await listen(server)}`;
  process.env.GATE_SECRET = SECRET;
  for (const name of ["log", "warn", "error"] as const) mock.method(console, name, (...args: unknown[]) => void logs.push(inspect(args, { depth: 10 })));
});
beforeEach(() => {
  explainOk = true;
});
after(async () => {
  mock.restoreAll();
  gate.process.kill();
  ollama.closeAllConnections();
  await new Promise((r) => ollama.close(r));
  await new Promise((r) => server.close(r));
  await pool.end();
  await schema.drop();
});

type Body = Record<string, any>;
async function call(method: string, path: string, body?: unknown) {
  const res = await fetch(baseUrl + path, { method, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: (await res.json()) as Body };
}
async function until(id: string, state: string): Promise<Body> {
  for (let i = 0; i < 200; i++) {
    const { body } = await call("GET", `/web/checks/${id}`);
    if (body.state === state) return body;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`never ${state}`);
}

test("partial, explained again, done, saved and not saved", async () => {
  for (const save_text of [true, false]) {
    const word = `Marker${save_text}Word`;
    explainOk = false;
    const made = await call("POST", "/web/checks", { text: `Says ${word} once.`, rules: ["no kg"], save_text });
    assert.equal(made.status, 202);
    await until(made.body.id, "partial");
    explainOk = true;
    assert.equal((await call("POST", `/web/checks/${made.body.id}/explain`)).status, 202);
    const done = await until(made.body.id, "done");
    assert.deepEqual(done.broken, [{ rule: 0, reason: `It says ${word}.`, words: word }]);
    const kept = (await everything(pool)).includes(word);
    assert.equal(kept, save_text);
    assert.ok(!logs.join("\n").includes(word) && !gate.out.includes(word), "the word is in a log");
  }
});
