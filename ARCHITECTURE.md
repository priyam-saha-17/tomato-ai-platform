# Architecture

How the platform is put together, what it stores, and what we gave up to get there. For a step-by-step tour of the code, see [docs/WALKTHROUGH.md](docs/WALKTHROUGH.md).

## Diagram

Solid arrows happen while the caller waits. Dotted arrows happen after the caller has its answer, or on a config change.

```mermaid
flowchart LR
  App[Product teams] --> N[nginx]
  UI[Admin UI, MCP clients] --> N

  subgraph Data plane
    G[Gateway]
  end
  subgraph Control plane
    C[Control API, dashboard, MCP server]
  end
  subgraph Background
    W[Trace worker]
    E[Eval runner, shadow traffic]
  end

  N --> G
  N --> C
  N --> A[Refund agent]
  A -->|HTTP, team key| G
  E -->|HTTP, team key| G
  G --> P1[Gemini]
  G --> P2[Groq]
  G --> P3[Cloudflare]
  G <-->|limits, exact cache| R[(Redis)]
  G <-->|semantic cache, config on a miss| PG[(Postgres + pgvector)]
  G -.->|trace| R
  R -.->|streams| W
  R -.->|streams| E
  W --> PG
  C --> PG
  C -.->|config changed| R
  R -.->|pub/sub| G
```

The five processes (gateway, control, trace worker, eval runner, agent) share no memory. `docker compose` runs one container for each. The free Render deployment runs the same five in one container.

## Path of one request

```mermaid
sequenceDiagram
  participant T as Team
  participant G as Gateway
  participant R as Redis
  participant P as Provider
  participant W as Trace worker
  T->>G: POST /v1/chat/completions
  G->>G: check key, pick route, load prompt, redact PII
  G->>R: check rpm and budget, reserve cost (one Lua script)
  G->>G: blocked topics, then cache
  G->>P: call, retry or fall back until the first token
  P-->>G: tokens
  G-->>T: tokens
  Note over T,G: The hot path ends here
  G-)R: settle cost, store answer, queue trace
  R-)W: batch
  W-)W: write trace and ledger in one transaction
```

A cache hit skips the provider call. A blocked topic or a used-up budget stops the request before the provider.

## Data model

The full schema is in [db/001_schema.sql](db/001_schema.sql).

```mermaid
erDiagram
  teams ||--o{ api_keys : has
  teams ||--o{ traces : produces
  teams ||--o{ usage_monthly : "spends per month"
  teams ||--o{ semantic_cache : "owns, never shared"
  prompts ||--o{ prompt_versions : "immutable versions"
  prompts ||--o{ prompt_promotions : "promotion history"
  datasets ||--o{ eval_runs : "tested by"
  eval_runs ||--o{ eval_results : "one per version, model and case"
  traces ||--o| feedback : "rated by"
  traces ||--o| shadow_results : "compared in"
  shop_orders ||--o| shop_refunds : "at most one"
```

| Table | Holds | Worth knowing |
|---|---|---|
| `teams` | Policy, monthly ₹ and token budgets, blocked topics, cache settings, shadow and A/B settings | One row is a team's whole configuration |
| `api_keys` | SHA-256 of each key, rpm, revoked time | The key itself is shown once and never stored |
| `routes` | Named route, policy, allowed models | |
| `prompts`, `prompt_versions`, `prompt_promotions` | Templates and their history | `production_version` is a pointer. Promote and roll back only move it |
| `datasets`, `eval_runs`, `eval_results` | Test cases and scores | Each result links to its trace |
| `traces` | One row per request: model, tokens, cost, latency, attempts, guardrails, redacted text | Written only by the trace worker |
| `usage_monthly` | Spend ledger per team and month | Updated in the same transaction as `traces` |
| `feedback`, `shadow_results` | Scores, and candidate against primary | Used to compare models on live traffic |
| `semantic_cache` | Question, embedding, answer, expiry | Compared only within one team, scope and embedding model |
| `shop_orders`, `shop_refunds` | The refund agent's mock shop | `UNIQUE(order_id)` allows one refund per order |

`traces`, `usage_monthly` and the tables next to them use plain ids rather than foreign keys to `teams`, so the worker's inserts stay cheap and history does not depend on a team still existing.

Redis holds only what can expire or be rebuilt: rate and spend counters (reloaded from `usage_monthly`), the exact cache, the trace and job streams, and the "config changed" channel. Money is stored in whole micro-rupees everywhere.

## Trade-offs

| We chose | Instead of | What we gain | What it costs |
|---|---|---|---|
| Traces sent after the response | Writing them in the request | Logging cannot slow or fail a request | A long Redis outage loses traces |
| Limits fail open if Redis is down | Refusing every request | Teams stay online | Budgets are not enforced during that outage |
| Reserve an estimate, then settle | Charging only afterwards | Parallel requests cannot all spend the same last rupee | One request can still go slightly over |
| Breaker state in each gateway process | Shared in Redis | No network call per check | Several gateways each learn about an outage alone |
| Fallback only before the first token | Switching mid-stream | Two models' text is never mixed | A failure mid-answer reaches the client as an error |
| Buffering when a JSON schema is set | Streaming, then checking | The client never sees invalid JSON | The first token arrives later on those requests |
| A cache that treats doubt as a miss | A looser threshold | Fewer wrong answers | A lower hit rate, and sometimes one small model call |
| pgvector | A separate vector database | One database to run | Without an index, slow at millions of rows per scope |
| Redis Streams | Kafka | Redis is already there | Less room to grow, and queues share memory with the cache |
| Refund rules in code | Rules in the prompt | A customer cannot talk the agent past them | A policy change needs a code change |
| TypeScript on Node, no build step | Go or Rust | Fast to write and read | More CPU per streamed chunk |
| Everything in one free container | One host per service | Costs nothing | 0.1 CPU, so overhead rises under load |

## What breaks first at 10x

Provider quotas, then the gateway's CPU, then the semantic cache query, then trace writes, then the single Redis. The fix for each is in the [walkthrough](docs/WALKTHROUGH.md#what-breaks-first-at-10x-traffic).
