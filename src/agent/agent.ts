// The agent loop: ask the model, run the tools it picks, feed the results back, repeat until it answers.
// It never imports a provider or an LLM key. Its only route to a model is the gateway.
import { callGateway } from "../shared/gateway-client.ts";
import { redis } from "../shared/redis.ts";
import { redactText } from "../shared/pii.ts";
import { runTool, toolSpecs } from "./tools.ts";

const MAX_STEPS = 8;
export interface Step { type: "model" | "tool" | "answer" | "error"; [k: string]: unknown }

export async function runAgent(apiKey: string, session: string, userText: string, onStep: (s: Step) => void, extraHeaders: Record<string, string> = {}): Promise<string> {
  const historyKey = `agent:${session}`;
  const messages: any[] = JSON.parse((await redis.get(historyKey)) ?? "[]");
  messages.push({ role: "user", content: redactText(userText).text }); // history sits in Redis, so it must hold no raw PII

  for (let step = 0; step < MAX_STEPS; step++) {
    const r = await callGateway(apiKey, {
      model: "auto", prompt: { name: "refund-agent", variables: { channel: "in-app chat" } }, messages, tools: toolSpecs, tool_choice: "auto", temperature: 0,
    }, { "x-tomato-session": session, ...extraHeaders });
    const trace_id = r.headers.get("x-tomato-trace-id");
    if (r.status !== 200) {
      onStep({ type: "error", trace_id, status: r.status, message: r.body?.error?.message });
      return "Sorry, I cannot help right now. Please try again in a minute.";
    }
    const message = r.body.choices[0].message;
    onStep({ type: "model", trace_id, provider: r.headers.get("x-tomato-provider"), model: r.body.model, prompt: r.headers.get("x-tomato-prompt"), fallback: r.headers.get("x-tomato-fallback") === "true", ms: r.ms, tokens: r.body.usage?.total_tokens });
    messages.push(message);

    if (!message.tool_calls?.length) {
      const text = message.content || "Could you share your order id, like TOM-1001?";
      onStep({ type: "answer", text });
      await redis.set(historyKey, JSON.stringify(messages.slice(-30)), "EX", 3_600);
      return text;
    }
    for (const call of message.tool_calls) {
      let args: any = {}, result: object;
      try { args = JSON.parse(call.function.arguments || "{}"); result = await runTool(call.function.name, args); }
      catch (e: any) { result = { ok: false, error: `Bad tool call: ${e.message}` }; }
      const content = redactText(JSON.stringify(result)).text;
      onStep({ type: "tool", name: call.function.name, args, result: JSON.parse(content) });
      messages.push({ role: "tool", tool_call_id: call.id, content });
    }
  }
  return "This case needs a person. I have passed it to our support team.";
}
