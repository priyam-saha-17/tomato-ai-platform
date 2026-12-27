// Talks to one provider. All of ours speak the OpenAI wire format, so this file only holds
// the differences between them, plus timeouts and error classification.
import { providers, type Model } from "../shared/catalog.ts";
import { env } from "../shared/env.ts";
import { redactText } from "../shared/pii.ts";

export type FailureKind = "rate_limit" | "server" | "timeout" | "network" | "auth" | "not_found" | "bad_request" | "cancelled";
export class ProviderError extends Error {
  kind: FailureKind; status: number; retryAfterMs: number;
  constructor(kind: FailureKind, status: number, message: string, retryAfterMs = 0) {
    super(redactText(message).text.slice(0, 400)); // providers may echo the prompt in errors
    this.kind = kind; this.status = status; this.retryAfterMs = retryAfterMs;
  }
}

// Only fields every provider accepts are forwarded. Our own extensions and "user" (may hold PII) are not.
const FORWARD = ["temperature", "top_p", "stop", "seed", "presence_penalty", "frequency_penalty", "tools", "tool_choice", "parallel_tool_calls", "response_format"];

export function buildBody(model: Model, request: any, stream: boolean) {
  const body: any = { model: model.id, messages: request.messages, stream };
  for (const f of FORWARD) if (request[f] !== undefined && request[f] !== null) body[f] = request[f];
  const maxTokens = request.max_completion_tokens ?? request.max_tokens;
  if (maxTokens) body.max_tokens = maxTokens;
  if (stream) body.stream_options = { include_usage: true }; // always ask, because billing depends on it

  if (body.response_format?.type === "json_schema" && !model.jsonSchema) {
    // No native schema support: describe the schema in words. Our own validator checks the result either way.
    const schema = JSON.stringify(body.response_format.json_schema?.schema ?? {});
    body.messages = [{ role: "system", content: `Reply with only a JSON object that matches this JSON Schema:\n${schema}` }, ...body.messages];
    // Cloudflare does not support JSON mode on every model, so there we rely on the instruction and our validator.
    if (body.tools || model.provider === "cloudflare") delete body.response_format; else body.response_format = { type: "json_object" };
  }

  if (model.id.includes("gpt-oss")) {
    // These models think first, from the same token allowance: keep thinking short and leave room for the answer.
    body.reasoning_effort = "low";
    if (body.max_tokens) body.max_tokens = Math.max(body.max_tokens, 256);
  }
  if (model.provider === "groq") { delete body.presence_penalty; delete body.frequency_penalty; }
  if (model.provider === "cloudflare") {
    body.max_tokens ??= 2_048; // Cloudflare's own default is short enough to cut answers off
    body.messages = body.messages.map((m: any) => (m.content == null ? { ...m, content: "" } : m));
  }
  if (model.provider === "mistral") {
    if (body.seed !== undefined) { body.random_seed = body.seed; delete body.seed; }
    if (body.tool_choice === "required") body.tool_choice = "any";
    body.messages = body.messages.map(mistralMessage);
  }
  if (model.provider === "gemini") {
    delete body.seed; delete body.presence_penalty; delete body.frequency_penalty; delete body.parallel_tool_calls;
    body.messages = body.messages.map(geminiMessage);
  } else {
    body.messages = body.messages.map(dropExtraContent);
  }
  return body;
}

// Gemini 3 rejects a tool-call history without its "thought signature". When the call was made by another
// provider (we fell back mid-conversation) there is none, so we send Google's documented skip value.
function geminiMessage(m: any) {
  if (!m.tool_calls?.length) return m;
  return { ...m, tool_calls: m.tool_calls.map((c: any, i: number) =>
    i === 0 && !c.extra_content?.google?.thought_signature
      ? { ...c, extra_content: { google: { thought_signature: "skip_thought_signature_validator" } } } : c) };
}
const dropExtraContent = (m: any) =>
  m.tool_calls?.length ? { ...m, tool_calls: m.tool_calls.map(({ extra_content, ...c }: any) => c) } : m;

