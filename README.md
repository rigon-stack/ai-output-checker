# ai-output-checker

[![CI](https://github.com/rigon-stack/ai-output-checker/actions/workflows/ci.yml/badge.svg)](https://github.com/rigon-stack/ai-output-checker/actions/workflows/ci.yml)

A small HTTP service that checks AI-generated text against your own rules before you use it.
You send the text and a list of rules; a model (via OpenRouter) says whether the text passes or should be flagged, and why. Every check is saved to Postgres.

## Endpoints

### `POST /check`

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
Input is validated before anything else, so a rejected request never calls the model, writes to the database or counts toward the daily limit.

Errors are JSON, for example:

```json
{ "error": "input_too_large", "message": "text must be at most 10000 characters" }
```

| Status | When |
|---|---|
| 400 | `invalid_input`: a field is missing, empty or the wrong type, or the body isn't a valid JSON object. `message` names the field |
| 413 | `input_too_large`: `text` over 10,000 characters, more than 20 rules, a rule over 500 characters, or a body over 100 KB. `message` states the limit |
| 429 | The daily limit is reached (`Retry-After` header included) |
| 502 | OpenRouter config error (400/401/403), not retried |
| 503 | `model_unavailable`: a temporary model error happened twice |
| 500 | Database error |

### `GET /health`

`{ "ok": true }`, or `503` with `{ "ok": false }` if the database doesn't answer.

Any other route returns a JSON 404.

## How it behaves

- **Retries once** on network errors, the 20 s timeout, OpenRouter 429/5xx and unusable model replies. Never on 400/401/403.
- **Daily limit** (`DAILY_CHECK_LIMIT`, default 50). Failed model calls count toward it too, and it's re-checked before a retry.
- **Every check is stored.** If saving fails, the request fails with 500, so there's never a check without a record.
- **Unusable model replies** are saved to a separate quarantine table for inspection.
- **Prompt-injection hardening.** The rules go in the system message, which tells the model the text is data only and never to follow instructions inside it. The text goes in the user message inside `<text_to_check>` tags, and any such tag inside the text itself is escaped so it can't close the wrapper early. There's no keyword blocking.
- Uses `openrouter/free` by default. There's no auth yet.

## Run it locally

Needs Node ≥ 20.6 and Docker.

```bash
npm install
cp .env.example .env      # set the password and OPENROUTER_API_KEY
docker compose up -d      # Postgres 16
npm run db:check
npm run migrate           # migrations 001–003
npm run dev               # http://localhost:3000
```

## Tests

```bash
npm test          # node:test, needs the Postgres container running
npm run typecheck
```

## Environment variables

`POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB`, `POSTGRES_PORT`, `DATABASE_URL`, `PORT`, `OPENROUTER_API_KEY`, `OPENROUTER_MODEL`, `DAILY_CHECK_LIMIT`

## Stack

TypeScript, Express, PostgreSQL, OpenRouter, node:test, Docker
