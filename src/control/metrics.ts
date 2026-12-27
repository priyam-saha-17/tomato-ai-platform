// Read-only questions about the trace store. The dashboard and the MCP server share these.
import { q } from "../shared/db.ts";
import { redis, month } from "../shared/redis.ts";

const rupees = (micro: number | null) => Number(micro ?? 0) / 1e6;
// "Error" means the platform failed (5xx). A 429 or a blocked topic is the platform doing its job.
const SUMMARY = `count(*)::int AS requests,
  count(*) FILTER (WHERE status >= 500)::int AS errors,
  count(*) FILTER (WHERE status = 429)::int AS limited,
  count(*) FILTER (WHERE error_code = 'blocked_topic')::int AS blocked,
  count(*) FILTER (WHERE fallback)::int AS fallbacks,
  count(*) FILTER (WHERE cache IN ('exact','semantic'))::int AS cache_hits,
  count(*) FILTER (WHERE cache IN ('exact','semantic','miss'))::int AS cache_lookups,
  count(*) FILTER (WHERE guardrails ? 'pii')::int AS redacted,
  percentile_cont(0.5) WITHIN GROUP (ORDER BY latency_ms) FILTER (WHERE status = 200) AS p50_ms,
  percentile_cont(0.95) WITHIN GROUP (ORDER BY latency_ms) FILTER (WHERE status = 200) AS p95_ms,
  percentile_cont(0.95) WITHIN GROUP (ORDER BY overhead_ms) FILTER (WHERE status = 200) AS overhead_p95_ms,
  COALESCE(sum(cost_micro),0)::bigint AS cost_micro,
  COALESCE(sum(prompt_tokens + completion_tokens),0)::bigint AS tokens`;

function shape(r: any) {
  const { cost_micro, ...rest } = r;
  return {
    ...rest, spend_inr: rupees(cost_micro),
    error_rate: r.requests ? r.errors / r.requests : 0,
    cache_hit_rate: r.cache_lookups ? r.cache_hits / r.cache_lookups : 0,
  };
}

export async function overview(hours: number) {
  const since = [new Date(Date.now() - hours * 3_600_000)];
  const bucketSeconds = hours <= 1 ? 60 : hours <= 24 ? 1_800 : 21_600;
  const [total, byTeam, byModel, series, cacheByTeam] = await Promise.all([
    q(`SELECT ${SUMMARY} FROM traces WHERE ts > $1`, since),
    q(`SELECT t.id AS team_id, t.name AS team, ${SUMMARY.replace(/\bstatus\b/g, "tr.status")} FROM traces tr JOIN teams t ON t.id = tr.team_id WHERE ts > $1 GROUP BY t.id, t.name ORDER BY sum(cost_micro) DESC, count(*) DESC LIMIT 50`, since),
    q(`SELECT provider, model, ${SUMMARY} FROM traces WHERE ts > $1 AND model IS NOT NULL GROUP BY provider, model ORDER BY count(*) DESC`, since),
    q(`SELECT to_timestamp(floor(extract(epoch FROM ts) / $2) * $2) AS at, ${SUMMARY} FROM traces WHERE ts > $1 GROUP BY 1 ORDER BY 1`, [...since, bucketSeconds]),
    q(`SELECT t.name AS team, count(*) FILTER (WHERE cache = 'exact')::int AS exact, count(*) FILTER (WHERE cache = 'semantic')::int AS semantic, count(*) FILTER (WHERE cache = 'miss')::int AS miss
       FROM traces tr JOIN teams t ON t.id = tr.team_id WHERE ts > $1 GROUP BY t.name HAVING count(*) FILTER (WHERE cache IN ('exact','semantic','miss')) > 0`, since),
  ]);
  const health = JSON.parse((await redis.get("tomato:health").catch(() => null)) ?? "[]");
  const queued = await redis.xlen("tomato:traces").catch(() => null);
  return { hours, bucket_seconds: bucketSeconds, total: shape(total[0]), by_team: byTeam.map(shape), by_model: byModel.map(shape), series: series.map(shape), cache_by_team: cacheByTeam, health, trace_queue: queued };
}

/** Spend per team for a calendar period in Indian time, highest first. */
export async function spendByTeam(period: "today" | "yesterday" | "this_month") {
  const day = "date_trunc('day', now() AT TIME ZONE 'Asia/Kolkata')";
  const range = {
    today: `ts >= ${day} AT TIME ZONE 'Asia/Kolkata'`,
    yesterday: `ts >= (${day} - interval '1 day') AT TIME ZONE 'Asia/Kolkata' AND ts < ${day} AT TIME ZONE 'Asia/Kolkata'`,
    this_month: `ts >= date_trunc('month', now() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata'`,
  }[period];
  const rows = await q(`SELECT t.name AS team, count(*)::int AS requests, sum(prompt_tokens + completion_tokens)::bigint AS tokens, sum(cost_micro)::bigint AS cost_micro
    FROM traces tr JOIN teams t ON t.id = tr.team_id WHERE ${range} GROUP BY t.name ORDER BY sum(cost_micro) DESC, count(*) DESC`);
  return rows.map(({ cost_micro, ...r }) => ({ ...r, spend_inr: rupees(cost_micro) }));
}

