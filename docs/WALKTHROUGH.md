# Walkthrough

Read this next to the code. Each section names the file to open.

## Follow one request

Open `src/gateway/chat.ts`. A request goes through these steps in order.

1. **Authenticate** (`config.ts`). The key is hashed and looked up in an in-memory cache. Postgres is read only on a miss.
2. **Pick the route.** Known model name, then named route or policy, then the team's policy.
3. **Prompt registry.** If the body names a prompt, its production version becomes the system message.
4. **Redact PII** (`pii.ts`). From here on nothing downstream has the original text.
5. **Admit** (`limits.ts`). One Lua script checks requests per minute, rupees and tokens.
6. **Blocked topics** (`topics.ts`). Word match first, then a small classifier model.
7. **Cache** (`cache.ts`). Exact match, then semantic match.
8. **Call a provider** (`router.ts`). Retry, fall back, or stream.
9. **Check the JSON schema** (`schema.ts`), if one was asked for.
10. **Respond.** Then settle the budget, store the answer and emit the trace.

## Where does the hot path end?

At the line `The hot path ends here` in `chat.ts`. The client already has its last byte. What follows cannot slow it down:

- `settle()` replaces the budget reservation with the real cost.
- `store()` saves the answer in the cache.
- `emit()` pushes the trace onto an in-memory list. A timer ships the list to a Redis Stream every 200 ms, and the trace worker writes it to Postgres.

If Redis is down, the list holds 2,000 traces and then drops new ones. We lose traces, never requests.

## How does the circuit breaker open and close?

`breaker.ts`. There is one breaker per provider.

| State | Meaning | Leaves when |
|---|---|---|
| Closed | Calls go through | In the last 30 s there were 5 or more failures, and they are at least half of all calls |
| Open | Provider is skipped at once | 15 s pass |
| Half-open | Exactly one probe goes through | Probe succeeds: closed. Probe fails: open for twice as long, up to 2 minutes |

**Why both a count and a rate?** One failure out of one call is 100%, but means little. Six failures out of a thousand is a blip.

**What counts as a failure?** 5xx, network errors and timeouts. A rejected key, an unpaid plan or a retired model is a setup problem, so it rests for 10 minutes instead. A 429 means "busy", not "broken", so that one model rests until its limit resets, and other models at the same provider stay usable.

**Why does the chaos header not open the real breaker?** The header promises failure "for that request". Chaos failures go to a separate breaker per team, so a test cannot cause an outage for others.

## When is fallback safe in a stream?

`openStream()` in `router.ts` holds chunks back until the first real output. If the provider fails before that, nothing was sent and we try the next one. After the first token we cannot switch, because two models' text would be mixed. The client gets an error event and no `[DONE]`.

## How do you stop the cache from serving a wrong answer?

Similar text does not mean the same answer. Six layers, in `cache.ts` and `cache-safety.ts`:

1. **Isolation.** Every lookup filters by team id.
2. **Scope.** System prompt, earlier turns, route, prompt version, output format and sampling settings must be identical. Only the last question may differ.
3. **Never cached:** personal questions ("my order"), time-sensitive ones ("today"), anything with PII or tools, and answers that were cut off.
4. **Threshold.** 0.80 by default, set per team. On the live link, two wordings of the France question scored 0.82 with Gemini embeddings and 0.87 with Cloudflare's.
5. **Detail check.** Numbers, names, negation and opposites must agree. "Capital of France" and "capital of Germany" are close as vectors, but the names differ, so it is a miss.
6. **Second opinion.** If the two questions use the same key words, we reuse the answer. If any key word differs ("boil an egg", "fry an egg"), a small model must confirm they ask the same thing. No clear yes within 2.5 seconds means a miss.

A wrong miss costs a fraction of a rupee. A wrong hit costs trust. Every doubt becomes a miss.

## How do budgets stay correct under load?

Fifty requests at once could each see "₹1 left". Three things prevent that:

- The check and the update are one Lua script, which Redis runs without interruption.
- Each request reserves an estimated cost while it runs. Later requests see spent plus reserved.
- Afterwards the reservation is replaced by the cost of the provider's own token counts.

Money is stored in whole micro-rupees, so there is no decimal drift. Postgres keeps a ledger. If Redis loses its memory, `ensureCounters()` reloads it, so nobody gets a fresh budget.

One request can still go slightly over, because output length is unknown in advance. The next one is refused.

## Why does a redelivered trace not bill twice?

`trace-worker/main.ts`. The queue delivers at least once. The insert says `ON CONFLICT DO NOTHING`, and only rows that were really inserted are added to the ledger, in the same transaction.

## How does promotion work without a deploy?

A version is never edited. `prompts.production_version` is a pointer. Promoting updates it and publishes one Redis message; each gateway drops its config cache and reads the new pointer on the next request. Rollback is the same call.

## Why can't a customer talk the agent into a refund?

`agent/tools.ts`. The model chooses which tool to call. `issue_refund` runs the policy again and ignores the model's opinion: refund window, amount limit, one refund per order (a UNIQUE constraint in Postgres). A prompt can be argued with. An `if` cannot.

## What breaks first at 10x traffic?

In this order:

1. **Provider quotas.** Free tiers allow a few requests a minute. Fix: paid tiers, several keys, and a queue for batch work.
2. **The gateway's CPU.** One Node process does JSON work for every streamed chunk on one core, and the free instance has a tenth of one. Fix: more gateway processes behind nginx. They hold no important state, so this is only configuration.
3. **The semantic cache query.** It scans one team's rows within one scope. That is fine for thousands and slow for millions. Fix: an HNSW index with a fixed vector size per embedding model.
4. **Trace writes.** One worker inserts batches of 100. Fix: more workers, which consumer groups already support, then ClickHouse for the dashboard queries.
5. **Redis.** One small instance holds limits, cache and queues. Fix: split them, because a full cache should never threaten the limits.

With several gateways, breaker state should move to Redis, so they learn about an outage together.

## Questions you may get

**Why Postgres for vectors?** One database fewer to run. Lookups are filtered by team and scope first, so few rows are compared.

**Why Redis Streams and not Kafka?** Acknowledgement, consumer groups and redelivery are all we need, and Redis is already there.

**Why is the schema-checked stream buffered?** A stream cannot be taken back. We must see the whole JSON before the client does.

**Why skip the Aadhaar checksum?** A customer who mistypes one digit still typed almost all of a real number. Hiding too much is safer.

**Why is `max_tokens` raised to 256 for gpt-oss models?** They think before they answer, and thinking uses the same allowance. A small limit would return an empty answer.
