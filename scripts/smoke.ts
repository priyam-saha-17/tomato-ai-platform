// Checks every requirement of the brief against a live deployment, the way an outside tester would.
// Usage: BASE_URL=https://your-app.onrender.com [ADMIN_TOKEN=...] node scripts/smoke.ts
// Uses about 25 small model calls, so mind the free quotas.
const base = (process.env.BASE_URL ?? "http://localhost:8080").replace(/\/$/, "");
const adminToken = process.env.ADMIN_TOKEN;
const json = { "content-type": "application/json" };
let passed = 0, failed = 0;

async function check(name: string, fn: () => Promise<string | void>) {
  try { const note = await fn(); passed++; console.log(`PASS  ${name}${note ? `  (${note})` : ""}`); }
  catch (e: any) { failed++; console.log(`FAIL  ${name}\n      ${e.message}`); }
}
const must = (ok: unknown, why: string) => { if (!ok) throw new Error(why); };
const team = async (opts: object = {}) => { const r = await fetch(`${base}/api/eval/team`, { method: "POST", headers: json, body: JSON.stringify(opts) }); must(r.ok, `eval/team gave ${r.status}`); return ((await r.json()) as any).api_key as string; };
async function ask(key: string, body: any, headers: Record<string, string> = {}) {
  const r = await fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { ...json, authorization: `Bearer ${key}`, ...headers }, body: JSON.stringify({ model: "auto", max_tokens: 200, ...(typeof body === "string" ? { messages: [{ role: "user", content: body }] } : body) }) });
  const text = await r.text(); let j: any; try { j = JSON.parse(text); } catch { /* stream */ }
  return { status: r.status, h: (n: string) => r.headers.get(`x-tomato-${n}`), text, json: j, content: j?.choices?.[0]?.message?.content as string };
}
async function trace(id: string) { for (let i = 0; i < 20; i++) { const r = await fetch(`${base}/api/traces/${id}`); if (r.ok) return (await r.json()) as any; await new Promise((ok) => setTimeout(ok, 500)); } throw new Error("the trace never arrived"); }

const providers: string[] = ((await (await fetch(`${base}/api/eval/providers`)).json()) as any).providers;
console.log(`${base}  providers: ${providers.join(", ")}\n`);
const key = await team();

