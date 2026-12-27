# Tomato AI Platform

One OpenAI-compatible gateway in front of several LLM providers, for all of Tomato's product teams. It routes, falls back, caches, redacts personal data, enforces budgets, versions prompts, runs evals and traces every request. A refund agent runs on top of it to prove it works.

**Live link:** https://tomato-ai-platform-65cb.onrender.com

```bash
curl $URL/v1/chat/completions -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"model": "auto", "stream": true, "messages": [{"role": "user", "content": "Hello"}]}'
```

Any OpenAI SDK works by changing only `base_url` and `api_key`.

## Test logins

Nothing on the live link needs an account.

| To do this | Use |
|---|---|
| View dashboards, traces, prompts and evals | No login. Reading is open |
| Call the gateway | A team key. In the [Playground](https://tomato-ai-platform-65cb.onrender.com/#playground), press **Create demo key**, or `curl -X POST $URL/api/eval/team -H "Content-Type: application/json" -d '{"rpm": 60, "budget_inr": 5}'` |
| Try the [refund agent](https://tomato-ai-platform-65cb.onrender.com/#agent) | No login. Use the order ids below |
| Change teams, prompts, evals or experiments | **Admin sign-in** with the `ADMIN_TOKEN`. It is shared privately, never in this repo. Locally, it is the value in your `.env` |

| Mock order | Say | Expected result |
|---|---|---|
| `TOM-1003` | The idli was missing | ₹80 refund, the price of the item |
| `TOM-1002` | It came late | ₹112 refund, 25% of the order |
| `TOM-1005` | It never arrived | ₹220 refund, the full order |
| `TOM-1004` | I got the wrong order | Goes to a human, because it is above ₹2,000 |
| `TOM-1006` | An item was missing | Refused, because it is older than 48 hours |

Each order can be refunded once, and all orders pass the 48-hour limit in time. **Reset mock orders** on the agent page makes them fresh again.

## Architecture

[ARCHITECTURE.md](ARCHITECTURE.md) has the request path, the data model and the trade-offs. In short:

```mermaid
flowchart LR
  App[Product teams] --> N[nginx]
  UI[Admin UI, MCP clients] --> N
  N --> G[Gateway<br/>data plane]
  N --> C[Control plane]
  N --> A[Refund agent]
  A -->|HTTP, team key| G
  E[Eval runner] -->|HTTP, team key| G
  G --> P1[Gemini] & P2[Groq] & P3[Cloudflare]
  G <-->|limits, exact cache| R[(Redis)]
  G <-->|semantic cache| PG[(Postgres + pgvector)]
  G -.->|after the response| Q[[Redis Streams]]
  Q --> W[Trace worker] --> PG
  Q --> E
  C --> PG
  C -.->|config changed| R -.-> G
```

| Service | Folder | Job |
|---|---|---|
| Gateway | `src/gateway` | The hot path. Start at `chat.ts`; it reads top to bottom in request order. |
| Control plane + UI | `src/control`, `public` | Teams, keys, budgets, routes, prompts, dashboards, test hooks, MCP server |
| Trace worker | `src/trace-worker` | Queue to Postgres, in batches, exactly-once billing |
| Eval runner | `src/eval-runner` | Eval runs and shadow traffic |
| Refund agent | `src/agent` | Reference app. It has no provider keys. |

Each service is its own process and shares nothing in memory with the others. `docker compose up` runs one container per service. The free deployment runs the same five processes in one container, because Render's free plan gives one always-on instance.

**Stack:** TypeScript run directly by Node 22 (no build step), Fastify, Postgres 16 with pgvector, Redis 7. Runtime dependencies: `fastify`, `pg`, `ioredis`, `ajv`, `ajv-formats`.

## Run it

```bash
cp .env.example .env            # add at least two provider keys and an ADMIN_TOKEN
docker compose up --build       # http://localhost:8080
```

No keys? Set `MOCK_PROVIDERS=true` in `.env` and run `docker compose --profile mock up --build`.

Without Docker, with Postgres 16 + pgvector and Redis running locally: `npm ci && npm run dev`.

**Deploy for free:** in [Render](https://dashboard.render.com), choose New > Blueprint, pick this repo, and paste the provider keys. `render.yaml` creates the web service, Postgres and Redis. Your `ADMIN_TOKEN` is generated; find it under the service's Environment tab.

## Feature status

As of 27 Dec 2026. "Working" means built, tested and checked on the live link with real models.

| Feature | Status |
|---|---|
| M1 to M8, the must-haves | **Working** |
| G1 Admin UI | **Working** |
| G2 Load test: 50 streams, p95 overhead under 50 ms | **Met on a 4-core machine** (10.6 ms). **Not met on the free live machine**, which has 0.1 CPU. See [Known limits](#known-limits) |
| G3 Shadow traffic | **Working** |
| Bonus: MCP server, A/B routing, Hindi PII | **Working** |
| Mistral as a fourth provider | Built, off on the live link: its free mode does not include API calls |

What each one does and where to find it:

| | Requirement | How | Where |
|---|---|---|---|
| M1 | Gateway | SSE streaming, tool calls, Gemini, Groq and Cloudflare (Mistral optional), per-team hashed keys | `gateway/chat.ts`, `provider.ts` |
| M2 | Routing, resilience | `cheapest`, `fastest` (live latency), `best`; retry with backoff and jitter, fallback, circuit breaker, chaos header | `gateway/router.ts`, `breaker.ts` |
| M3 | Budgets, limits | Atomic Lua check of rpm, ₹ and tokens; in-flight reservations; billed from the provider's own counts | `gateway/limits.ts` |
| M4 | Semantic cache | Exact match, then pgvector similarity with safety checks; threshold and TTL per team | `gateway/cache.ts`, `cache-safety.ts` |
| M5 | Guardrails | PII redaction, two-layer blocked topics, JSON schema check with one repair | `shared/pii.ts`, `gateway/topics.ts`, `schema.ts` |
| M6 | Prompts, evals | Immutable versions, promote = one pointer, versions x models comparison | `control/main.ts`, `eval-runner` |
| M7 | Observability | Async trace per request, p50/p95, error rate, spend by team | `gateway/trace.ts`, `trace-worker`, `control/metrics.ts` |
| M8 | Reference agent | 4 tools on mock orders, refund rules enforced in code | `agent` |
| G1 | Admin UI | Teams, keys, budgets, policies, prompts, evals, traces, playground | `public` |
| G2 | Load test | See below | `scripts/loadtest.ts` |
| G3 | Shadow traffic | Copy a % of requests to a candidate after responding, compare similarity, latency and cost | `eval-runner` |
| Bonus | MCP server | `POST /mcp`: "which team spent the most yesterday?" | `control/mcp.ts` |
| Bonus | A/B routing | Sticky split, latency, cost, error rate and feedback score per variant | `gateway/chat.ts` |
| Bonus | Hindi PII | Devanagari digits, numbers spoken as words, names | `shared/pii.ts` |

## API

**Gateway** (`Authorization: Bearer <team key>`)

| Call | Notes |
|---|---|
| `POST /v1/chat/completions` | `model` can be a model id, a policy (`cheapest`, `fastest`, `best`), a named route, or anything else, which follows the team policy. Extra field: `"prompt": {"name", "version"?, "variables"}` |
| `GET /v1/models`, `GET /v1/usage` | `usage` shows live spend and what is left |
| `POST /v1/feedback` | `{"trace_id", "score": 0..1}` |

| Request header | Effect |
|---|---|
| `X-Tomato-Chaos: fail-provider=<name>` | Treat that provider as failing, for this request only |
| `X-Tomato-Chaos: bad-json` | Corrupt the first JSON answer, to show the repair step |
| `X-Tomato-Cache: bypass` | Skip the cache |
| `X-Tomato-No-Fallback: true` | Use only the named model (evals do this) |
| `X-Tomato-Session: <id>` | Group traces, and keep a user in one A/B variant |

Responses carry `x-tomato-provider`, `-model`, `-route`, `-cache`, `-fallback`, `-attempts`, `-overhead-ms` and `-trace-id`.

| Error | Status and `code` |
|---|---|
| Too many requests | 429 `rate_limit_exceeded`, with `Retry-After` |
| Budget used up | 429 `budget_exceeded` or `token_budget_exceeded` |
| Blocked topic | 400 `blocked_topic` |
| JSON still wrong after the repair | 422 `schema_validation_failed` |
| Every provider failed or is busy | 503 `all_providers_failed`, 429 `providers_rate_limited` |

**Test hooks** (when `EVAL_HOOKS_ENABLED=true`): `POST /api/eval/team`, `GET /api/eval/providers`.

**Control plane:** `/api/teams`, `/api/routes`, `/api/prompts`, `/api/datasets`, `/api/evals`, `/api/metrics`, `/api/traces`, `/api/shadow`, `/api/experiments`. Reading is open when `PUBLIC_DASHBOARD=true`; changes need `ADMIN_TOKEN`.

## Tests and load test

```bash
npm test                         # needs local Postgres (database tomato_test) and Redis; no provider keys
npm run check                    # types
BASE_URL=https://... npm run smoke   # checks each requirement against a live link with real models
npm run loadtest                 # 50 concurrent streams; run the stack with MOCK_PROVIDERS=true
```

Measured on 27 Dec 2026 on a 4-core cloud VM, with 50 streams open at all times, 1,000 requests and 0 failures:

| | p50 | p95 | p99 |
|---|---|---|---|
| **Gateway overhead** | 2.0 ms | **10.6 ms** (target: under 50) | 15.6 ms |
| Time to first byte, seen by the client | 306 ms | 334 ms | 345 ms |
| Full stream | 1,058 ms | 1,094 ms | 1,102 ms |

Overhead is the gateway's own time before the first token. Waiting for a provider, an embedding or the topic classifier is excluded. The test uses the built-in fake provider (300 ms to first token, 20 ms per token), because free provider quotas are only a few requests a minute.

## Checked on the live link

`scripts/smoke.ts` passed 29 of 29 checks on 27 Dec 2026 with real Gemini, Groq and Cloudflare models, including each provider alone and a burst of 25 parallel requests. The first eval, 8 refund cases on each of 2 models:

| Prompt | gemini-3.1-flash-lite | gpt-oss-20b (Groq) |
|---|---|---|
| `refund-triage` v1, no policy | 75% | 50% |
| `refund-triage` v2, written policy | **100%** | 88% |

Eight cases are enough to show the difference between the prompts, not to rank the models.

## Choices worth knowing

- **Cost** uses published paid prices at ₹92 per dollar, even on free keys, so budgets behave as they would in production. Prices are in `config/models.json`.
- **`quality` scores** in that file are our starting estimates, not benchmarks. Use the eval runner to measure models on your own task.
- **PII stays redacted in the answer too.** The model only ever sees `[REDACTED_PHONE]`, so it cannot repeat the number.
- **If Redis is down**, limits fail open: requests are served and spend is still recorded once traces arrive.
- **If the topic classifier is down**, the word layer still blocks and the trace says the classifier was unavailable.

## AI usage log

This project was built with heavy use of AI, all on 27 Dec 2026.

| Tool | Used for |
|---|---|
| Claude Code (Claude Opus 5.6) | Wrote the code, tests, deployment files and documentation in this repo, working from the hackathon brief |
| The same tool | Ran the tests, the load test and the live checks, and fixed what they found |
| Gemini, Groq and Cloudflare models | Answer requests at run time. They wrote none of the code |

The author directed the work, chose to use only free APIs, created the provider accounts and keys, and deployed the app.

Problems found by testing the AI's own work:

- The dashboard's experiment query failed on an ambiguous column. The integration tests caught it.
- The first cache threshold, 0.90, missed real paraphrases, which score near 0.82. It is now 0.80, with a second check by a small model.
- Mistral was assumed to have a free API. The live check returned HTTP 402, so Cloudflare was added.
- The first live eval ran before the gateway was ready. It now waits, and a run with failed calls is marked failed, not scored.

Commits written with Claude carry a `Co-Authored-By` line.

## Known limits

- The free instance has 0.1 CPU and 512 MB. In a container with those limits, 50 streams at once all completed, but overhead rose to 101 ms at p50 and 595 ms at p95 because requests queue for the CPU. The table above needs about one full core. The container used 218 MB.
- Free provider quotas are small. When all are used up, the gateway returns `providers_rate_limited`.
- Breaker state lives in each gateway process. With several gateways, each one learns about an outage on its own.
- Names and street addresses in English are not redacted, only the patterns in the brief plus bank card numbers.
- The mock orders and `/agent/reset` are open to anyone, because the data is made up.

See [docs/WALKTHROUGH.md](docs/WALKTHROUGH.md) for how the main parts work and why.
