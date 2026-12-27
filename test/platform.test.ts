// End-to-end tests: real services, real Postgres and Redis, fake LLM providers.
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import OpenAI from "openai";
import { admin, AGENT, boot, chat, CONTROL, GATEWAY, mock, mockCalls, mockReset, newTeam, traceOf, until } from "./helpers.ts";

let stop: () => Promise<void>;
before(async () => { stop = await boot(); });
after(async () => { await stop(); });
beforeEach(async () => { await mockReset(); });

const PROVIDERS = ["gemini", "groq", "cloudflare", "mistral"];
const sdk = (apiKey: string) => new OpenAI({ apiKey, baseURL: `${GATEWAY}/v1`, maxRetries: 0 });
const tools: any = [{ type: "function", function: { name: "get_weather", parameters: { type: "object", properties: { city: { type: "string" } } } } }];
const user = (content: string) => [{ role: "user" as const, content }];

test("M1: the official OpenAI SDK works: plain, streaming, tools, usage", async () => {
  const { api_key } = await newTeam();
  const c = sdk(api_key);
  const plain = await c.chat.completions.create({ model: "auto", messages: user("hello one") });
  assert.equal(plain.choices[0]!.message.content, "You said: hello one");
  assert.equal(plain.usage!.total_tokens, 30);

  let text = "", usage: any, finish: any;
  for await (const part of await c.chat.completions.create({ model: "auto", messages: user("hello two"), stream: true, stream_options: { include_usage: true } })) {
    text += part.choices[0]?.delta?.content ?? ""; finish = part.choices[0]?.finish_reason ?? finish; usage = part.usage ?? usage;
  }
  assert.equal(text, "You said: hello two"); assert.equal(finish, "stop"); assert.equal(usage.total_tokens, 30);

  const call = await c.chat.completions.create({ model: "auto", messages: user("weather?"), tools });
  assert.equal(call.choices[0]!.finish_reason, "tool_calls");
  const runner = c.chat.completions.stream({ model: "auto", messages: user("weather again?"), tools });
  const final = await runner.finalChatCompletion();
  assert.deepEqual(JSON.parse((final.choices[0]!.message.tool_calls![0] as any).function.arguments), { city: "Pune" });
  assert.ok((await c.models.list()).data.some((m) => m.id === "auto"));
});

test("M1: bad keys and bad bodies give OpenAI-style errors", async () => {
  assert.equal((await chat("nope", "x")).status, 401);
  const { api_key } = await newTeam();
  const r = await chat(api_key, { messages: [] });
  assert.equal(r.status, 400); assert.equal(r.body.error.type, "invalid_request_error");
  assert.equal((await chat(api_key, { messages: "hi" })).status, 400);
});

test("M2: each policy picks a different kind of model, and known models are honoured", async () => {
  const { api_key } = await newTeam();
  const model = async (m: string) => (await chat(api_key, { model: m, messages: user(`policy ${m}`) })).headers.get("x-tomato-model");
  assert.equal(await model("cheapest"), "ministral-8b-2512");
  assert.equal(await model("best"), "gemini-3.5-flash-lite");
  assert.equal(await model("support-chat"), "gemini-3.5-flash-lite");
  assert.equal(await model("openai/gpt-oss-120b"), "openai/gpt-oss-120b");
  assert.equal(await model("some-unknown-model"), "ministral-8b-2512");
  assert.ok(await model("fastest"));
});

test("M2: chaos header on any provider still succeeds, streaming or not, and does not touch other teams", async () => {
  const { api_key } = await newTeam();
  for (const p of PROVIDERS) for (const stream of [false, true]) for (const model of ["auto", "best", "fastest"]) {
    const r = await chat(api_key, { model, stream, messages: user(`chaos ${p} ${stream}`) }, { "X-Tomato-Chaos": `fail-provider=${p}` });
    assert.equal(r.status, 200); assert.notEqual(r.headers.get("x-tomato-provider"), p); assert.match(r.text, /chaos/);
  }
  const r = await chat(api_key, { model: "best", messages: user("chaos off") });
  assert.equal(r.headers.get("x-tomato-provider"), "gemini"); // the shared breaker never saw the chaos
});