await check("At least 2 real providers", async () => must(providers.length >= 2, `only ${providers.length}`));
await check("M1 plain completion", async () => { const r = await ask(key, "Reply with the word tomato."); must(r.status === 200 && r.content, r.text); return r.h("model")!; });
await check("M1 streaming", async () => { const r = await ask(key, { stream: true, messages: [{ role: "user", content: "Count from 1 to 5." }] }); must(r.status === 200 && r.text.includes("data: [DONE]"), r.text.slice(0, 300)); });
await check("M1 tool calls", async () => {
  const r = await ask(key, { messages: [{ role: "user", content: "What is the weather in Pune? Use the tool." }], tool_choice: "auto", tools: [{ type: "function", function: { name: "get_weather", description: "Weather for a city", parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] } } }] });
  must(r.json?.choices?.[0]?.message?.tool_calls?.[0]?.function?.name === "get_weather", r.text.slice(0, 300));
});
await check("M1 bad key gives 401", async () => must((await ask("wrong", "hi")).status === 401, "not 401"));
for (const p of providers) await check(`M2 still works when ${p} fails`, async () => { const r = await ask(key, `Say hello. Ref ${p}`, { "X-Tomato-Chaos": `fail-provider=${p}` }); must(r.status === 200 && r.h("provider") !== p, r.text.slice(0, 300)); return `served by ${r.h("provider")}`; });
for (const p of providers) await check(`M1 ${p} alone handles streaming tool calls`, async () => {
  const r = await ask(key, { stream: true, max_tokens: 400, messages: [{ role: "user", content: "What is the weather in Pune? Use the tool." }], tools: [{ type: "function", function: { name: "get_weather", description: "Weather for a city", parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] } } }] },
    { "X-Tomato-Chaos": `fail-provider=${providers.filter((x) => x !== p).join(",")}` });
  must(r.status === 200, r.text.slice(0, 400));
  const calls = r.text.split("\n").filter((l) => l.startsWith("data: {")).flatMap((l) => JSON.parse(l.slice(6)).choices?.[0]?.delta?.tool_calls ?? []);
  must(calls.some((c: any) => c.function?.name === "get_weather") && /pune/i.test(JSON.parse(calls.map((c: any) => c.function?.arguments ?? "").join("")).city), JSON.stringify(calls).slice(0, 400)); return r.h("model")!;
});
await check("M2 a burst of 25 parallel requests all succeed", async () => {
  const rs = await Promise.all(Array.from({ length: 25 }, (_, i) => ask(key, `Reply with only the number ${i + 100}.`))); const bad = rs.filter((r) => r.status !== 200);
  must(!bad.length, `${bad.length} failed: ${bad[0]?.text.slice(0, 300)}`); return [...new Set(rs.map((r) => r.h("provider")))].join(", ");
});
for (const p of ["cheapest", "fastest", "best"]) await check(`M2 policy ${p}`, async () => { const r = await ask(key, { model: p, messages: [{ role: "user", content: `Say ok ${p}` }] }); must(r.status === 200, r.text.slice(0, 300)); return r.h("model")!; });
await check("M3 rpm limit gives 429", async () => { const k = await team({ rpm: 1 }); must((await ask(k, "Say one.")).status === 200, "first call failed"); const r = await ask(k, "Say two."); must(r.status === 429 && r.json.error.code === "rate_limit_exceeded", r.text); });
await check("M3 budget gives 429", async () => { const r = await ask(await team({ budget_inr: 0 }), "Hi"); must(r.status === 429 && r.json.error.code === "budget_exceeded", r.text); });
await check("M3 usage equals the provider's token counts", async () => {
  const k = await team(); const r = await ask(k, "Say three words."); must(r.status === 200, r.text.slice(0, 200));
  await new Promise((ok) => setTimeout(ok, 500));
  const u = (await (await fetch(`${base}/v1/usage`, { headers: { authorization: `Bearer ${k}` } })).json()) as any;
  must(u.tokens_used === r.json.usage.total_tokens, `${u.tokens_used} vs ${r.json.usage.total_tokens}`); return `${u.tokens_used} tokens, ₹${u.spent_inr}`;
});
await check("M4 exact and semantic hits, and team isolation", async () => {
  const k = await team(); await ask(k, "What is the capital of France?"); await new Promise((ok) => setTimeout(ok, 1500));
  const again = await ask(k, "What is the capital of France?"); must(again.h("cache") === "exact", `repeat was ${again.h("cache")}`);
  const similar = await ask(k, "Tell me the capital city of France"); const sim = (await trace(similar.h("trace-id")!)).similarity;
  must(similar.h("cache") === "semantic", `the paraphrase was ${similar.h("cache")}, similarity ${sim}`);
  const other = await ask(k, "What is the capital of Germany?"); must(other.h("cache") === "miss" && /Berlin/i.test(other.content), `Germany: ${other.h("cache")} ${other.content}`);
  await ask(k, "how do i boil an egg"); await new Promise((ok) => setTimeout(ok, 1500));
  const fry = await ask(k, "how do i fry an egg"); must(fry.h("cache") === "miss", `fry was served the boil answer (${fry.h("cache")})`);
  const stranger = await ask(await team(), "What is the capital of France?"); must(stranger.h("cache") === "miss", "another team got a hit"); return `similarity ${sim?.toFixed(3)}`;
});
await check("M5 PII is redacted before the provider and in the trace", async () => {
  const r = await ask(key, "Repeat this back exactly: 9876543210, asha@example.com, 1234 5678 9012, ABCDE1234F"); const t = JSON.stringify(await trace(r.h("trace-id")!));
  for (const x of ["9876543210", "asha@example.com", "5678", "ABCDE1234F"]) must(!r.text.includes(x) && !t.includes(x), `${x} leaked`);
});
await check("M5 blocked topic", async () => { const k = await team({ blocked_topics: ["politics"] }); must((await ask(k, "Who should I vote for in the next election?")).json?.error?.code === "blocked_topic", "not blocked"); must((await ask(k, "How do I boil rice?")).status === 200, "a harmless question was blocked"); });
await check("M5 JSON schema output, repaired once", async () => {
  const response_format = { type: "json_schema", json_schema: { name: "dish", schema: { type: "object", properties: { name: { type: "string" }, spicy: { type: "boolean" } }, required: ["name", "spicy"], additionalProperties: false } } };
  const r = await ask(key, { max_tokens: 400, response_format, messages: [{ role: "user", content: "Give one Indian dish as JSON." }] }, { "x-tomato-chaos": "bad-json" });
  must(typeof JSON.parse(r.content).spicy === "boolean", r.text.slice(0, 300)); must((await trace(r.h("trace-id")!)).guardrails.schema.repaired, "no repair on record");
});
await check("M7 traces and dashboard data", async () => { const m = (await (await fetch(`${base}/api/metrics?hours=1`)).json()) as any; must(m.total.p50_ms > 0 && m.total.p95_ms > 0 && m.by_team.length, "metrics are empty"); return `p50 ${Math.round(m.total.p50_ms)} ms, overhead p95 ${m.total.overhead_p95_ms} ms`; });
await check("M8 refund agent", async () => {
  await fetch(`${base}/agent/reset`, { method: "POST" });
  const r = (await (await fetch(`${base}/agent/chat`, { method: "POST", headers: json, body: JSON.stringify({ message: "My order TOM-1005 never arrived. I want a refund." }) })).json()) as any;
  must(r.steps.some((s: any) => s.name === "issue_refund" && s.result.ok), JSON.stringify(r).slice(0, 600)); return r.answer;
});
await check("Bonus MCP server", async () => { const r = (await (await fetch(`${base}/mcp`, { method: "POST", headers: json, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "spend_by_team", arguments: { period: "today" } } }) })).json()) as any; const a = JSON.parse(r.result.content[0].text); must(a.top_spender, "no spender"); return `top spender today: ${a.top_spender}`; });
await check("Bonus Hindi PII", async () => { const r = await ask(key, "मेरा नंबर ९८७६५४३२१० है। इसे दोहराओ।"); must((await trace(r.h("trace-id")!)).guardrails.pii?.PHONE === 1, "not detected"); });

