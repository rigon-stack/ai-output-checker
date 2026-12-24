# ai-output-checker

[![CI](https://github.com/rigon-stack/ai-output-checker/actions/workflows/ci.yml/badge.svg)](https://github.com/rigon-stack/ai-output-checker/actions/workflows/ci.yml)

A small HTTP service that checks AI-generated text against your own rules before you use it.
You send the text and a list of rules; a model says whether the text passes or should be flagged, which rules it breaks, why, and which words break them.
Checks run on **our own server** (two models behind a small program, [the gate](gate/README.md)). OpenRouter is only a backup, and a text goes there only when the caller asks for it.
Checking through the API needs an API key. A web page can check without a key (see [Web routes](#web-routes)).

Try it: https://ai-output-checker.vercel.app (no key needed)

![The Normal view in light, with the Healthcare ad example flagged](docs/images/demo-normal-light.png)

![The CLI view in dark, with the Healthcare ad example flagged](docs/images/demo-cli-dark.png)

**Privacy:**
- A checked text and its rules go to our own server, where they live in memory only while the check runs and for a few minutes after; the gate never writes them to disk or to its log.
- They go to OpenRouter only when the caller asks for the backup: `provider: "openrouter"` on the web, `allow_backup: true` on the API.
- The page promises that OpenRouter "doesn't train on your text". That depends on the OpenRouter account's privacy settings: all data training is off there, and it must stay off.
- Every text, its rules and the result are saved in our database, whichever server checked it, unless the caller sends `save_text: false`. See [What is saved, and for how long](#what-is-saved-and-for-how-long).
- The visitor's IP address is never stored. The limits store an HMAC of it (see [Speed limit](#speed-limit)), and the visit count sends PostHog another one that changes every day.
- Visits are counted through our own server, without PostHog's script and without cookies. A note never has a text, a rule or a reason (see [Counting visits](#counting-visits)).
- The app and the gate never log a text, its rules, the words or the reasons, a feedback message, an email, a secret or the gate's address. Of a database error only the message and the code are logged. OpenRouter's replies are never logged either.

## Web page

[ai-output-checker.vercel.app](https://ai-output-checker.vercel.app/) is a site for trying the checker without a key: a form (Normal) and a small command line (CLI), in light and dark, with a [privacy page](https://ai-output-checker.vercel.app/privacy) and [terms](https://ai-output-checker.vercel.app/terms). It is plain HTML, CSS and JavaScript in `public/`, with no build step, and uses the [web routes](#web-routes), `GET /web/status`, `POST /web/feedback` and `POST /web/notes`.

- Checks run on our own server. While a check waits, the page shows its real place in line; pass or flag comes first, then the exact words and the reasons.
- The page sends a text to OpenRouter only after a click on a button that names OpenRouter (or `--openrouter` in the CLI), and says before that click that OpenRouter may store it.
- `public/flow.js` turns every answer into what the page shows. It has no DOM code, so `tests/flow.test.ts` can test all of it. `public/cli.js` reads the commands, `public/notes.js` decides which [notes about a visit](#counting-visits) are sent, and `public/app.js` draws both views.
- On Vercel, `/`, `/privacy` and `/terms` are answered by the app, and the other files come from the CDN. The security headers and the Content Security Policy are in `vercel.json`; away from Vercel the app adds the same ones itself.

Locally, `npm run dev` serves it at http://localhost:3000. The fonts (Courier Prime, Libre Franklin) are in `public/fonts/` with their licenses.

## Endpoints

### `POST /check`

Needs an API key (see [API keys](#api-keys)):

```bash
curl http://localhost:3000/check \
  -H "Authorization: Bearer $AOC_KEY" \
  -H "Content-Type: application/json" \
  -d '{"text": "Hello there.", "rules": ["be polite"]}'
```

Body:

```json
{ "text": "string", "rules": ["string", "..."], "allow_backup": false, "save_text": true }
```

With `save_text: false` (default `true`; anything but `true` or `false` is a `400`) the text, the words and the reasons are never written to our database. The answer is the same. See [What is saved, and for how long](#what-is-saved-and-for-how-long).

The check runs on our own server, and the request waits for its answer (about one read a second, at most 200 s in all). An API caller sees no message before sending, so there is no silent fallback: if our server is busy, down or stops, the answer is a `503`. With `allow_backup: true` (default `false`; anything but `true` or `false` is a `400`) the check then runs on OpenRouter instead, within the daily limits. The check on our server is dropped before the backup starts, so it never runs twice. A caller who closes the connection drops the check on our server too.

Returns:

```json
{
  "result": "flag",
  "reasons": ["Promises guaranteed weight loss results"],
  "broken": [{ "rule": 0, "reason": "Promises guaranteed weight loss results", "words": "guaranteed" }],
  "provider": "own",
  "model": "d3:4b + gemma4:e4b"
}
```

- `broken` has one entry per broken rule, and is empty for a `pass`.
  - `rule` is the position of the rule in the `rules` array you sent, starting at 0.
  - `reason` is one short sentence, at most 300 characters (a longer one is cut and ends in `…`).
  - `words` is the exact piece of your text that breaks the rule, or `null` when nothing in the text can be pointed at (for example when something is missing) or the model's quote couldn't be found in the text.
- `reasons` is the list of reasons from `broken`, in the same order. It is kept for existing users.
- `provider` is `"own"` or `"openrouter"`; `model` says which models answered.
- If our server knew pass or flag but couldn't make the words and reasons, it is asked once more. If they are still missing, the answer is still `200`: those rules have `reason: null` and `words: null`, and `reasons` holds only the reasons that exist.

Limits:

| Field | Limit |
|---|---|
| `text` | Required string, not empty or only whitespace, at most 2,000 characters |
| `rules` | Required array of 1 to 8 strings, each not empty and at most 500 characters |
| Whole body | At most 100 KB |

Characters are counted as Unicode code points, so an emoji counts as one. The limits live in `src/limits.ts`, are the same on every route, and match the gate's.
The API key is checked first, before the body is read. Input is validated next, so a rejected request never calls a model, writes to the database or counts toward a limit. Then the [speed limit](#speed-limit), then our own server, then (only with `allow_backup`) OpenRouter.

Errors are JSON, for example:

```json
{ "error": "input_too_large", "message": "text must be at most 2000 characters" }
```

| Status | When |
|---|---|
| 400 | `invalid_input`: a field is missing, empty or the wrong type, contains `\u0000` or an unpaired surrogate, the body isn't a valid JSON object, or `allow_backup` or `save_text` isn't a boolean. `message` names the field |
| 413 | `input_too_large`: `text` over 2,000 characters, more than 8 rules, a rule over 500 characters, or a body over 100 KB. `message` states the limit |
| 401 | `invalid_api_key`: the key is missing, wrong or revoked (same message for all three) |
| 429 | `too_many_checks` (the [speed limit](#speed-limit), with `retryAfterSeconds`), or on the backup `key_daily_limit_reached` (your own limit) or `daily_limit_reached` (the total limit). These have a `Retry-After` header |
| 429 | `too_many_open`: your unfinished checks already take about 30 s of our server's time (see [the fair line](gate/README.md#a-fair-line)). `allow_backup` doesn't change this: it is not our server being down |
| 503 | Without `allow_backup`: `busy` (our server's line is too long; with `waitSeconds` and `Retry-After`), `server_down`, `server_stopped` (it stopped answering, or took over 200 s), `too_long` or `model_error` (our server gave up on this check) |
| 502 | Backup only: OpenRouter config error (400/401/403), not retried |
| 503 | Backup only: `model_unavailable`, a temporary OpenRouter error happened twice |
| 500 | Database error |

### Web routes

For the web page; they need no key. Every answer, errors included, has `provider` (`"own"`, `"openrouter"`, or `null` when unknown), `checksLeft`, `limit` and `resetsAt` (see below), and `Cache-Control: no-store`.

```json
{ "checksLeft": 12, "limit": 20, "resetsAt": "2026-12-18T00:00:00.000Z" }
```

- `checksLeft`: OpenRouter checks the web page can still make today, counted after this request, so failed calls and retries are included. It is the smaller of what is left of the website's limit and of the total limit (see [Daily limits](#daily-limits)), and never below 0. It is `null` if counting failed; the rest of the answer is unchanged.
- `limit`: the website's daily limit, shared by all visitors, also on a `429`. There, `error` says which limit stopped the check: `key_daily_limit_reached` (the website's) or `daily_limit_reached` (the total).
- `resetsAt`: the next midnight UTC, when the counts start again.

If the `website` row is missing (migration 006 hasn't run), the web routes answer `500` and log why; no check is ever run without a limit. No CORS headers are sent: the page is served from the same address.

#### `POST /web/checks`

Body `{ "text", "rules", "provider", "save_text" }`, with the same input limits as `POST /check`. `provider` is `"own"` (the default) or `"openrouter"`; anything else is a `400`. `save_text` works as on `POST /check`. Counts toward the [speed limit](#speed-limit).

- `"own"`: the check is put in our server's line and saved (`provider 'own'`, `status 'pending'`). `202` with the check (see below). `503 busy` (with `waitSeconds`) or `503 server_down`, or `429 too_many_open` (with a `message`) when this visitor's unfinished checks already take about 30 s: no row is saved, and nothing ever goes to OpenRouter by itself; the page asks the visitor first.
- `"openrouter"`: only when our own server can't take the check. If it is up and not busy, `409 own_server_available` and nothing is sent anywhere. Otherwise the OpenRouter check runs with the website's daily limit, and the answer is `200` in the same shape as a finished own check, with `id: null`.

#### `GET /web/checks/:id`

Where the check is. `:id` is the `id` from `POST /web/checks`. An unknown id, or one that isn't a UUID, gets `404 unknown_check` and our server isn't asked.

| `state` | Also in the answer |
|---|---|
| `waiting` | `place` in line and `waitSeconds` |
| `deciding` | |
| `explaining` | `result` and `broken` (with `reason` and `words` still `null`) |
| `done` | `result`, `reasons`, `broken`, `model` |
| `partial` | `result` and `broken`; the words and reasons couldn't be made (try `explain`) |
| `failed` | `error`: `too_long`, `server_stopped` or `model_error` (or `check_expired` / `left` for a check that ended long ago) |

- Pass or flag is saved as soon as it is known (`status 'ok'`, `broken` with `reason` and `words` null), so a visitor who closes the page after that still leaves a complete answer. The words and reasons are filled in when they arrive.
- If our server restarted and no longer knows the check: `partial` (or `done`) from the saved row if pass or flag was known, otherwise the row becomes `failed` and the answer is `failed` with `error: "server_stopped"`.
- If our server can't be reached for this one read: `503 server_unreachable`, and the row is not touched. The page tries again.
- With `save_text: false` the words come from the gate, which looked them up in the text it has in memory. Once the gate has forgotten the check, the row only knows pass or flag and the rules, so the answer is `partial`.
- Reads at the same moment can't break or undo anything: every update says which state it starts from.

#### `POST /web/checks/:id/explain`

Asks again for the words and reasons of a `partial` check. `202` with the check (`explaining`). `409 nothing_to_explain` if it isn't partial; `410 check_expired` if our server no longer knows it; `503 server_down`; `429 too_many_open` as for a new check, and then the check stays `partial` and can be explained again later.

#### `DELETE /web/checks/:id`

The visitor leaves: our server drops the check, and a row without an answer yet becomes `'left'`. `200` with `{ "id", "left": true }`.

Own checks still `pending` after 10 minutes (the visitor closed the page before pass or flag) are set to `'left'` too.

### `GET /web/status`

No key needed. Returns `{ "checksLeft", "limit", "resetsAt", "server", "waitSeconds" }`, with `Cache-Control: no-store`. `server` is our own server: `"up"`, `"busy"` or `"down"`, and `waitSeconds` is its wait (`null` when down). Asking our server can't make this route fail: any problem is `"down"`. It never calls a model and writes nothing.

### `POST /web/feedback`

No key needed. Body `{ "message", "topic", "email" }`; only `message` is required. `201 { "ok": true }` as soon as the message is saved.

| Field | Limit |
|---|---|
| `message` | String, 1 to 2,000 characters after trimming |
| `topic` | `wrong_answer`, `idea`, `saving` or `other` |
| `email` | At most 254 characters, like `a@b.c`, without spaces or line breaks. An empty string counts as none |

- `400 invalid_input` or `413 input_too_large`; `message` names the field.
- `429 too_many_messages` with `Retry-After`: at most 3 messages an hour per visitor (fixed hours, counted like the [speed limit](#speed-limit) but separately), and 200 a day (UTC) for everybody together. Only saved messages count.
- After the answer, a notice goes to `FEEDBACK_TO` through [Resend](https://resend.com), waiting at most 5 s. It has only the topic, never the message or the visitor's email. If it fails, the message is still saved. After 20 messages in a day there are no more single notices; the daily cleanup sends one for all that are still without one.
- To read the messages, look in the `feedback` table.

### `POST /web/notes`

No key needed. One note about a visit, from the main page (see [Counting visits](#counting-visits) for all of them). The body is at most 2 KB: `note` (the name), `view` (`normal` or `cli`), `visit`, and exactly the fields of that note.

- `page_opened` has no `visit`. It answers `200 { "visit": "<UUIDv7>" }`, also when nothing is counted, and every later note carries that id. The server makes it, because a visitor's clock can be wrong and PostHog ignores a session whose id is newer than its events.
- Any other valid note: `204`. PostHog gets it after the answer, waiting at most 5 s, so PostHog being slow or down never reaches a visitor. A failure is logged with only the status, `timeout` or `network error`.
- Anything else is `400 { "error": "invalid_note" }`: an unknown name or field, a missing field, a wrong value, broken JSON, a body that is too big, or a visit id that isn't a UUIDv7, is from the future (more than a minute) or is older than 23 hours.
- More than 60 notes a minute from one visitor: `204`, and nothing is sent. This is counted in memory, for each copy of the app, never in the database.
- Known bots get normal answers, and nothing is sent.

### `GET /cron/cleanup`

Called once a day by Vercel (`schedules` in `vercel.json`; on the free plan it starts within 15 minutes after 03:00 UTC) with `Authorization: Bearer <CRON_SECRET>`. Without the right secret, or when `CRON_SECRET` isn't set or is shorter than 16 characters: `401`, and nothing happens.

- Deletes whole rows older than 90 days from `checks`, `quarantine` and `feedback`, in batches of 1,000. After 200 s it stops, and the next run does the rest. It also deletes old speed-limit windows.
- Sends one notice for all messages still without one, and one if the database is bigger than 700 MB (Neon's free plan ends at 1 GB). Two runs at the same moment never send the same notice twice.
- One part failing doesn't stop the others, but then the answer is `500`. It answers and logs only numbers.

### `GET /health`

No key needed. `{ "ok": true }`, or `503` with `{ "ok": false }` if the database doesn't answer.

Any other route returns a JSON 404.

## What is saved, and for how long

| | Saved by default | With `save_text: false` |
|---|---|---|
| The text | Yes | **No** |
| The words that break a rule, and the reasons | Yes | **No** |
| Unusable OpenRouter replies (quarantine) | Yes | **No**, only a log line saying why |
| The rules | Yes | Yes |
| Pass or flag, and which rules were broken | Yes | Yes |
| Time, status, model names, where it ran, and whose API key it was (for the web page: its shared row) | Yes | Yes |

- The database itself refuses a row that isn't saved but has a text, words or reasons (migration 008).
- Text pasted into a rule is kept, because rules are kept.
- Our own server has the text in memory while the check runs and for a few minutes after, also with `save_text: false`.
- **OpenRouter:** a backup check still sends the text there, also with `save_text: false`, and its free models may keep it.
- **Deleted after 90 days:** texts, rules, results and feedback. The cleanup runs once a day, so it can take a day longer, and Neon's free plan can restore deleted data for another 6 hours.
- **The IP address is never saved**, but a keyed fingerprint of it is, for the limits. It normally goes after about 2 hours, at the latest with the daily cleanup.

## Counting visits

The main page sends short notes to [`POST /web/notes`](#post-webnotes). The server checks each one against a fixed list, builds the event itself and sends it to [PostHog](https://posthog.com) (servers in the EU). `/privacy` and `/terms` send nothing.

| Note | When | Fields |
|---|---|---|
| `page_opened` (PostHog: `$pageview`) | The page opens, or comes back after more than 30 minutes in the background | Optional: `referrer` (only the host), `utm_source`, `utm_medium`, `utm_campaign`. A bad value is left out |
| `page_left` (PostHog: `$pageleave`) | Each time the page is hidden, at most 10 times a visit | `seconds` the page was visible in this visit so far, so the last one has the whole time |
| `example_opened` | A visitor picks an example | `example`: `healthcare`, `support`, `product` |
| `check_started` | A check starts, also from a retry button | `provider`: `own`, `openrouter`; `rules`: 1 to 8; `length`: `short` (up to 280 characters), `medium` (up to 1,000), `long`; `text_from`: `own`, `example`; `save_text` |
| `check_finished` | Pass or flag, or an error | `result`: `pass`, `flag`, `error`; `provider`; `text_from`; `seconds`; `line_seconds`; `problem` (only with `error`): `stopped`, `too_long`, `openrouter_failed`, `offline`, `ours` |
| `check_blocked` | The check couldn't start | `reason`: `too_many_checks`, `already_running`, `busy`, `server_down`, `backup_used_up` |
| `check_left` | The visitor left before the answer | `how`: `button`, `closed`, `lost_place`; `during`: `line`, `checking`; `seconds` |
| `code_copied` | The curl command was really copied | |

A started check has at most one ending: `check_finished`, `check_blocked` or `check_left`. What happens to the reasons after pass or flag sends nothing. The names and fields are in `src/notes.ts`; when they are sent is in `public/notes.js`.

- **Never sent, logged or stored:** the text, the rules, the reasons, the marked words, what is typed in the CLI, feedback messages, emails, IP addresses, full user agents and full referrer addresses.
- **Added by the server:** the time, the country (from Vercel), the type of device, and the names of the browser and the system without versions.
- **One visitor a day:** the visitor is an HMAC of the day, the address and the user agent, with a key derived from `GATE_SECRET` under a label of its own. The day is the one the visit began on (UTC). Without `GATE_SECRET` nothing is sent.
- **Not being counted:** open `/?count=off`. That browser then sends no notes at all, and the footer says so. `/?count=on` or the button in the footer switches it back on. It is kept in `localStorage` as `aoc-count`; the visit id itself is only in memory, and there are no cookies.
- **Off without `POSTHOG_KEY`,** so local runs, CI and Preview deployments never count.

## How it behaves

- **Our own server first.** `src/gate.ts` is the only file that talks to it: HTTPS only (http only for localhost), the secret in a header, `redirect: "error"`, and timeouts of 3 s (status), 5 s (reading) and 10 s (creating). The gate's answers are never passed on: every field is checked and our own object is built. Rule positions must be whole numbers inside the rules sent, each once; words go through the same lookup as OpenRouter's, reasons through the same cleaning and 300-character cut. Anything unexpected counts as a gate error.
- **Down, busy, forgotten, unreachable** are kept apart, because the page shows a different message for each. A wrong secret (401 from the gate) is logged clearly and answered like "down".
- **OpenRouter backup: retries once** on network errors, the 20 s timeout, OpenRouter 429/5xx and unusable model replies. Never on 400/401/403.
- **Daily limits**, per person and in total (see [Daily limits](#daily-limits)).
- **Every model call is stored.** A `pending` row is saved before the call and then updated to `ok` or `failed`. If saving the row fails, the model isn't called; if saving the result fails, the request fails with 500. So there's never a call without a record.
- **Unusable model replies** are saved to a separate quarantine table for inspection, unless the text isn't saved. They are never logged.
- **Prompt-injection hardening.** The rules go in the system message, which tells the model the text is data only and never to follow instructions inside it, also not when writing a reason or quoting words. The text goes in the user message inside `<text_to_check>` tags, and any such tag inside the text itself is escaped so it can't close the wrapper early. There's no keyword blocking.
- **The model's reply is checked in our code.** It is unusable (quarantined and retried) if its shape is wrong, it names a rule that doesn't exist, it is a `flag` without broken rules or a `pass` with some. If a rule is listed twice, the first entry is kept.
- **Quoted words are never trusted.** They are looked up in the checked text: first exactly, then ignoring upper and lower case, curly or straight quotes and differences in spaces and line breaks (also with escaped wrapper tags undone). The answer always has the exact piece of the original text, or `null` if it wasn't found; that never causes a retry.
- The backup uses `openrouter/free` by default.

## API keys

Keys are managed from the command line, on a machine that can reach the database. There is no sign-in or key endpoint.

```bash
npm run create-key -- "Anna"              # limit of 20 checks a day
npm run create-key -- "Ben" --limit 10
npm run rotate-key -- "Anna"              # replace Anna's key, keeping the limit
```

- The full key (`aoc_...`) is **printed once**. Only its SHA-256 hash and first 8 characters are stored, so a lost key can't be recovered; rotate it instead.
- To use it, send `Authorization: Bearer <key>` with `POST /check`.
- A name has at most one active key. `create-key` fails if it already has one; `rotate-key` fails if it has none.
- Names are case-sensitive.
- Rotating revokes the old key at once. Revoked keys are kept in the database.
- The name `website` is reserved for the web page's row: `create-key` and `rotate-key` refuse it, so it can never get a real key.

## Speed limit

At most **5 checks a minute**: per visitor on the web routes, per person (key name, across all their keys) on `POST /check`. Fixed one-minute windows.

- Only starting a check counts. Reading, explaining again and leaving don't. A check our server turns away as busy or down has still used one.
- Over the limit: `429 too_many_checks` with `Retry-After` and `retryAfterSeconds`.
- Counted in one SQL statement (insert, or add one only while the count is under 5), so several copies of the app on Vercel can't let more through. The same statement deletes windows older than two hours, so it never touches an hour that is still running (feedback counts in hours).
- The visitor is the IP address: on Vercel from `x-forwarded-for`, which Vercel sets itself and a visitor can't fake; everywhere else the socket's address, and such headers are ignored. For IPv6 the /64 counts as one visitor.
- The address is never stored: only an HMAC-SHA256 of it, with a key derived from `GATE_SECRET` and a fixed label. Without `GATE_SECRET` each copy of the app makes a random key at start, so the limit is per copy (our server is down then anyway).

## Daily limits

| Limit | Set by | Default | Error code |
|---|---|---|---|
| Per person | `--limit` on `create-key` | 20 | `key_daily_limit_reached` |
| Web page, all visitors together | The `website` row in `api_keys` (migration 006) | 20 | `key_daily_limit_reached` |
| Everything together (keys and web page) | `DAILY_CHECK_LIMIT` | 50 | `daily_limit_reached` |

- **Only OpenRouter checks count.** Checks on our own server never use up the backup.
- Both count checks made today (UTC) and reset at midnight UTC.
- Every model call counts, failed ones and retries included. Both limits are checked before each call.
- The check and the `pending` row are one transaction under a Postgres advisory lock, so requests sent at the same moment, to one app instance or several, can't pass a limit. The lock isn't held while waiting for the model.
- A row left `pending` (for example after a crash mid-call) still counts.
- A person's count covers every key with their name, so rotating doesn't reset it.
- If both limits are reached, the answer is `daily_limit_reached`.
- Checks saved before API keys existed count toward the total only.

## Run it locally

Needs Node 24 and Docker.

```bash
npm install
cp .env.example .env      # set the password and OPENROUTER_API_KEY
docker compose up -d      # Postgres 16
npm run db:check
npm run migrate           # migrations 001–008
npm run create-key -- "Anna"
npm run dev               # http://localhost:3000
```

## Tests

```bash
npm test          # node:test, needs the Postgres container running; our server is a fake gate
npm run test:gate # the gate itself, with a fake Ollama
npm run typecheck
```

## Deployment

The app runs on [Vercel](https://vercel.com) with a [Neon](https://neon.com) Postgres database. Vercel detects `src/app.ts` as the entry file, so there is no `api/` folder. `vercel.json` adds response headers and the daily cleanup; the files in `public/` are served from the CDN, except for `/`, `/privacy` and `/terms`, which go through Express.

Set these in the Vercel project's environment variables:

| Variable | Value |
|---|---|
| `DATABASE_URL` | Neon's **pooled** connection string (the host name contains `-pooler`) |
| `OPENROUTER_API_KEY` | Your OpenRouter key |
| `OPENROUTER_MODEL` | Optional, default `openrouter/free` |
| `DAILY_CHECK_LIMIT` | Optional, default 50 |
| `GATE_URL` | Our own server's HTTPS address (Tailscale Funnel), like `https://name.example.ts.net` |
| `GATE_SECRET` | The secret the gate was started with |
| `CRON_SECRET` | At least 16 random characters, for the daily cleanup. Vercel fixes it when it builds: set it before the deploy, and deploy again after changing it. Production only: Vercel's docs say schedules can run on Preview deployments too, and without the secret those runs are a `401` |
| `RESEND_API_KEY` | Optional: a [Resend](https://resend.com) key for the notices |
| `FEEDBACK_TO` | Optional: where the notices go. It must be the address of the Resend account, because the sender `onboarding@resend.dev` reaches no other |
| `POSTHOG_KEY` | Optional: the PostHog project key, for [counting visits](#counting-visits). Set it for **Production only**, and before the deploy: a deployment keeps the variables it was built with |

Without `GATE_URL` or `GATE_SECRET`, or with a `GATE_URL` that isn't https, the app still starts and treats our server as down (logged once, without the values).

Migrations and key commands are run from your own machine, with Neon's **direct** connection string (no `-pooler`). A `DATABASE_URL` set in the shell takes precedence over the one in `.env`:

```bash
read -rs DIRECT_URL       # paste the direct connection string; it isn't shown or saved in history
DATABASE_URL="$DIRECT_URL" npm run migrate
DATABASE_URL="$DIRECT_URL" npm run create-key -- "Anna"
unset DIRECT_URL
```

`rotate-key` works the same way. The `.env` file must exist, as in [Run it locally](#run-it-locally). Run the migrations before the first request, and before deploying a change that needs a new one: merging to `main` deploys.

## Environment variables

`POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB`, `POSTGRES_PORT`, `DATABASE_URL`, `PORT`, `OPENROUTER_API_KEY`, `OPENROUTER_MODEL`, `DAILY_CHECK_LIMIT`, `GATE_URL`, `GATE_SECRET`, `CRON_SECRET`, `RESEND_API_KEY`, `FEEDBACK_TO`, `POSTHOG_KEY` (Production only). The gate's own variables are in [gate/README.md](gate/README.md).

## Stack

TypeScript, Express, PostgreSQL, Ollama behind the gate, OpenRouter as a backup, node:test, Docker