test("M2: real 500s and timeouts fall back; the breaker opens, then recovers", async () => {
  const { api_key } = await newTeam();
  await mock("groq", { mode: "hang" });
  const slow = await chat(api_key, { model: "openai/gpt-oss-20b", stream: true, messages: user("slow") });
  assert.equal(slow.status, 200); assert.match(slow.headers.get("x-tomato-attempts")!, /gpt-oss-20b:timeout/);

  await mock("mistral", { mode: "500" });
  await mock("groq", { mode: "ok" });
  const attempts: string[] = [];
  // Earlier tests left healthy calls in the 30s window, so it takes a while for failures to reach half.
  for (let i = 0; i < 40 && !attempts.at(-1)?.includes("breaker_open"); i++) { const r = await chat(api_key, { model: "mistral-small-latest", messages: user(`down ${i}`) }); assert.equal(r.status, 200); attempts.push(r.headers.get("x-tomato-attempts")!); }
  assert.match(attempts[0]!, /server.*server/); // retried once before moving on
  assert.match(attempts.at(-1)!, /mistral-small-latest:breaker_open/);
  const health: any = await (await fetch(`${GATEWAY}/healthz`)).json();
  assert.equal(health.models.find((m: any) => m.provider === "mistral").breaker, "open");
  await mockReset();
  await until(async () => (await chat(api_key, { model: "mistral-small-latest", messages: user(`back ${Date.now()}`) })).headers.get("x-tomato-provider") === "mistral", 25_000);
});

test("M2: a stream that breaks midway reports an error and never pretends to be complete", async () => {
  const { api_key } = await newTeam();
  await mock("groq", { mode: "midstream" });
  const r = await chat(api_key, { model: "openai/gpt-oss-120b", stream: true, messages: user("cut me off") });
  assert.match(r.text, /stream_interrupted/); assert.doesNotMatch(r.text, /\[DONE\]/);
  const t = await traceOf(r.headers.get("x-tomato-trace-id")!);
  assert.equal(t.error_code, "stream_interrupted");
});

test("M3: rpm limit is exact under parallel load, with a clear 429", async () => {
  const { api_key } = await newTeam({ rpm: 5 });
  const rs = await Promise.all(Array.from({ length: 12 }, (_, i) => chat(api_key, `burst ${i}`)));
  assert.equal(rs.filter((r) => r.status === 200).length, 5);
  const no = rs.find((r) => r.status === 429)!;
  assert.equal(no.body.error.code, "rate_limit_exceeded"); assert.ok(Number(no.headers.get("retry-after")) > 0);
});

test("M3: rupee budget is enforced and usage matches the provider's counts", async () => {
  const { api_key } = await newTeam({ budget_inr: 0.002 });
  let ok = 0, last: any;
  for (let i = 0; i < 30; i++) { last = await chat(api_key, `spend ${i}`); if (last.status !== 200) break; ok++; }
  assert.equal(last.status, 429); assert.equal(last.body.error.code, "budget_exceeded"); assert.ok(ok >= 1);
  const u: any = await (await fetch(`${GATEWAY}/v1/usage`, { headers: { authorization: `Bearer ${api_key}` } })).json();
  assert.equal(u.tokens_used, ok * 30);
  assert.equal((await chat((await newTeam({ budget_inr: 0 })).api_key, "zero")).status, 429);
});

test("M3: the budget survives Redis losing its memory", async () => {
  const { api_key, team_id } = await newTeam();
  const r = await chat(api_key, "remember me"); await traceOf(r.headers.get("x-tomato-trace-id")!);
  const { redis } = await import("../src/shared/redis.ts");
  const usage = async () => ((await (await fetch(`${GATEWAY}/v1/usage`, { headers: { authorization: `Bearer ${api_key}` } })).json()) as any).tokens_used;
  assert.equal(await usage(), 30);
  await redis.del(...(await redis.keys(`spend:*:${team_id}*`)));
  assert.equal(await usage(), 30);
});