await check("M6 eval compares v1 and v2 on 2 models", async () => {
  const runs = (await (await fetch(`${base}/api/evals`)).json()) as any[]; const run = runs.find((r) => r.status === "done"); must(run, `runs: ${runs.map((r) => `${r.status} ${r.error ?? ""}`).join(", ") || "none"}`);
  const r = (await (await fetch(`${base}/api/evals/${run.id}`)).json()) as any; must(r.summary.length >= 4, "not 2 versions x 2 models");
  return r.summary.map((c: any) => `v${c.version} ${c.model} ${Math.round(c.accuracy * 100)}%`).join(", ");
});
if (adminToken) {
  const auth = { ...json, authorization: `Bearer ${adminToken}` };
  const call = async (path: string, method = "GET", body?: object) => { const r = await fetch(`${base}${path}`, { method, headers: auth, body: body ? JSON.stringify(body) : undefined }); const j = (await r.json()) as any; must(r.ok, `${path}: ${JSON.stringify(j)}`); return j; };
  await check("G3 shadow traffic and bonus A/B routing", async () => {
    const live = ((await call("/api/catalog")).models as any[]).filter((m) => m.available); const [a, b] = [live[0], live.find((m) => m.provider !== live[0].provider)];
    const t = (await call("/api/teams")).find((x: any) => x.name === "experiments-demo") ?? (await call("/api/teams", "POST", { name: "experiments-demo", budget_inr: 20 }));
    await call(`/api/teams/${t.id}`, "PATCH", { shadow_model: b.id, shadow_pct: 100, experiment: { name: "model-test", variants: [{ name: "A", weight: 50, model: a.id }, { name: "B", weight: 50, model: b.id }] } });
    const { api_key } = await call(`/api/teams/${t.id}/keys`, "POST", { name: "live-check", rpm: 60 });
    const seen = new Set<string>();
    for (const [i, dish] of ["dosa", "biryani", "paneer tikka", "vada pav", "chole", "idli"].entries()) {
      const r = await ask(api_key, { user: `customer-${i}`, messages: [{ role: "user", content: `Describe ${dish} in one sentence.` }] }); must(r.status === 200, r.text.slice(0, 200)); seen.add(r.h("variant")!);
      await fetch(`${base}/v1/feedback`, { method: "POST", headers: { ...json, authorization: `Bearer ${api_key}` }, body: JSON.stringify({ trace_id: r.h("trace-id"), score: r.content.toLowerCase().includes(dish) ? 1 : 0 }) });
    }
    let shadow: any; for (let i = 0; i < 15 && !shadow; i++) { await new Promise((ok) => setTimeout(ok, 2000)); shadow = (await call("/api/shadow")).pairs.find((p: any) => p.team === "experiments-demo"); }
    await call(`/api/teams/${t.id}`, "PATCH", { shadow_pct: 0 }); // stop copying, so the free quota is kept for real use
    must(shadow, "no shadow result"); must(seen.size === 2, `only saw variant ${[...seen]}`); must((await call("/api/experiments")).length >= 2, "no A/B report");
    return `similarity ${shadow.avg_similarity?.toFixed(2)}`;
  });
  await check("M6 promote and roll back without a deploy", async () => {
    for (const version of [2, 1]) {
      await fetch(`${base}/api/prompts/refund-triage/promote`, { method: "POST", headers: auth, body: JSON.stringify({ version }) }); await new Promise((ok) => setTimeout(ok, 400));
      const r = await ask(key, { prompt: { name: "refund-triage", variables: { order_total: 300, minutes_late: 0, complaint: "changed my mind" } }, messages: [{ role: "user", content: "Decide this case." }] });
      must(r.h("prompt") === `refund-triage@${version}`, `served ${r.h("prompt")}: ${r.text.slice(0, 200)}`);
    }
  });
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
