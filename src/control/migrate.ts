// Creates the tables and starter data. Safe to run on every deploy: nothing existing is overwritten.
import { readFileSync } from "node:fs";
import { pool, q } from "../shared/db.ts";
import { redis } from "../shared/redis.ts";
import { newId, sha256 } from "../shared/ids.ts";
import { findModel } from "../shared/catalog.ts";
import { env } from "../shared/env.ts";
import { internalKey } from "../shared/internal-keys.ts";
import { log } from "../shared/log.ts";
import { DATASETS, PROMPTS, resetShop } from "./seed-data.ts";

export async function migrate() {
  await q(readFileSync(new URL("../../db/001_schema.sql", import.meta.url), "utf8"));

  const teams: [string, string, string, number, number, string[]][] = [
    // id, name, policy, budget (rupees), rpm, blocked topics
    ["team_support", "customer-support", "best", 200, 60, ["politics", "medical advice"]],
    ["team_search", "search-and-discovery", "fastest", 100, 60, []],
    ["team_growth", "growth-marketing", "cheapest", 50, 30, ["competitors"]],
    ["team_refund", "refund-agent", "best", 200, 120, []],
    ["team_evals", "eval-runner", "cheapest", 200, 600, []],
  ];
  for (const [id, name, policy, budget, rpm, blocked] of teams) {
    await q("INSERT INTO teams (id, name, policy, budget_inr, blocked_topics) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING", [id, name, policy, budget, blocked]);
    if (name === "refund-agent" || name === "eval-runner") {
      const key = internalKey(name);
      await q(`INSERT INTO api_keys (id, team_id, name, key_hash, prefix, rpm) VALUES ($1,$2,'internal',$3,$4,$5)
               ON CONFLICT (id) DO UPDATE SET key_hash = $3, prefix = $4`, [`key_${name}`, id, sha256(key), key.slice(0, 10), rpm]);
    }
  }
  await q("INSERT INTO routes (name, policy) VALUES ('support-chat','best'), ('bulk-tagging','cheapest'), ('live-search','fastest') ON CONFLICT DO NOTHING");
  for (const p of PROMPTS) {
    await q("INSERT INTO prompts (name, description, production_version) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING", [p.name, p.description, p.production]);
    for (const [i, v] of p.versions.entries()) {
      await q("INSERT INTO prompt_versions (prompt_name, version, template, notes) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING", [p.name, i + 1, v.template, v.notes]);
    }
  }
  for (const [name, cases] of Object.entries(DATASETS)) {
    await q("INSERT INTO datasets (name, cases) VALUES ($1,$2) ON CONFLICT DO NOTHING", [name, JSON.stringify(cases)]);
  }
  if ((await q("SELECT count(*) AS n FROM shop_orders"))[0].n === 0) await resetShop();
  // Start one real eval if none has finished cleanly yet, so the Evals page is not empty. Two models from two providers.
  if (!env.mockProviders && !(await q(`SELECT 1 FROM eval_runs r WHERE status IN ('queued','running')
    OR (status = 'done' AND NOT EXISTS (SELECT 1 FROM eval_results x WHERE x.run_id = r.id AND x.error IS NOT NULL)) LIMIT 1`)).length) {
    const pair = ["@cf/mistralai/mistral-small-3.1-24b-instruct", "openai/gpt-oss-20b", "gemini-3.1-flash-lite"].filter((id) => findModel(id)).slice(0, 2);
    if (pair.length === 2) await q("INSERT INTO eval_runs (id, prompt_name, versions, models, dataset) VALUES ($1,'refund-triage','{1,2}',$2,'refund-triage-cases')", [newId("run"), pair]);
  }
  log("migrate", "database ready");
}

if (import.meta.main) {
  // The database may still be starting when a fresh deployment boots.
  for (let i = 0; ; i++) {
    try { await migrate(); break; } catch (e: any) {
      if (i >= 20 || !/ECONNREFUSED|starting up|ENOTFOUND|terminated|timeout/i.test(String(e.message ?? e.code) + e.code)) throw e;
      await new Promise((r) => setTimeout(r, 3_000));
    }
  }
  await pool.end();
  redis.disconnect();
}