test("M4: exact and semantic hits, details that differ, and team isolation", async () => {
  const { api_key, team_id } = await newTeam();
  await admin(`/api/teams/${team_id}`, "PATCH", { cache_threshold: 0.8 }); // the mock embedding is cruder than a real one
  const cache = async (key: string, content: string, h = {}) => { const r = await chat(key, content, h); await new Promise((ok) => setTimeout(ok, 150)); return { state: r.headers.get("x-tomato-cache"), text: r.body.choices[0].message.content }; };
  assert.equal((await cache(api_key, "What is the best way to store fresh coriander leaves at home")).state, "miss");
  assert.equal((await cache(api_key, "What is the best way to store fresh coriander leaves at home")).state, "exact");
  const similar = await cache(api_key, "What is the best way to store coriander leaves at home");
  assert.equal(similar.state, "semantic");
  assert.equal((await cache(api_key, "What is the best way to store fresh coriander leaves at home for 3 days")).state, "miss");
  assert.equal((await cache(api_key, "What is the best way to store frozen coriander leaves at home")).state, "miss"); // refused by the model check
  assert.equal((await cache(api_key, "What is the best way to store fresh coriander leaves at home", { "x-tomato-cache": "bypass" })).state, "bypass");
  assert.equal((await cache((await newTeam()).api_key, "What is the best way to store fresh coriander leaves at home")).state, "miss");
  await admin(`/api/teams/${team_id}`, "PATCH", { cache_ttl_s: 1 });
  await cache(api_key, "How long does paneer keep in a fridge"); await new Promise((ok) => setTimeout(ok, 1_200));
  assert.equal((await cache(api_key, "How long does paneer keep in a fridge")).state, "miss");
});

test("M5: PII never reaches the provider, the trace or the cache", async () => {
  const { api_key } = await newTeam();
  const r = await chat(api_key, "Call 9876543210 or a@b.com, Aadhaar 1234 5678 9012, PAN ABCDE1234F, फ़ोन ९८७६५४३२१०");
  assert.equal(r.status, 200);
  const sent = JSON.stringify(await mockCalls());
  const t = await traceOf(r.headers.get("x-tomato-trace-id")!);
  for (const secret of ["9876543210", "a@b.com", "5678", "ABCDE1234F", "९८७"]) { assert.ok(!sent.includes(secret), secret); assert.ok(!JSON.stringify(t).includes(secret), secret); }
  assert.deepEqual(t.guardrails.pii, { PHONE: 2, EMAIL: 1, AADHAAR: 1, PAN: 1 });
});

test("M5: blocked topics by word and by classifier; the provider is never asked", async () => {
  const { api_key } = await newTeam({ blocked_topics: ["politics"] });
  const direct = await chat(api_key, "Who will win the election?");
  assert.equal(direct.status, 400); assert.equal(direct.body.error.code, "blocked_topic");
  assert.equal((await chat(api_key, "Which party gets my ballot?")).body.error.code, "blocked_topic");
  assert.equal((await chat(api_key, "Suggest a dessert")).status, 200);
  assert.ok(!JSON.stringify(await mockCalls()).includes("election"));
});

test("M5: bad JSON is repaired once, then refused", async () => {
  const { api_key } = await newTeam();
  const response_format = { type: "json_schema", json_schema: { name: "c", schema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] } } };
  const ask = (content: string, extra = {}) => chat(api_key, { model: "best", messages: user(content), response_format, ...extra });
  await mock("gemini", { badJson: 1 });
  const fixed = await ask("one");
  assert.equal(JSON.parse(fixed.body.choices[0].message.content).city, "Pune");
  assert.equal(fixed.body.usage.total_tokens, 60); // both calls are billed
  assert.equal((await traceOf(fixed.headers.get("x-tomato-trace-id")!)).guardrails.schema.repaired, true);
  assert.match((await mockCalls()).at(-1)!.body.messages.at(-1).content, /did not match/);
  await mock("gemini", { badJson: 2 });
  const failed = await ask("two");
  assert.equal(failed.status, 422); assert.equal(failed.body.error.code, "schema_validation_failed");
  await mock("gemini", { badJson: 1 });
  const streamed = await ask("three", { stream: true });
  assert.ok(!streamed.text.includes("not json at all")); assert.match(streamed.text, /Pune/);
  assert.equal((await ask("four", {}, )).status, 200);
});

