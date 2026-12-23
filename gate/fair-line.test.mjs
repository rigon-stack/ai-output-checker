// The fair line: how much of the line one visitor may take. Each test starts its own gate, because a gate learns its pace
// from finished checks, and these tests are about the expected times it starts with.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const SECRET = "a-test-secret-that-is-long-enough-1234";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ollama, ollamaUrl;
const running = [];
// What the fake Ollama does: hold = never answer d3, explain = gemma's answer ("ok", "bad" or "hold").
let mode = {};

before(async () => {
  ollama = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : null;
    const reply = (data) => res.end(JSON.stringify(data));
    if (req.url === "/api/ps") return reply({ models: [{ name: "d3:4b" }, { name: "gemma4:e4b" }] });
    if (req.url === "/v1/systemone") {
      if (mode.hold && body.state !== "Hello.") return;
      return reply({ answers: Object.fromEntries(Object.keys(body.questions).map((k) => [k, { choice: "broken" }])) });
    }
    if (mode.explain === "hold") return;
    if (mode.explain === "bad") return reply({ message: { content: "not json" } });
    reply({ message: { content: JSON.stringify(Object.fromEntries(body.format.required.map((n) => [n, { words: mode.words ?? null, reason: "Because." }]))) } });
  });
  await new Promise((r) => ollama.listen(0, "127.0.0.1", r));
  ollamaUrl = `http://127.0.0.1:${ollama.address().port}`;
});
after(() => {
  for (const gate of running) gate.kill();
  ollama.closeAllConnections();
  ollama.close();
});

const freePort = async () => {
  const s = createServer();
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
};

async function startGate(env = {}) {
  mode = {};
  const port = await freePort();
  const gate = spawn(process.execPath, [fileURLToPath(new URL("./gate.mjs", import.meta.url))], {
    env: { PATH: process.env.PATH, GATE_SECRET: SECRET, GATE_PORT: String(port), OLLAMA_URL: ollamaUrl, ...env },
  });
  running.push(gate);
  const it = { out: "" };
  gate.stdout.on("data", (d) => (it.out += d));
  gate.stderr.on("data", (d) => (it.out += d));
  it.call = async (method, path, body) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { Authorization: `Bearer ${SECRET}` }, body: body && JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  it.add = (check, visitor) => it.call("POST", "/jobs", { ...check, visitor });
  it.until = async (id, state) => {
    for (let i = 0; i < 200; i++) {
      const { body } = await it.call("GET", `/jobs/${id}`);
      if (body.state === state) return body;
      await sleep(10);
    }
    throw new Error(`never ${state}`);
  };
  for (let i = 0; i < 200 && !it.out.includes("ready"); i++) await sleep(25);
  return it;
}

const FULL = { text: "x".repeat(2000), rules: Array(8).fill("no y") }; // 32 s expected
const SHORT = { text: "Lose 10 KG now", rules: ["no kg"] }; // about 1.2 s
const status = (...answers) => answers.map((a) => a.status);

test("one check of full size is let in, a second one isn't; another visitor still gets in; room comes back", async () => {
  const gate = await startGate({ ABANDONED_MS: "1200" });
  mode = { hold: true };
  const first = await gate.add(FULL, "anna");
  assert.equal(first.status, 202);
  const second = await gate.add(FULL, "anna");
  assert.deepEqual([second.status, second.body], [429, { error: "too_many_open" }]);
  assert.equal((await gate.add(SHORT, "anna")).status, 429);
  assert.equal((await gate.call("GET", "/status")).body.waiting, 1);
  const other = await gate.add(SHORT, "ben");
  assert.equal(other.status, 202);

  // Left: the room is back at once. Dropped, because nobody asked about it: too.
  await gate.call("DELETE", `/jobs/${first.body.id}`);
  assert.deepEqual(status(await gate.add(FULL, "anna"), await gate.add(FULL, "anna")), [202, 429]);
  await sleep(2600);
  const again = await gate.add(FULL, "anna");
  assert.equal(again.status, 202);
  await gate.call("DELETE", `/jobs/${again.body.id}`);

  // Ended: a finished check takes no room, though it can still be read.
  mode = {};
  const quick = await gate.add(FULL, "anna");
  await gate.until(quick.body.id, "done");
  mode = { hold: true };
  assert.equal((await gate.add(FULL, "anna")).status, 202);
  // The visitor's code is in no answer and no log line.
  assert.ok(!gate.out.includes("anna") && !JSON.stringify([first, second, quick]).includes("anna"));
});

