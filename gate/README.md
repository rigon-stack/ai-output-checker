# The gate

`gate.mjs` is the small program on our own server. It is the only way into that server: it checks the secret key, keeps one line of waiting checks, and asks the two models through Ollama. The app on Vercel talks to it only through `src/gate.ts`.

It needs nothing but Node. It **listens on 127.0.0.1 only**; Tailscale Funnel brings requests in over HTTPS. A text lives in memory while its check runs and for a short time after. It is never written to disk or to the log.

Every request needs `Authorization: Bearer <GATE_SECRET>`. Without it the answer is `401` and nothing else is read.

## Routes

| Route | What it does |
|---|---|
| `GET /status` | `{ ready, waiting, waitSeconds, busy }`: are both models loaded, and how long is the wait |
| `POST /jobs` | `{ text, rules }` → `202` with a new check and its place in line. `503 not_ready`, `503 busy` (with `waitSeconds`) when the wait would be over `MAX_WAIT_SECONDS`, `400`/`413` for bad input |
| `GET /jobs/:id` | Where the check is: `waiting`, `deciding`, `explaining`, `done`, `partial` or `failed`. `404 unknown_job` if it isn't known (gone, or the gate restarted) |
| `POST /jobs/:id/explain` | Ask again for the words and reasons of a `partial` check. `409 nothing_to_explain` otherwise |
| `DELETE /jobs/:id` | Leave the line, or forget a finished check |

A check is `{ id, state, place, waitSeconds, result, broken, details, error, models }`. The text and the rules never come back. The limits are the app's: text up to 2,000 characters, 1 to 8 rules of up to 500 characters each.

A check nobody has asked about for `ABANDONED_MS` loses its place. A finished check can be read for `KEEP_MS`.

## Environment variables

| Variable | Default |
|---|---|
| `GATE_SECRET` | none; required, at least 32 characters. The same value as the app's `GATE_SECRET` |
| `GATE_PORT` | `8787` |
| `OLLAMA_URL` | `http://127.0.0.1:11434` |
| `DECIDER_MODEL` | `d3:4b` |
| `EXPLAINER_MODEL` | `gemma4:e4b` |
| `RULES_PER_REQUEST` | `1` (rules sent to the decider in one request) |
| `MAX_WAIT_SECONDS` | `60` |
| `STEP_TIMEOUT_MS` | `60000` |
| `ABANDONED_MS` | `15000` |
| `KEEP_MS` | `300000` |
| `PING_MS` | `20000` |

## Tests

```bash
npm run test:gate   # node --test gate/gate.test.mjs, with a fake Ollama
```