// Mistral only accepts tool-call ids of exactly 9 letters or digits. Shorten every id the same way,
// so a call and its result still match.
function mistralMessage(m: any) {
  const id = (s: string) => (/^[a-zA-Z0-9]{9}$/.test(s) ? s : shortId(s));
  if (m.tool_call_id) return { ...m, tool_call_id: id(m.tool_call_id) };
  if (m.tool_calls?.length) return { ...m, tool_calls: m.tool_calls.map((c: any) => ({ ...c, id: id(c.id) })) };
  return m;
}
function shortId(s: string) {
  let h = 0n;
  for (const ch of s) h = (h * 131n + BigInt(ch.codePointAt(0)!)) % (36n ** 9n);
  return h.toString(36).padStart(9, "0");
}

export interface CallOptions { stream: boolean; signal: AbortSignal; chaos: boolean; timeoutMs?: number }

/** Send the request. Resolves once response headers arrive; throws ProviderError on any failure. */
export async function callProvider(model: Model, request: any, opts: CallOptions): Promise<{ response: Response; abort: AbortController }> {
  if (opts.chaos) throw new ProviderError("server", 503, `chaos: ${model.provider} is failing for this request`);
  const p = providers.get(model.provider)!;
  const abort = new AbortController();
  const onClientGone = () => abort.abort(new ProviderError("cancelled", 499, "client disconnected"));
  if (opts.signal.aborted) onClientGone();
  opts.signal.addEventListener("abort", onClientGone, { once: true });
  const limit = opts.timeoutMs ?? (opts.stream ? env.firstByteTimeoutMs : env.requestTimeoutMs);
  const timer = setTimeout(() => abort.abort(new ProviderError("timeout", 504, `${model.provider} did not answer within ${limit}ms`)), limit);
  try {
    const response = await fetch(`${p.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${p.apiKey}` },
      body: JSON.stringify(buildBody(model, request, opts.stream)),
      signal: abort.signal,
    });
    if (!response.ok) throw classify(response, await response.text());
    // Headers can arrive long before the body, so a non-streaming call keeps its timer until the body is read.
    if (!opts.stream) {
      const text = await response.text();
      return { response: new Response(text, { status: 200 }), abort };
    }
    return { response, abort };
  } catch (e: any) {
    throw toProviderError(e, model.provider);
  } finally {
    clearTimeout(timer);
  }
}

export function toProviderError(e: any, provider: string): ProviderError {
  if (e instanceof ProviderError) return e;
  if (e?.cause instanceof ProviderError) return e.cause;
  return new ProviderError("network", 502, `${provider} connection failed: ${e?.cause?.code ?? e?.message}`);
}

function classify(res: Response, text: string): ProviderError {
  let message = text;
  try { const j = JSON.parse(text); const err = Array.isArray(j) ? j[0]?.error : j.error ?? j.errors?.[0] ?? j; message = err?.message ?? err?.detail ?? text; } catch { /* not JSON */ }
  if (typeof message !== "string") message = JSON.stringify(message);
  const s = res.status;
  // No quota left until a person changes the account: unpaid plan, or a spending cap. Not worth asking again soon.
  if (s === 402 || (s === 429 && /spending cap|billing details/i.test(message))) return new ProviderError("auth", s, message, 10 * 60_000);
  if (s === 429) {
    const seconds = Number(res.headers.get("retry-after")) || Number(/(?:retry|try again) in ([\d.]+)s/i.exec(message)?.[1]) || 0;
    return new ProviderError("rate_limit", s, message, seconds * 1000);
  }
  if (s === 401 || s === 403) return new ProviderError("auth", s, message, 10 * 60_000);
  if (s === 404 || s === 410) return new ProviderError("not_found", s, message, 10 * 60_000);
  if (s >= 500 || s === 408) return new ProviderError("server", s, message);
  return new ProviderError("bad_request", s, message);
}
