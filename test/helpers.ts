// Starts the real services against the mock provider, a test database and Redis database 9.
import { execFileSync } from "node:child_process";
import { startAll } from "../scripts/processes.ts";

export const ADMIN = "test-admin-token";
Object.assign(process.env, {
  DATABASE_URL: process.env.TEST_DATABASE_URL ?? "postgres://tomato:tomato@127.0.0.1:5432/tomato_test",
  REDIS_URL: process.env.TEST_REDIS_URL ?? "redis://127.0.0.1:6379/9",
  ADMIN_TOKEN: ADMIN, EVAL_HOOKS_ENABLED: "true", MOCK_PROVIDERS: "true", FIRST_BYTE_TIMEOUT_MS: "1500", REQUEST_TIMEOUT_MS: "2500",
  GATEWAY_PORT: "5001", CONTROL_PORT: "5002", AGENT_PORT: "5003", MOCK_PORT: "5010", GATEWAY_URL: "http://127.0.0.1:5001", MOCK_URL: "http://127.0.0.1:5010",
});
export const GATEWAY = "http://127.0.0.1:5001", CONTROL = "http://127.0.0.1:5002", AGENT = "http://127.0.0.1:5003", MOCK = "http://127.0.0.1:5010";

export async function boot() {
  const { q } = await import("../src/shared/db.ts");
  const { redis } = await import("../src/shared/redis.ts");
  await redis.flushdb();
  await q("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  execFileSync(process.execPath, ["src/control/migrate.ts"], { stdio: "inherit" });
  const stop = startAll(["mock-provider", "gateway", "control", "trace-worker", "eval-runner", "agent"], {}, { quiet: !process.env.DEBUG });
  for (const url of [`${GATEWAY}/healthz`, `${CONTROL}/api/healthz`, `${AGENT}/agent/healthz`, `${MOCK}/calls`]) await until(async () => (await fetch(url)).ok, 20_000);
  return async () => { stop(); const { pool } = await import("../src/shared/db.ts"); await pool.end(); redis.disconnect(); };
}
export async function until<T>(check: () => Promise<T>, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    try { const v = await check(); if (v) return v; } catch (e) { if (Date.now() > end) throw e; }
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 100));
  }
}
const json = { "content-type": "application/json" };
export const newTeam = async (opts: object = {}) => ((await (await fetch(`${CONTROL}/api/eval/team`, { method: "POST", headers: json, body: JSON.stringify(opts) })).json()) as any) as { api_key: string; team_id: string };
export const mock = (provider: string, s: object) => fetch(`${MOCK}/control`, { method: "POST", headers: json, body: JSON.stringify({ provider, ...s }) });
export const mockReset = () => fetch(`${MOCK}/reset`, { method: "POST" });
export const mockCalls = async () => (await (await fetch(`${MOCK}/calls`)).json()) as { provider: string; body: any }[];
export async function chat(key: string, body: any, headers: Record<string, string> = {}) {
  const res = await fetch(`${GATEWAY}/v1/chat/completions`, { method: "POST", headers: { ...json, authorization: `Bearer ${key}`, ...headers },
    body: JSON.stringify({ model: "auto", ...(typeof body === "string" ? { messages: [{ role: "user", content: body }] } : body) }) });
  const text = await res.text();
  let parsed: any; try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: res.status, headers: res.headers, body: parsed, text };
}
export async function admin(path: string, method = "GET", body?: object) {
  const r = await fetch(`${CONTROL}${path}`, { method, headers: { ...json, authorization: `Bearer ${ADMIN}` }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: (await r.json()) as any };
}
export const traceOf = (id: string) => until(async () => { const r = await admin(`/api/traces/${id}`); return r.status === 200 && r.body; });