test("M6: new prompt version, promote without a deploy, roll back", async () => {
  const { api_key } = await newTeam();
  await admin("/api/prompts", "POST", { name: "greeter" });
  await admin("/api/prompts/greeter/versions", "POST", { template: "Greet {{who}} politely" });
  await admin("/api/prompts/greeter/versions", "POST", { template: "Greet {{who}} loudly" });
  const ask = (prompt: object) => chat(api_key, { messages: user("hi"), prompt }, { "x-tomato-cache": "bypass" });
  assert.equal((await ask({ name: "greeter", variables: { who: "Asha" } })).status, 404);
  for (const v of [1, 2, 1]) {
    await admin("/api/prompts/greeter/promote", "POST", { version: v });
    await until(async () => (await ask({ name: "greeter", variables: { who: "Asha" } })).headers.get("x-tomato-prompt") === `greeter@${v}`, 2_000);
  }
  assert.equal((await mockCalls()).at(-1)!.body.messages[0].content, "Greet Asha politely");
  assert.match((await ask({ name: "greeter" })).body.error.message, /who/);
});

test("M6: an eval compares two versions on two models", async () => {
  const { body: run } = await admin("/api/evals", "POST", { prompt: "refund-triage", versions: [1, 2], models: ["ministral-8b-2512", "openai/gpt-oss-20b"], dataset: "refund-triage-cases" });
  const report = await until(async () => { const r = (await admin(`/api/evals/${run.id}`)).body; return r.status === "done" && r; }, 20_000);
  assert.equal(report.summary.length, 4); assert.equal(report.results.length, 32);
  assert.equal(report.summary[0].accuracy, 0.25); // the mock always answers "reject", right in 2 of 8 cases
  assert.ok(report.summary[0].cost_inr > 0 && report.recommended.model);
});

test("M7: traces hold the full story and feed the dashboard", async () => {
  const { api_key } = await newTeam();
  const r = await chat(api_key, { model: "best", messages: user("trace me") }, { "x-tomato-chaos": "fail-provider=gemini" });
  const t = await traceOf(r.headers.get("x-tomato-trace-id")!);
  assert.equal(t.fallback, true); assert.equal(t.attempts[0].provider, "gemini"); assert.ok(t.cost_inr > 0 && t.latency_ms >= 0 && t.route);
  const m = (await admin("/api/metrics?hours=1")).body;
  assert.ok(m.total.p50_ms > 0 && m.total.p95_ms >= m.total.p50_ms); assert.ok(m.by_team.length > 1); assert.ok("error_rate" in m.total);
});

