// Control plane: everything humans and test tools configure. It is never on the request path;
// if it goes down, the gateway keeps serving with what it already knows.
import Fastify, { type FastifyRequest } from "fastify";
import { readFileSync } from "node:fs";
import { timingSafeEqual } from "node:crypto";
import { env } from "../shared/env.ts";
import { q } from "../shared/db.ts";
import { announceConfigChange, redis, STREAMS } from "../shared/redis.ts";
import { allModels, models, POLICIES, providers } from "../shared/catalog.ts";
import { newApiKey, newId, sha256 } from "../shared/ids.ts";
import { variablesIn } from "../shared/template.ts";
import { log } from "../shared/log.ts";
import { evalReport, experimentReport, getTrace, listTraces, overview, shadowReport, spendByTeam, teamsWithUsage } from "./metrics.ts";
import { handleMcp } from "./mcp.ts";

class HttpError extends Error { status: number; constructor(status: number, message: string) { super(message); this.status = status; } }
const app = Fastify({ logger: false, bodyLimit: 1024 * 1024, forceCloseConnections: true });
// Some clients send "Content-Type: application/json" with no body; treat that as {}.
app.addContentTypeParser("application/json", { parseAs: "string" }, (_req, body, done) => {
  if (!body) return done(null, {});
  try { done(null, JSON.parse(body as string)); } catch { done(new HttpError(400, "The body is not valid JSON."), undefined); }
});
app.setErrorHandler((e: any, _req, reply) => {
  const duplicate = e.code === "23505", invalid = ["23514", "23503", "22P02", "22003"].includes(e.code);
  const status = e.status ?? e.statusCode ?? (duplicate ? 409 : invalid ? 400 : 500);
  if (status === 500) log("control", "unexpected error", { error: e.stack });
  reply.code(status).send({ error: { message: duplicate ? "That name is already taken." : invalid ? "A value is out of range or refers to something that does not exist." : status === 500 ? "Something went wrong." : e.message } });
});

function isAdmin(req: FastifyRequest) {
  const given = Buffer.from(sha256((req.headers.authorization ?? "").replace(/^Bearer\s+/i, "")));
  return !!env.adminToken && timingSafeEqual(given, Buffer.from(sha256(env.adminToken)));
}
const admin = async (req: FastifyRequest) => { if (!isAdmin(req)) throw new HttpError(401, "Admin token required."); };
/** The dashboard can be public to read. It only ever shows PII-redacted data. */
const viewer = async (req: FastifyRequest) => { if (!env.publicDashboard) await admin(req); };
const read = { preHandler: viewer }, write = { preHandler: admin };

// ---------------------------------------------------------------- Test hooks from the brief
if (env.evalHooks) {
  app.post("/api/eval/team", async (req) => {
    const b = (req.body ?? {}) as any;
    const n = (v: any, fallback: number) => (v === undefined || v === null ? fallback : Number(v));
    const rpm = n(b.rpm, 600), budget = n(b.budget_inr, 50);
    if (!(rpm >= 0) || !(budget >= 0)) throw new HttpError(400, "rpm and budget_inr must be numbers of 0 or more.");
    if (b.blocked_topics != null && !Array.isArray(b.blocked_topics)) throw new HttpError(400, "blocked_topics must be a list.");
    const id = newId("team"), key = newApiKey();
    await q("INSERT INTO teams (id, name, budget_inr, blocked_topics) VALUES ($1,$2,$3,$4)", [id, `eval-team-${id.slice(-8)}`, budget, (b.blocked_topics ?? []).map(String)]);
    await q("INSERT INTO api_keys (id, team_id, key_hash, prefix, rpm) VALUES ($1,$2,$3,$4,$5)", [newId("key"), id, sha256(key), key.slice(0, 10), Math.floor(rpm)]);
    return { api_key: key, team_id: id };
  });
  app.get("/api/eval/providers", async () => ({ providers: [...providers.keys()] }));
}

