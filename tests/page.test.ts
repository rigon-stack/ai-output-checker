import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { app } from "../src/app.js";
import { pool } from "../src/db.js";
import * as limits from "../src/limits.js";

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
  assert.match(html, /<script src="\/app\.js" type="module"><\/script>/);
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

test("GET /sitemap.xml holds the three pages", async () => {
  const res = await fetch(`${baseUrl}/sitemap.xml`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /^(application|text)\/xml/);
  const xml = await res.text();
  assert.deepEqual([...xml.matchAll(/<loc>(.*?)<\/loc>/g)].map((m) => m[1]), ["", "privacy", "terms"].map((p) => `https://ai-output-checker.vercel.app/${p}`));
});

test("no page has inline styles, scripts or handlers: the security header would drop them silently", async () => {
  for (const file of ["index.html", "privacy.html", "terms.html"]) {
    const html = await readFile(new URL(file, PUBLIC), "utf8");
    assert.doesNotMatch(html, /\sstyle\s*=/i, file);
    assert.doesNotMatch(html, /<style/i, file);
    assert.doesNotMatch(html, /\son[a-z]+\s*=/i, file);
    assert.doesNotMatch(html, /<script(?![^>]*\ssrc=)/i, file);
  }
});

test("/privacy and /terms: headers, title, canonical link, links, and nothing left to fill in", async () => {
  const home = await fetch(`${baseUrl}/`);
  await home.arrayBuffer();
  const security = ["content-security-policy", "x-content-type-options", "referrer-policy", "x-frame-options", "cross-origin-opener-policy", "permissions-policy"];
  for (const name of security) assert.ok(home.headers.get(name), name);
  for (const [path, title, other] of [["/privacy", "Privacy", "/terms"], ["/terms", "Terms", "/privacy"]] as const) {
    const res = await fetch(baseUrl + path);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /^text\/html/);
    for (const name of security) assert.equal(res.headers.get(name), home.headers.get(name), `${path} ${name}`);
    const html = await res.text();
    assert.ok(html.includes(`<title>${title} | ai-output-checker</title>`));
    assert.ok(html.includes(`<link rel="canonical" href="https://ai-output-checker.vercel.app${path}">`));
    assert.match(html, /<meta name="description" content="[^"]{50,160}">/);
    assert.equal(html.match(/<h1\b/g)?.length, 1);
    assert.match(html, /<time datetime="\d{4}-\d\d-\d\d">/);
    assert.ok(html.includes('href="mailto:aioutputchecker@gmail.com"') && html.includes('<a class="name" href="/"') && html.includes(`<a href="${other}">`));
    assert.doesNotMatch(html, /\{\{|\}\}|\.dc\.html|TODO|lorem|\[[A-Z]/i);
  }
  const main = await readFile(new URL("index.html", PUBLIC), "utf8");
  assert.ok(main.includes('<a href="/privacy">Privacy</a><a href="/terms">Terms</a>'));
});

test("vercel.json sends every page the same Content Security Policy, with and without .html", async () => {
  const { headers } = JSON.parse(await readFile(new URL("../vercel.json", import.meta.url), "utf8")) as { headers: { source: string; headers: { key: string; value: string }[] }[] };
  const pages = headers.filter((h) => h.source !== "/(.*)");
  assert.deepEqual(pages.map((h) => h.source).sort(), ["/", "/index.html", "/privacy", "/privacy.html", "/terms", "/terms.html"]);
  assert.equal(new Set(pages.map((h) => JSON.stringify(h.headers))).size, 1);
  // Word for word: counting visits goes through our own server, so nothing had to be allowed for it.
  assert.deepEqual(pages[0]!.headers, [{ key: "Content-Security-Policy", value: "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" }]);
});

test("not being counted: the link on the privacy page, and the quiet line in the footer, hidden until it is needed", async () => {
  assert.ok((await readFile(new URL("privacy.html", PUBLIC), "utf8")).includes('<a href="/?count=off">Open this link</a>'));
  const footer = /<footer.*<\/footer>/s.exec(await readFile(new URL("index.html", PUBLIC), "utf8"))![0];
  assert.match(footer, /<p id="uncounted"[^>]* hidden>Visits from this browser aren't counted\. <button type="button" id="count-again">Count them again<\/button><\/p>/);
  // Only the main page sends notes.
  for (const file of ["text-page.js", "theme-buttons.js", "theme.js"]) assert.doesNotMatch(await readFile(new URL(file, PUBLIC), "utf8"), /notes/, file);
});

test("the page counts with the same limits as the API", async () => {
  const flow = await import(new URL("flow.js", PUBLIC).href);
  assert.deepEqual(
    [flow.MAX_TEXT, flow.MAX_RULES, flow.MAX_RULE, flow.CHECKS_PER_MINUTE, flow.MAX_MESSAGE, flow.MAX_EMAIL],
    [limits.MAX_TEXT_CHARS, limits.MAX_RULES, limits.MAX_RULE_CHARS, limits.speedLimit.perMinute, limits.MAX_MESSAGE_CHARS, limits.MAX_EMAIL_CHARS],
  );
  for (const text of ["", "abc", "😀é", "e\u0301", "\ud83d"]) assert.equal(flow.charCount(text), limits.charCount(text));
  const html = await readFile(new URL("index.html", PUBLIC), "utf8");
  const topics = [...html.matchAll(/name="topic" value="(\w+)"/g)].map((m) => m[1]);
  assert.deepEqual(topics.sort(), [...limits.FEEDBACK_TOPICS].sort());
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
    ["/flow.js", /javascript/],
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
    assert.doesNotMatch(text, /posthog\.com|ph[cx]_/i, `${file} contains an address or a key of PostHog`);
  }
  // The page stores only the theme, the view, and that this browser isn't counted.
  const js = (await Promise.all(files.filter((f) => f.endsWith(".js")).map((f) => readFile(new URL(f, PUBLIC), "utf8")))).join("\n");
  const stored = [...js.matchAll(/(?:storage\.set|setItem)\('([^']+)'/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(stored)].sort(), ["aoc-count", "aoc-theme", "aoc-view"]);
});