export async function listTraces(f: { team?: string; session?: string; kind?: string; limit?: number }) {
  const kinds: Record<string, string> = {
    errors: "status >= 500", limited: "status = 429", blocked: "error_code = 'blocked_topic'", fallback: "fallback",
    cached: "cache IN ('exact','semantic')", redacted: "guardrails ? 'pii'",
  };
  const extra = f.kind && kinds[f.kind] ? `AND ${kinds[f.kind]!.replace(/\bstatus\b/, "tr.status")}` : "";
  const rows = await q(`SELECT tr.id, ts, t.name AS team, route, provider, model, tr.status, error_code, stream, prompt_tokens, completion_tokens, cost_micro, latency_ms, ttft_ms, overhead_ms,
      cache, similarity, fallback, prompt_name, prompt_version, variant, session_id
    FROM traces tr LEFT JOIN teams t ON t.id = tr.team_id
    WHERE ($1::text IS NULL OR t.name = $1 OR t.id = $1) AND ($2::text IS NULL OR session_id = $2) ${extra} ORDER BY ts DESC LIMIT $3`,
    [f.team || null, f.session || null, Math.min(Number(f.limit) || 50, 200)]);
  return rows.map(({ cost_micro, ...r }) => ({ ...r, cost_inr: rupees(cost_micro) }));
}

export async function getTrace(id: string) {
  const [r] = await q(`SELECT tr.*, t.name AS team, f.score AS feedback FROM traces tr LEFT JOIN teams t ON t.id = tr.team_id LEFT JOIN feedback f ON f.trace_id = tr.id WHERE tr.id = $1`, [id]);
  return r ? { ...r, cost_inr: rupees(r.cost_micro) } : null;
}

export async function shadowReport() {
  const pairs = await q(`SELECT t.name AS team, primary_model, candidate_model, count(*)::int AS samples, count(*) FILTER (WHERE error IS NOT NULL)::int AS candidate_errors,
      avg(similarity) AS avg_similarity, count(*) FILTER (WHERE similarity >= 0.85)::int AS close_answers,
      percentile_cont(0.5) WITHIN GROUP (ORDER BY primary_ms) FILTER (WHERE error IS NULL) AS primary_p50_ms,
      percentile_cont(0.5) WITHIN GROUP (ORDER BY candidate_ms) FILTER (WHERE error IS NULL) AS candidate_p50_ms,
      COALESCE(sum(primary_cost_micro) FILTER (WHERE error IS NULL),0)::bigint AS p_cost, COALESCE(sum(candidate_cost_micro) FILTER (WHERE error IS NULL),0)::bigint AS c_cost
    FROM shadow_results s JOIN teams t ON t.id = s.team_id GROUP BY 1,2,3 ORDER BY samples DESC`);
  const recent = await q(`SELECT s.*, t.name AS team FROM shadow_results s JOIN teams t ON t.id = s.team_id ORDER BY at DESC LIMIT 10`);
  return { pairs: pairs.map(({ p_cost, c_cost, ...r }) => ({ ...r, primary_cost_inr: rupees(p_cost), candidate_cost_inr: rupees(c_cost) })), recent };
}

export async function experimentReport() {
  const rows = await q(`SELECT t.name AS team, tr.experiment, variant, ${SUMMARY.replace(/\bstatus\b/g, "tr.status")}, avg(f.score) AS avg_feedback, count(f.score)::int AS feedback_count
    FROM traces tr JOIN teams t ON t.id = tr.team_id LEFT JOIN feedback f ON f.trace_id = tr.id WHERE tr.experiment IS NOT NULL GROUP BY 1,2,3 ORDER BY 1,2,3`);
  return rows.map(shape);
}

export async function evalReport(runId: string) {
  const [run] = await q("SELECT * FROM eval_runs WHERE id = $1", [runId]);
  if (!run) return null;
  const results = await q("SELECT * FROM eval_results WHERE run_id = $1 ORDER BY version, model, case_index", [runId]);
  const cells = await q(`SELECT version, model, count(*)::int AS cases, count(*) FILTER (WHERE passed)::int AS passed, count(*) FILTER (WHERE error IS NOT NULL)::int AS errors,
      percentile_cont(0.5) WITHIN GROUP (ORDER BY latency_ms) FILTER (WHERE error IS NULL) AS p50_ms, COALESCE(sum(cost_micro),0)::bigint AS cost_micro, COALESCE(sum(tokens),0)::int AS tokens
    FROM eval_results WHERE run_id = $1 GROUP BY version, model ORDER BY version, model`, [runId]);
  const cases = (await q("SELECT cases FROM datasets WHERE name = $1", [run.dataset]))[0]?.cases ?? [];
  const summary = cells.map(({ cost_micro, ...r }) => ({ ...r, accuracy: r.cases ? r.passed / r.cases : 0, cost_inr: rupees(cost_micro) }));
  // Accuracy decides; cost breaks a tie.
  const best = [...summary].sort((a, b) => b.accuracy - a.accuracy || a.cost_inr - b.cost_inr)[0];
  return { ...run, total_cases: cases.length * run.versions.length * run.models.length, summary, recommended: run.status === "done" ? best : null, results, cases };
}

export async function teamsWithUsage() {
  const teams = await q(`SELECT t.*, COALESCE(u.cost_micro,0)::bigint AS cost_micro, COALESCE(u.tokens,0)::bigint AS tokens_used,
      COALESCE((SELECT json_agg(json_build_object('id',k.id,'name',k.name,'prefix',k.prefix,'rpm',k.rpm,'revoked',k.revoked_at IS NOT NULL) ORDER BY k.created_at) FROM api_keys k WHERE k.team_id = t.id),'[]') AS keys
    FROM teams t LEFT JOIN usage_monthly u ON u.team_id = t.id AND u.month = $1 ORDER BY (t.name LIKE 'eval-team-%'), t.created_at DESC LIMIT 200`, [month()]);
  return teams.map(({ cost_micro, ...t }) => ({ ...t, spent_inr: rupees(cost_micro) }));
}