// ---------------------------------------------------------------- Teams and keys
app.get("/api/me", async (req) => ({ admin: isAdmin(req), public_dashboard: env.publicDashboard, eval_hooks: env.evalHooks }));
app.get("/api/catalog", read, async () => ({ policies: POLICIES, models: allModels.map((m) => ({ ...m, available: models.includes(m) })), usd_inr: env.usdInr }));
app.get("/api/teams", read, teamsWithUsage);

const TEAM_FIELDS = ["name", "policy", "budget_inr", "token_budget", "blocked_topics", "cache_enabled", "cache_threshold", "cache_ttl_s", "shadow_model", "shadow_pct", "experiment"];
function teamValues(b: any) {
  const fields = TEAM_FIELDS.filter((f) => b?.[f] !== undefined);
  if (b?.policy && !POLICIES.includes(b.policy)) throw new HttpError(400, `policy must be one of ${POLICIES.join(", ")}.`);
  if (b?.cache_threshold !== undefined && !(b.cache_threshold >= 0.5 && b.cache_threshold <= 1)) throw new HttpError(400, "cache_threshold must be between 0.5 and 1.");
  if (b?.cache_ttl_s !== undefined && !(b.cache_ttl_s >= 1)) throw new HttpError(400, "cache_ttl_s must be at least 1.");
  if (b?.shadow_model && !models.some((m) => m.id === b.shadow_model)) throw new HttpError(400, "shadow_model is not an available model.");
  if (b?.experiment) {
    const ok = b.experiment.name && Array.isArray(b.experiment.variants) && b.experiment.variants.length >= 2 && b.experiment.variants.every((v: any) => v.name && v.weight > 0 && (v.model || v.promptVersion));
    if (!ok) throw new HttpError(400, "experiment needs a name and 2+ variants, each with name, weight, and a model or promptVersion.");
    const unknown = b.experiment.variants.find((v: any) => v.model && !models.some((m) => m.id === v.model));
    if (unknown) throw new HttpError(400, `Experiment model '${unknown.model}' is not available.`);
  }
  return { fields, values: fields.map((f) => (f === "experiment" && b[f] ? JSON.stringify(b[f]) : b[f] === "" ? null : b[f])) };
}
app.post("/api/teams", write, async (req) => {
  const b = req.body as any;
  if (!b?.name) throw new HttpError(400, "name is required.");
  const { fields, values } = teamValues(b);
  const id = newId("team");
  const [team] = await q(`INSERT INTO teams (id, ${fields.join(", ")}) VALUES ($1, ${fields.map((_, i) => `$${i + 2}`).join(", ")}) RETURNING *`, [id, ...values]);
  return team;
});
app.patch<{ Params: { id: string } }>("/api/teams/:id", write, async (req) => {
  const { fields, values } = teamValues(req.body);
  if (!fields.length) throw new HttpError(400, "Nothing to change.");
  const [team] = await q(`UPDATE teams SET ${fields.map((f, i) => `${f} = $${i + 2}`).join(", ")} WHERE id = $1 RETURNING *`, [req.params.id, ...values]);
  if (!team) throw new HttpError(404, "Team not found.");
  await announceConfigChange();
  return team;
});
app.post<{ Params: { id: string } }>("/api/teams/:id/keys", write, async (req) => {
  const b = req.body as any, key = newApiKey(), id = newId("key");
  await q("INSERT INTO api_keys (id, team_id, name, key_hash, prefix, rpm) VALUES ($1,$2,$3,$4,$5,$6)", [id, req.params.id, b?.name || "default", sha256(key), key.slice(0, 10), b?.rpm ?? 60]);
  return { id, api_key: key, note: "Shown once. Only a hash is stored." };
});
app.patch<{ Params: { id: string } }>("/api/keys/:id", write, async (req) => {
  await q("UPDATE api_keys SET rpm = $2 WHERE id = $1", [req.params.id, (req.body as any)?.rpm]);
  await announceConfigChange();
  return { ok: true };
});
app.delete<{ Params: { id: string } }>("/api/keys/:id", write, async (req) => {
  await q("UPDATE api_keys SET revoked_at = now() WHERE id = $1", [req.params.id]);
  await announceConfigChange();
  return { ok: true };
});