test("several short checks fit; the reasons a visitor waits for count too", async () => {
  const gate = await startGate();
  mode = { hold: true };
  const answers = [];
  for (let i = 0; i < 6; i++) answers.push(await gate.add(SHORT, "anna"));
  assert.deepEqual(status(...answers), Array(6).fill(202));

  const slow = await startGate();
  mode = { explain: "hold" };
  // Each explaining check is expected to take about 8 s more; four of them are over 30.
  for (let i = 0; i < 4; i++) await slow.until((await slow.add(SHORT, "anna")).body.id, "explaining");
  assert.equal((await slow.add(SHORT, "anna")).status, 429);
  assert.equal((await slow.add(SHORT, "ben")).status, 202);
});

test("too_many_open comes before busy, and a first check still needs room in the line", async () => {
  const gate = await startGate();
  mode = { hold: true };
  assert.deepEqual(status(await gate.add(FULL, "anna"), await gate.add(FULL, "ben")), [202, 202]);
  const [anna, carl] = [await gate.add(FULL, "anna"), await gate.add(FULL, "carl")];
  assert.deepEqual([anna.body.error, carl.body.error], ["too_many_open", "busy"]);
});

test("without visitor it works as before", async () => {
  const gate = await startGate();
  mode = { hold: true };
  const answers = [await gate.add(FULL), await gate.add(FULL), await gate.add(FULL)];
  assert.deepEqual(status(...answers), [202, 202, 503]);
  assert.equal(answers[2].body.error, "busy");
});

test("explain again: alone it is always let in; next to other checks it counts once, and refused it stays partial", async () => {
  // About 8 s for the reasons and 1.2 s for a short check: together under 10 if the check itself counts only once.
  const gate = await startGate({ VISITOR_SECONDS: "10" });
  mode = { explain: "bad" };
  const { id } = (await gate.add(SHORT, "anna")).body;
  await gate.until(id, "partial");
  mode = { hold: true, explain: "bad" };
  const short = await gate.add(SHORT, "anna");
  assert.equal((await gate.call("POST", `/jobs/${id}/explain`)).status, 202);
  await gate.until(id, "partial");
  await gate.call("DELETE", `/jobs/${short.body.id}`);

  const full = await gate.add(FULL, "anna");
  assert.equal(full.status, 202);
  const refused = await gate.call("POST", `/jobs/${id}/explain`);
  assert.deepEqual([refused.status, refused.body], [429, { error: "too_many_open" }]);
  assert.equal((await gate.call("GET", `/jobs/${id}`)).body.state, "partial");
  await gate.call("DELETE", `/jobs/${full.body.id}`);
  mode = { explain: "ok", words: "10 kg" };
  assert.equal((await gate.call("POST", `/jobs/${id}/explain`)).status, 202);
  // The words are the exact piece of the text, not the model's copy.
  assert.deepEqual((await gate.until(id, "done")).details, [{ rule: 0, words: "10 KG", reason: "Because." }]);

  // The only unfinished check is let in, even when it alone is over the limit.
  const strict = await startGate({ VISITOR_SECONDS: "1" });
  mode = { explain: "bad" };
  const only = (await strict.add(FULL, "anna")).body.id;
  await strict.until(only, "partial");
  assert.equal((await strict.call("POST", `/jobs/${only}/explain`)).status, 202);
});

test("a visitor that isn't 1 to 64 letters and digits is refused", async () => {
  const gate = await startGate();
  for (const visitor of ["", "a".repeat(65), "192.0.2.1", "a b", 7, null, {}]) assert.equal((await gate.add(SHORT, visitor)).status, 400, String(visitor));
  assert.equal((await gate.add(SHORT, "a".repeat(64))).status, 202);
});
