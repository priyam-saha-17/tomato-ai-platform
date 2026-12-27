// Moves traces from the queue to Postgres. If this process dies, requests are unaffected and the
// queue simply waits. Inserting the same trace twice is harmless, so redelivery is safe.
import { pool } from "../shared/db.ts";
import { consume } from "../shared/queue.ts";
import { STREAMS } from "../shared/redis.ts";
import { q } from "../shared/db.ts";
import { log } from "../shared/log.ts";

const COLUMNS = ["id", "ts", "team_id", "key_id", "route", "policy", "requested_model", "provider", "model", "status", "error_code", "stream", "prompt_tokens",
  "completion_tokens", "cost_micro", "latency_ms", "ttft_ms", "provider_ms", "overhead_ms", "cache", "similarity", "fallback", "attempts", "guardrails",
  "prompt_name", "prompt_version", "experiment", "variant", "session_id", "input", "output"];
const JSONB = new Set(["attempts", "guardrails", "input"]);

export async function save(traces: any[]) {
  const params: unknown[] = [];
  const rows = traces.map((t) => `(${COLUMNS.map((c) => { params.push(JSONB.has(c) ? JSON.stringify(t[c] ?? null) : clean(t[c])); return `$${params.length}`; }).join(",")})`);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Only rows that are really new add to the ledger, so a redelivered message cannot bill twice.
    await client.query(`
      WITH fresh AS (INSERT INTO traces (${COLUMNS.join(",")}) VALUES ${rows.join(",")} ON CONFLICT (id) DO NOTHING RETURNING team_id, ts, cost_micro, prompt_tokens + completion_tokens AS tokens)
      INSERT INTO usage_monthly (team_id, month, cost_micro, tokens)
      SELECT team_id, to_char(ts AT TIME ZONE 'UTC', 'YYYY-MM'), sum(cost_micro), sum(tokens) FROM fresh GROUP BY 1, 2 ORDER BY 1, 2
      ON CONFLICT (team_id, month) DO UPDATE SET cost_micro = usage_monthly.cost_micro + excluded.cost_micro, tokens = usage_monthly.tokens + excluded.tokens`, params);
    await client.query("COMMIT");
  } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
}
const clean = (v: unknown) => (typeof v === "string" ? v.replaceAll("\u0000", "") : v ?? null); // Postgres text cannot hold NUL

if (import.meta.main) {
  const stop = new AbortController();
  process.on("SIGTERM", () => { stop.abort(); setTimeout(() => process.exit(0), 500); });
  // Housekeeping: expired cache rows, and traces past 30 days.
  setInterval(() => {
    q("DELETE FROM semantic_cache WHERE expires_at < now()").catch(() => {});
    q("DELETE FROM traces WHERE ts < now() - interval '30 days'").catch(() => {});
  }, 10 * 60_000);
  log("trace-worker", "started");
  await consume(STREAMS.traces, "trace-worker", 100, save, stop.signal);
}