// ---------------------------------------------------------------- Routing policies
app.get("/api/routes", read, () => q("SELECT * FROM routes ORDER BY name"));
app.put<{ Params: { name: string } }>("/api/routes/:name", write, async (req) => {
  const b = req.body as any;
  if (!POLICIES.includes(b?.policy)) throw new HttpError(400, `policy must be one of ${POLICIES.join(", ")}.`);
  const unknown = (b.models ?? []).find((m: string) => !allModels.some((x) => x.id === m));
  if (unknown) throw new HttpError(400, `Unknown model '${unknown}'.`);
  const [r] = await q("INSERT INTO routes (name, policy, models) VALUES ($1,$2,$3) ON CONFLICT (name) DO UPDATE SET policy = $2, models = $3 RETURNING *", [req.params.name, b.policy, b.models ?? []]);
  await announceConfigChange();
  return r;
});
app.delete<{ Params: { name: string } }>("/api/routes/:name", write, async (req) => {
  await q("DELETE FROM routes WHERE name = $1", [req.params.name]);
  await announceConfigChange();
  return { ok: true };
});

// ---------------------------------------------------------------- Prompt registry
app.get("/api/prompts", read, async () => {
  const rows = await q(`SELECT p.*, COALESCE(json_agg(json_build_object('version',v.version,'template',v.template,'notes',v.notes,'created_at',v.created_at) ORDER BY v.version DESC) FILTER (WHERE v.version IS NOT NULL),'[]') AS versions
    FROM prompts p LEFT JOIN prompt_versions v ON v.prompt_name = p.name GROUP BY p.name ORDER BY p.name`);
  const history = await q("SELECT * FROM prompt_promotions ORDER BY id DESC LIMIT 50");
  return rows.map((p) => ({ ...p, versions: p.versions.map((v: any) => ({ ...v, variables: variablesIn(v.template) })), promotions: history.filter((h) => h.prompt_name === p.name) }));
});
app.post("/api/prompts", write, async (req) => {
  const b = req.body as any;
  if (!/^[\w-]{1,64}$/.test(b?.name ?? "")) throw new HttpError(400, "name may use letters, digits, - and _.");
  await q("INSERT INTO prompts (name, description) VALUES ($1,$2)", [b.name, b.description ?? ""]);
  return { ok: true };
});
/** Versions are never edited, only added. That is what makes "which version was live?" answerable. */
app.post<{ Params: { name: string } }>("/api/prompts/:name/versions", write, async (req) => {
  const b = req.body as any;
  if (!b?.template) throw new HttpError(400, "template is required.");
  const [v] = await q(`INSERT INTO prompt_versions (prompt_name, version, template, notes)
    SELECT $1, COALESCE(max(version),0) + 1, $2, $3 FROM prompt_versions WHERE prompt_name = $1 RETURNING version`, [req.params.name, b.template, b.notes ?? ""]);
  await announceConfigChange();
  return v;
});
/** Promote = move one pointer and tell the gateways. No deploy, and rollback is the same call. */
app.post<{ Params: { name: string } }>("/api/prompts/:name/promote", write, async (req) => {
  const version = Number((req.body as any)?.version), name = req.params.name;
  if (!(await q("SELECT 1 FROM prompt_versions WHERE prompt_name = $1 AND version = $2", [name, version])).length) throw new HttpError(404, "That version does not exist.");
  const [before] = await q("SELECT production_version FROM prompts WHERE name = $1", [name]);
  await q("UPDATE prompts SET production_version = $2 WHERE name = $1", [name, version]);
  await q("INSERT INTO prompt_promotions (prompt_name, from_version, to_version) VALUES ($1,$2,$3)", [name, before.production_version, version]);
  await announceConfigChange();
  return { prompt: name, from: before.production_version, to: version };
});