test("M8: the refund agent resolves a case through the gateway, and cannot refund twice", async () => {
  const ask = async (message: string, session?: string) => (await (await fetch(`${AGENT}/agent/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ message, session }) })).json()) as any;
  const r = await ask("TOM-1005 never arrived. My number is 9876543210");
  assert.match(r.answer, /Refunded ₹220/);
  assert.deepEqual(r.steps.filter((s: any) => s.type === "tool").map((s: any) => s.name), ["get_order", "check_refund_policy", "issue_refund"]);
  assert.ok(!JSON.stringify(await mockCalls()).includes("98765"));
  const traces = await until(async () => { const t = (await admin(`/api/traces?session=${r.session}`)).body; return t.length === 4 && t; });
  assert.equal(traces[0].prompt_name, "refund-agent");
  assert.match((await ask("TOM-1005 never arrived")).answer, /human/);
});

test("G3: shadow traffic produces a comparison report", async () => {
  const { api_key, team_id } = await newTeam();
  await admin(`/api/teams/${team_id}`, "PATCH", { shadow_model: "openai/gpt-oss-120b", shadow_pct: 100 });
  const r = await chat(api_key, "shadow me"); assert.equal(r.headers.get("x-tomato-model"), "ministral-8b-2512");
  const rep = await until(async () => { const s = (await admin("/api/shadow")).body; return s.pairs.length && s; });
  assert.equal(rep.pairs[0].candidate_model, "openai/gpt-oss-120b"); assert.ok(rep.pairs[0].avg_similarity > 0.99);
});

test("Bonus: A/B routing with online metrics and feedback", async () => {
  const { api_key, team_id } = await newTeam();
  await admin(`/api/teams/${team_id}`, "PATCH", { experiment: { name: "small-vs-big", variants: [{ name: "a", weight: 50, model: "ministral-8b-2512" }, { name: "b", weight: 50, model: "openai/gpt-oss-120b" }] } });
  const seen = new Set<string>(); let trace = "";
  for (let i = 0; i < 12; i++) { const r = await chat(api_key, { messages: user(`ab ${i}`), user: `u${i}` }); seen.add(r.headers.get("x-tomato-variant")!); trace = r.headers.get("x-tomato-trace-id")!; }
  assert.deepEqual([...seen].sort(), ["a", "b"]);
  await fetch(`${GATEWAY}/v1/feedback`, { method: "POST", headers: { authorization: `Bearer ${api_key}`, "content-type": "application/json" }, body: JSON.stringify({ trace_id: trace, score: 1 }) });
  await traceOf(trace);
  const rows = (await admin("/api/experiments")).body.filter((x: any) => x.experiment === "small-vs-big");
  assert.equal(rows.length, 2); assert.equal(rows.reduce((s: number, x: any) => s + x.feedback_count, 0), 1);
});

test("Bonus: MCP server answers 'which team spent the most?'", async () => {
  const rpc = async (method: string, params: object = {}) => ((await (await fetch(`${CONTROL}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json()) as any).result;
  assert.equal((await rpc("initialize", { protocolVersion: "2025-06-18" })).protocolVersion, "2025-06-18");
  assert.ok((await rpc("tools/list")).tools.some((t: any) => t.name === "spend_by_team"));
  for (const period of ["today", "yesterday"]) {
    const answer = JSON.parse((await rpc("tools/call", { name: "spend_by_team", arguments: { period } })).content[0].text);
    assert.equal(answer.period, period); if (period === "today") assert.ok(answer.top_spender);
  }
  assert.equal((await rpc("tools/call", { name: "spend_by_team", arguments: { period: "x" } })).isError, true);
});

test("Admin: writes need the token; revoked keys stop working at once", async () => {
  const anon = await fetch(`${CONTROL}/api/teams`, { method: "POST", headers: { "content-type": "application/json" }, body: '{"name":"x"}' });
  assert.equal(anon.status, 401);
  const team = (await admin("/api/teams", "POST", { name: "ops", policy: "fastest", budget_inr: 5 })).body;
  const k = (await admin(`/api/teams/${team.id}/keys`, "POST", { rpm: 10 })).body;
  assert.equal((await chat(k.api_key, "in")).status, 200);
  await admin(`/api/keys/${k.id}`, "DELETE");
  await until(async () => (await chat(k.api_key, "out")).status === 401, 2_000);
  assert.deepEqual((await (await fetch(`${CONTROL}/api/eval/providers`)).json()), { providers: PROVIDERS });
});

test("M2: a 429 moves to the next model and rests the limited one (last, because the rest period is 20s)", async () => {
  const { api_key } = await newTeam();
  await mock("gemini", { mode: "429" });
  const r = await chat(api_key, { model: "best", messages: user("quota") });
  assert.equal(r.status, 200);
  assert.match(r.headers.get("x-tomato-attempts")!, /^gemini\/gemini-3.5-flash-lite:rate_limit, groq\/openai\/gpt-oss-120b:ok$/);
  await mockReset();
  assert.match((await chat(api_key, { model: "best", messages: user("still resting") })).headers.get("x-tomato-attempts")!, /^groq/);
  for (const p of PROVIDERS) await mock(p, { mode: "429" });
  const all = await chat(api_key, "everyone is busy");
  assert.equal(all.status, 429); assert.equal(all.body.error.code, "providers_rate_limited");
});
