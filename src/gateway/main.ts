import Fastify from "fastify";
import { env } from "../shared/env.ts";
import { q } from "../shared/db.ts";
import { models, providers, POLICIES } from "../shared/catalog.ts";
import { redis } from "../shared/redis.ts";
import { log } from "../shared/log.ts";
import { authenticate, watchConfig } from "./config.ts";
import { ApiError } from "./errors.ts";
import { chat } from "./chat.ts";
import { usage } from "./limits.ts";
import { health } from "./router.ts";
import { startTraceShipping } from "./trace.ts";

const app = Fastify({ logger: false, bodyLimit: 8 * 1024 * 1024, forceCloseConnections: true });

app.setErrorHandler((e: any, _req, reply) => {
  const err = e instanceof ApiError ? e
    : e.statusCode && e.statusCode < 500 ? new ApiError(e.statusCode, "invalid_request", e.message)
    : new ApiError(500, "internal_error", "Something went wrong inside the gateway.", "server_error");
  if (err.status === 500) log("gateway", "unexpected error", { error: e.stack });
  reply.code(err.status).headers(err.headers).send(err.body());
});

app.post("/v1/chat/completions", chat);

app.get("/v1/models", async (req) => {
  await authenticate(req.headers.authorization);
  const entry = (id: string, owner: string) => ({ id, object: "model", created: 0, owned_by: owner });
  return { object: "list", data: [entry("auto", "tomato"), ...POLICIES.map((p) => entry(p, "tomato")), ...models.map((m) => entry(m.id, m.provider))] };
});

/** A team's own live spend, straight from the counters that enforce the budget. */
app.get("/v1/usage", async (req) => usage(await authenticate(req.headers.authorization)));

/** Online quality signal for A/B tests: a score from 0 (bad) to 1 (good) for one trace. */
app.post("/v1/feedback", async (req) => {
  const team = await authenticate(req.headers.authorization);
  const b = req.body as any;
  if (typeof b?.trace_id !== "string" || typeof b?.score !== "number" || b.score < 0 || b.score > 1) throw new ApiError(400, "invalid_request", "Send {trace_id, score between 0 and 1, comment?}.");
  await q(`INSERT INTO feedback (trace_id, team_id, score, comment) VALUES ($1,$2,$3,$4)
           ON CONFLICT (trace_id) DO UPDATE SET score = $3, comment = $4 WHERE feedback.team_id = $2`, [b.trace_id, team.id, b.score, b.comment ?? null]);
  return { ok: true };
});

app.get("/healthz", async () => ({ ok: true, service: "gateway", providers: [...providers.keys()], models: health() }));

await watchConfig();
const stopTraces = startTraceShipping();
// The dashboard runs in another process, so publish breaker states where it can read them.
const publishHealth = () => redis.set("tomato:health", JSON.stringify(health()), "EX", 30).catch(() => {});
await publishHealth();
const healthTimer = setInterval(publishHealth, 3_000);

await app.listen({ port: env.gatewayPort, host: "0.0.0.0" });
log("gateway", "listening", { port: env.gatewayPort, providers: [...providers.keys()] });

process.on("SIGTERM", async () => { clearInterval(healthTimer); await app.close(); await stopTraces(); process.exit(0); });
