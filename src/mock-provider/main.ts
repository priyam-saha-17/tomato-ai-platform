// A fake OpenAI-compatible provider for tests and load tests. Never used in production.
// POST /control {provider, mode: ok|500|429|400|hang|midstream, delayMs?, badJson?} changes how one provider behaves.
import Fastify from "fastify";
import { env } from "../shared/env.ts";

const state: Record<string, { mode: string; delayMs: number; badJson: number }> = {};
const of = (p: string) => (state[p] ??= { mode: "ok", delayMs: Number(process.env.MOCK_DELAY_MS ?? 5), badJson: 0 });
let calls: { provider: string; body: any }[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const app = Fastify({ logger: false, bodyLimit: 8 * 1024 * 1024, forceCloseConnections: true });

app.post("/control", async (req) => { const { provider, ...s } = req.body as any; Object.assign(of(provider), s); return { ok: true }; });
app.get("/calls", async () => calls);
app.post("/reset", async () => { calls = []; for (const k of Object.keys(state)) delete state[k]; return { ok: true }; });

/** Bag of words hashed into 256 numbers: similar wording gives a similar vector. */
app.post<{ Params: { p: string } }>("/:p/embeddings", async (req) => {
  const { input, model } = req.body as any;
  const v = new Array(256).fill(0);
  for (const w of String(input).toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) { let h = 7; for (const c of w) h = (h * 31 + c.charCodeAt(0)) % 256; v[h] += 1; }
  return { model, data: [{ index: 0, embedding: v }] };
});

function decide(body: any): { content: string | null; tool_calls?: any[] } {
  const last = body.messages.at(-1), text = typeof last.content === "string" ? last.content : JSON.stringify(last.content);
  const call = (name: string, args: object) => ({ content: null, tool_calls: [{ id: `call_${Math.random().toString(36).slice(2, 12)}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] });
  if (body.tools?.some((t: any) => t.function.name === "issue_refund")) { // plays the refund agent's script
    const results = body.messages.filter((m: any) => m.role === "tool").map((m: any) => JSON.parse(m.content));
    const order_id = /TOM-\d+/.exec(JSON.stringify(body.messages.filter((m: any) => m.role === "user")))?.[0];
    if (!order_id) return { content: "Please share your order id." };
    if (results.length === 0) return call("get_order", { order_id });
    if (results.length === 1) return call("check_refund_policy", { order_id, reason: "never_arrived" });
    if (results.length === 2 && results[1].decision === "refund") return call("issue_refund", { order_id, amount_inr: results[1].amount_inr, reason: "never_arrived" });
    return { content: results.at(-1).refund_id ? `Refunded ₹${results.at(-1).amount_inr}.` : "This needs a human." };
  }
  if (body.tools?.length && last.role !== "tool") return call(body.tools[0].function.name, { city: "Pune" });
  if (text.startsWith("<message>")) return { content: JSON.stringify({ topic: /ballot/.test(text) ? "politics" : null }) };
  if (text.startsWith("<question_a>")) return { content: JSON.stringify({ same: !/frozen/.test(text) }) };
  if (body.response_format || /JSON only/.test(JSON.stringify(body.messages))) return { content: JSON.stringify({ city: "Pune", decision: "reject" }) };
  return { content: `You said: ${text}` };
}

app.post<{ Params: { p: string } }>("/:p/chat/completions", async (req, reply) => {
  const body = req.body as any, s = of(req.params.p);
  if (calls.length > 500) calls = [];
  calls.push({ provider: req.params.p, body });
  if (s.mode === "hang") { await sleep(60_000); return reply.code(504).send({}); }
  if (s.mode === "500") return reply.code(500).send({ error: { message: "mock failure" } });
  if (s.mode === "429") return reply.code(429).send({ error: { message: "mock quota" } });
  if (s.mode === "400") return reply.code(400).send({ error: { message: "mock bad request" } });
  await sleep(s.delayMs);
  const message: any = decide(body);
  if (s.badJson > 0) { s.badJson--; message.content = "not json at all"; }
  const usage = { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 };
  if (!body.stream) return { id: "x", object: "chat.completion", model: body.model, choices: [{ index: 0, message: { role: "assistant", ...message }, finish_reason: message.tool_calls ? "tool_calls" : "stop" }], usage };

  reply.hijack();
  reply.raw.writeHead(200, { "content-type": "text/event-stream" });
  const send = (choices: any[], extra = {}) => reply.raw.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", model: body.model, choices, ...extra })}\n\n`);
  if (message.tool_calls) {
    const args = message.tool_calls[0].function.arguments;
    send([{ index: 0, delta: { tool_calls: [{ index: 0, ...message.tool_calls[0], function: { name: message.tool_calls[0].function.name, arguments: "" } }] } }]);
    for (const piece of [args.slice(0, 5), args.slice(5)]) send([{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: piece } }] } }]);
    send([{ index: 0, delta: {}, finish_reason: "tool_calls" }]);
  } else {
    for (const word of message.content.split(/(?<= )/)) {
      send([{ index: 0, delta: { content: word }, finish_reason: null }]);
      if (s.mode === "midstream") { await sleep(50); return void reply.raw.destroy(); }
      await sleep(Number(process.env.MOCK_CHUNK_MS ?? 1));
    }
    send([{ index: 0, delta: {}, finish_reason: "stop" }]);
  }
  send([], { usage });
  reply.raw.end("data: [DONE]\n\n");
});

await app.listen({ port: env.mockPort, host: "0.0.0.0" });
console.log("mock provider on", env.mockPort);
