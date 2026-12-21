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
  assert.match(html, /<title>Check text against your own rules \| ai-output-checker<\/title>/);
  assert.match(html, /<script src="\/app\.js" defer><\/script>/);
});

test("the page has exactly one h1", async () => {
  const html = await (await fetch(`${baseUrl}/`)).text();
  assert.deepEqual(html.match(/<h1\b[^>]*>.*?<\/h1>/gs), ['<h1 class="title">Check your text against your own rules</h1>']);
});

test("the head has the canonical link and the Google verification line", async () => {
  const html = await (await fetch(`${baseUrl}/`)).text();
  const head = html.slice(0, html.indexOf("</head>"));
  assert.deepEqual(head.match(/<link rel="canonical"[^>]*>/g), ['<link rel="canonical" href="https://ai-output-checker.vercel.app/">']);
  // Google checks this line again from time to time: without it the site loses its Search Console access.
  const line = '<meta name="google-site-verification" content="NSVdt7DYUrTrPvfT1JjVBPFEjgTxC-Q7JG34D-s1hIk" />';
  assert.ok(head.split("\n").includes(line), "the google-site-verification line is missing or changed");
});

test("the description is the same in the normal, og: and twitter: tags", async () => {
  const html = await (await fetch(`${baseUrl}/`)).text();
  const description =
    "Paste an ad or any text, write your rules in plain words, and see which rules it breaks and the exact words that break them. Free, no login needed.";
  for (const tag of ['name="description"', 'property="og:description"', 'name="twitter:description"']) {
    const found = [...html.matchAll(new RegExp(`<meta ${tag} content="([^"]*)">`, "g"))].map((m) => m[1]);
    assert.deepEqual(found, [description], tag);
  }
});

test("GET /robots.txt allows everything and names the sitemap", async () => {
  const res = await fetch(`${baseUrl}/robots.txt`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /^text\/plain/);
  const text = await res.text();
  assert.match(text, /^User-agent: \*$/m);
  assert.doesNotMatch(text, /^Disallow:/im);
  assert.match(text, /^Sitemap: https:\/\/ai-output-checker\.vercel\.app\/sitemap\.xml$/m);
});

test("GET /sitemap.xml holds the one URL", async () => {
  const res = await fetch(`${baseUrl}/sitemap.xml`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /^(application|text)\/xml/);
  const xml = await res.text();
  assert.deepEqual([...xml.matchAll(/<loc>(.*?)<\/loc>/g)].map((m) => m[1]), ["https://ai-output-checker.vercel.app/"]);
});

test("the page has no inline styles: the security header would drop them silently", async () => {
  const html = await readFile(new URL("index.html", PUBLIC), "utf8");
  assert.doesNotMatch(html, /\sstyle\s*=/i);
  assert.doesNotMatch(html, /<style/i);
});

test("the Copy button is inside code-head, where app.js looks for it", async () => {
  const html = await readFile(new URL("index.html", PUBLIC), "utf8");
  // code-head holds no other div, so its first closing tag is its own.
  const heads = [...html.matchAll(/<div class="code-head">(.*?)<\/div>/gs)].map((m) => m[1]);
  assert.equal(heads.length, 1);
  const head = heads[0] ?? "";
  assert.doesNotMatch(head, /<div/);
  assert.match(head, /<button type="button" class="copy js-only">Copy<\/button>/);
  const js = await readFile(new URL("app.js", PUBLIC), "utf8");
  assert.ok(js.includes("querySelectorAll('.code-head .copy')"));
});

test("the three drafts are Flag, Flag, Pass", async () => {
  const html = await readFile(new URL("index.html", PUBLIC), "utf8");
  const drafts = html.match(/<li class="draft[^"]*">.*?<\/li>/gs) ?? [];
  assert.deepEqual(
    drafts.map((d) => /<span class="draft-verdict">(.*?)<\/span>/.exec(d)?.[1]),
    ["Flag", "Flag", "Pass"],
  );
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