// ---------------------------------------------------------------- Evals
app.get("/api/datasets", read, () => q("SELECT * FROM datasets ORDER BY name"));
app.put<{ Params: { name: string } }>("/api/datasets/:name", write, async (req) => {
  const cases = (req.body as any)?.cases;
  if (!Array.isArray(cases) || !cases.length || cases.some((c: any) => c.input === undefined || c.expected === undefined)) throw new HttpError(400, "cases must be a list of {input, variables?, expected, grader?}.");
  await q("INSERT INTO datasets (name, cases) VALUES ($1,$2) ON CONFLICT (name) DO UPDATE SET cases = $2", [req.params.name, JSON.stringify(cases)]);
  return { ok: true, cases: cases.length };
});
app.get("/api/evals", read, () => q("SELECT * FROM eval_runs ORDER BY created_at DESC LIMIT 30"));
app.get<{ Params: { id: string } }>("/api/evals/:id", read, async (req) => {
  const r = await evalReport(req.params.id);
  if (!r) throw new HttpError(404, "Run not found.");
  return r;
});
app.post("/api/evals", write, async (req) => {
  const b = req.body as any;
  const versions: number[] = [...new Set<number>((b?.versions ?? []).map(Number))].sort((x, y) => x - y), chosen: string[] = [...new Set<string>(b?.models ?? [])];
  if (!versions.length || !chosen.length) throw new HttpError(400, "Pick at least one version and one model.");
  const unknown = chosen.find((m) => !models.some((x) => x.id === m));
  if (unknown) throw new HttpError(400, `Model '${unknown}' is not available.`);
  const have = await q("SELECT version FROM prompt_versions WHERE prompt_name = $1 AND version = ANY($2)", [b.prompt, versions]);
  if (have.length !== versions.length) throw new HttpError(400, "One of those prompt versions does not exist.");
  if (!(await q("SELECT 1 FROM datasets WHERE name = $1", [b.dataset])).length) throw new HttpError(400, "Dataset not found.");
  const id = newId("run");
  await q("INSERT INTO eval_runs (id, prompt_name, versions, models, dataset) VALUES ($1,$2,$3,$4,$5)", [id, b.prompt, versions, chosen, b.dataset]);
  await redis.xadd(STREAMS.evals, "*", "d", JSON.stringify({ run_id: id }));
  return { id, status: "queued" };
});

// ---------------------------------------------------------------- Observability
app.get("/api/metrics", read, (req) => overview(Math.min(Math.max(Number((req.query as any).hours) || 24, 1), 720)));
app.get("/api/spend", read, (req) => {
  const p = (req.query as any).period ?? "today";
  if (!["today", "yesterday", "this_month"].includes(p)) throw new HttpError(400, "period must be today, yesterday or this_month.");
  return spendByTeam(p);
});
app.get("/api/traces", read, (req) => listTraces(req.query as any));
app.get<{ Params: { id: string } }>("/api/traces/:id", read, async (req) => {
  const t = await getTrace(req.params.id);
  if (!t) throw new HttpError(404, "Trace not found. New traces take about a second to appear.");
  return t;
});
app.get("/api/shadow", read, shadowReport);
app.get("/api/experiments", read, experimentReport);

// ---------------------------------------------------------------- MCP server (read-only tools)
app.post("/mcp", read, async (req, reply) => {
  const result = await handleMcp(req.body);
  return result ? reply.send(result) : reply.code(202).send();
});
app.get("/mcp", async (_req, reply) => reply.code(405).header("allow", "POST").send({ error: { message: "This MCP server answers POST requests only." } }));

// ---------------------------------------------------------------- Admin UI: static files, no build step
const files: Record<string, [string, string]> = { "/": ["index.html", "text/html"], "/app.js": ["app.js", "text/javascript"], "/style.css": ["style.css", "text/css"] };
for (const [path, [name, type]] of Object.entries(files)) {
  app.get(path, (_req, reply) => reply.type(`${type}; charset=utf-8`).header("cache-control", "no-cache").send(readFileSync(new URL(`../../public/${name}`, import.meta.url))));
}
app.get("/api/healthz", async () => { await q("SELECT 1"); return { ok: true, service: "control" }; });

if (!env.adminToken) log("control", "ADMIN_TOKEN is not set, so every admin action is refused");
await app.listen({ port: env.controlPort, host: "0.0.0.0" });
log("control", "listening", { port: env.controlPort, eval_hooks: env.evalHooks });
process.on("SIGTERM", async () => { await app.close(); process.exit(0); });
