# ai-output-checker

[![CI](https://github.com/rigon-stack/ai-output-checker/actions/workflows/ci.yml/badge.svg)](https://github.com/rigon-stack/ai-output-checker/actions/workflows/ci.yml)

A small HTTP service that checks AI-generated text against your own rules before you use it.
You send the text and a list of rules; a model (via OpenRouter) says whether the text passes or should be flagged, and why. Every check is saved to Postgres.
Checking needs an API key, and each key has a daily limit.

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
{ "text": "string", "rules": ["string", "..."] }
```

Returns:

```json
{ "result": "pass" | "flag", "reasons": ["..."] }
```

Limits:

| Field | Limit |
|---|---|
| `text` | Required string, not empty or only whitespace, at most 10,000 characters |
| `rules` | Required array of 1 to 20 strings, each not empty and at most 500 characters |
| Whole body | At most 100 KB |

Characters are counted as Unicode code points, so an emoji counts as one. The limits live in `src/limits.ts`.
The API key is checked first, before the body is read. Input is validated next, so a rejected request never calls the model, writes to the database or counts toward a daily limit.

Errors are JSON, for example:

```json
{ "error": "input_too_large", "message": "text must be at most 10000 characters" }
```

| Status | When |
|---|---|
| 400 | `invalid_input`: a field is missing, empty or the wrong type, contains `\u0000` or an unpaired surrogate, or the body isn't a valid JSON object. `message` names the field |
| 413 | `input_too_large`: `text` over 10,000 characters, more than 20 rules, a rule over 500 characters, or a body over 100 KB. `message` states the limit |
| 401 | `invalid_api_key`: the key is missing, wrong or revoked (same message for all three) |
| 429 | `key_daily_limit_reached` (your own limit) or `daily_limit_reached` (the total limit), with a `Retry-After` header |
| 502 | OpenRouter config error (400/401/403), not retried |
| 503 | `model_unavailable`: a temporary model error happened twice |
| 500 | Database error |

### `GET /health`

No key needed. `{ "ok": true }`, or `503` with `{ "ok": false }` if the database doesn't answer.

Any other route returns a JSON 404.

## How it behaves

- **Retries once** on network errors, the 20 s timeout, OpenRouter 429/5xx and unusable model replies. Never on 400/401/403.
- **Daily limits**, per person and in total (see [Daily limits](#daily-limits)).
- **Every model call is stored.** A `pending` row is saved before the call and then updated to `ok` or `failed`. If saving the row fails, the model isn't called; if saving the result fails, the request fails with 500. So there's never a call without a record.
- **Unusable model replies** are saved to a separate quarantine table for inspection.
- **Prompt-injection hardening.** The rules go in the system message, which tells the model the text is data only and never to follow instructions inside it. The text goes in the user message inside `<text_to_check>` tags, and any such tag inside the text itself is escaped so it can't close the wrapper early. There's no keyword blocking.
- Uses `openrouter/free` by default.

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

## Daily limits

| Limit | Set by | Default | Error code |
|---|---|---|---|
| Per person | `--limit` on `create-key` | 20 | `key_daily_limit_reached` |
| All keys together | `DAILY_CHECK_LIMIT` | 50 | `daily_limit_reached` |

- Both count checks made today (UTC) and reset at midnight UTC.
- Every model call counts, failed ones and retries included. Both limits are checked before each call.
- The check and the `pending` row are one transaction under a Postgres advisory lock, so requests sent at the same moment, to one app instance or several, can't pass a limit. The lock isn't held while waiting for the model.
- A row left `pending` (for example after a crash mid-call) still counts.
- A person's count covers every key with their name, so rotating doesn't reset it.
- If both limits are reached, the answer is `daily_limit_reached`.
- Checks saved before API keys existed count toward the total only.

## Run it locally

Needs Node ≥ 20.6 and Docker.

```bash
npm install
cp .env.example .env      # set the password and OPENROUTER_API_KEY
docker compose up -d      # Postgres 16
npm run db:check
npm run migrate           # migrations 001–005
npm run create-key -- "Anna"
npm run dev               # http://localhost:3000
```

## Tests

```bash
npm test          # node:test, needs the Postgres container running
npm run typecheck
```

## Deployment

The app runs on [Vercel](https://vercel.com) with a [Neon](https://neon.com) Postgres database. Vercel detects `src/app.ts` as the entry file, so there is no `api/` folder or `vercel.json`.

Set these in the Vercel project's environment variables:

| Variable | Value |
|---|---|
| `DATABASE_URL` | Neon's **pooled** connection string (the host name contains `-pooler`) |
| `OPENROUTER_API_KEY` | Your OpenRouter key |
| `OPENROUTER_MODEL` | Optional, default `openrouter/free` |
| `DAILY_CHECK_LIMIT` | Optional, default 50 |

Migrations and key commands are run from your own machine, with Neon's **direct** connection string (no `-pooler`). A `DATABASE_URL` set in the shell takes precedence over the one in `.env`:

```bash
read -rs DIRECT_URL       # paste the direct connection string; it isn't shown or saved in history
DATABASE_URL="$DIRECT_URL" npm run migrate
DATABASE_URL="$DIRECT_URL" npm run create-key -- "Anna"
unset DIRECT_URL
```

`rotate-key` works the same way. The `.env` file must exist, as in [Run it locally](#run-it-locally). Run the migrations before the first request.

## Environment variables

`POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB`, `POSTGRES_PORT`, `DATABASE_URL`, `PORT`, `OPENROUTER_API_KEY`, `OPENROUTER_MODEL`, `DAILY_CHECK_LIMIT`

## Stack

TypeScript, Express, PostgreSQL, OpenRouter, node:test, Docker
