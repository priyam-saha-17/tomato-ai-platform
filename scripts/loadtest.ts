// 50 concurrent streams against the gateway. Overhead = the gateway's own time before the first token, provider time excluded.
// Usage: BASE_URL=... API_KEY=... node scripts/loadtest.ts [streams=50] [rounds=10]
// Point it at a gateway running with MOCK_PROVIDERS=true, so free provider quotas are not spent.
const base = process.env.BASE_URL ?? "http://127.0.0.1:8080";
const streams = Number(process.argv[2] ?? 50), rounds = Number(process.argv[3] ?? 10);
let key = process.env.API_KEY;
if (!key) {
  const r = await fetch(`${base}/api/eval/team`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ rpm: 1_000_000, budget_inr: 10_000 }) });
  key = ((await r.json()) as any).api_key;
}
const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.ceil(xs.length * p) - 1)] ?? NaN;
const overhead: number[] = [], ttft: number[] = [], total: number[] = [];
let failed = 0;

async function one(id: string, record = true) {
  const start = performance.now();
  const res = await fetch(`${base}/v1/chat/completions`, {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${key}`, "x-tomato-cache": process.env.CACHE === "on" ? "on" : "bypass" },
    body: JSON.stringify({ model: "auto", stream: true, messages: [{ role: "user", content: `Load test ${id}. ` + "Tell me about biryani. ".repeat(8) }] }),
  });
  let first = 0, text = "";
  const dec = new TextDecoder();
  for await (const chunk of res.body as any) { first ||= performance.now() - start; text += dec.decode(chunk, { stream: true }); }
  if (!record) return;
  if (res.status !== 200 || !text.includes("[DONE]")) { failed++; return; }
  overhead.push(Number(res.headers.get("x-tomato-overhead-ms"))); ttft.push(first); total.push(performance.now() - start);
}
await Promise.all(Array.from({ length: streams }, (_, i) => one(`warm-${i}`, false))); // warm up connections and JIT
const t0 = performance.now();
// Each worker keeps one stream open at all times, so exactly `streams` are always in flight.
await Promise.all(Array.from({ length: streams }, async (_, w) => { for (let r = 0; r < rounds; r++) await one(`${w}-${r}-${Date.now()}`); }));
const secs = (performance.now() - t0) / 1000;
const row = (name: string, xs: number[]) => console.log(`${name.padEnd(28)} p50 ${pct(xs, 0.5).toFixed(1).padStart(7)} ms   p95 ${pct(xs, 0.95).toFixed(1).padStart(7)} ms   p99 ${pct(xs, 0.99).toFixed(1).padStart(7)} ms`);
console.log(`${streams} concurrent streams, ${overhead.length} completed, ${failed} failed, ${(overhead.length / secs).toFixed(0)} requests/s`);
row("gateway overhead", overhead); row("time to first byte (client)", ttft); row("full stream (client)", total);
process.exit(failed ? 1 : 0);
