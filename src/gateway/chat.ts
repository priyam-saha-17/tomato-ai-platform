// POST /v1/chat/completions: the hot path, top to bottom.
//
//   authenticate -> validate -> prompt registry -> redact PII -> rpm + budget -> blocked topics
//   -> cache -> route to a provider (retries, fallback) -> check JSON schema -> respond
//   ---------------------------- hot path ends here ----------------------------
//   -> settle budget, store in cache, emit trace, emit shadow job
//
// Everything after "respond" runs once the client already has its answer.
import type { FastifyReply, FastifyRequest } from "fastify";
import { costMicro, findModel, models, POLICIES, type Model, type Policy } from "../shared/catalog.ts";
import { env } from "../shared/env.ts";
import { newId, sha256 } from "../shared/ids.ts";
import { STREAMS } from "../shared/redis.ts";
import { redactMessages, redactText, type PiiCounts } from "../shared/pii.ts";
import { render } from "../shared/template.ts";
import { log } from "../shared/log.ts";
import { authenticate, getPrompt, getRoute, type Team, type Variant } from "./config.ts";
import { ApiError } from "./errors.ts";
import { admit, settle, type Admission } from "./limits.ts";
import { checkTopics } from "./topics.ts";
import { lookup, scopeOf, store, textOf, type CachedAnswer, type Lookup } from "./cache.ts";
import { uncacheableReason } from "./cache-safety.ts";
import { rank, route, resolvePinned, type Attempt, type JsonResult, type StreamResult } from "./router.ts";
import { outputChecker, repairRequest } from "./schema.ts";
import { ProviderError } from "./provider.ts";
import { sseLine } from "./sse.ts";
import { clip, emit } from "./trace.ts";

interface Usage { prompt_tokens: number; completion_tokens: number; total_tokens: number }
const roughTokens = (text: string) => Math.ceil(text.length / 4);

/** Hidden "thinking" tokens are billed as output but sometimes only appear in the total. Count them. */
function normalUsage(u: any): Usage | null {
  if (!u) return null;
  const prompt = u.prompt_tokens ?? 0;
  const completion = Math.max(u.completion_tokens ?? 0, (u.total_tokens ?? 0) - prompt);
  return { ...u, prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion };
}

export async function chat(req: FastifyRequest, reply: FastifyReply) {
  const started = performance.now();
  const id = newId("tr");
  const since = () => Math.round(performance.now() - started);
  const header = (name: string) => (Array.isArray(req.headers[name]) ? req.headers[name][0] : req.headers[name]) as string | undefined;

  const clientGone = new AbortController();
  reply.raw.on("close", () => { if (!reply.raw.writableFinished) clientGone.abort(); });

  // Everything the trace needs, filled in along the way.
  const attempts: Attempt[] = [];
  const guardrails: Record<string, any> = {};
  let team: Team | undefined, admission: Admission | undefined, model: Model | undefined;
  let request: any = req.body, policy: Policy | undefined, routeName = "", cache = "off", looked: Lookup | undefined;
  let promptName: string | undefined, promptVersion: number | undefined, variant: Variant | undefined;
  let externalMs = 0;                       // time spent waiting on others; the rest is our own overhead
  let ttftMs: number | undefined, output = "", responded = false;
  const usage: Usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  let cost = 0;
  const bill = (m: Model, raw: any, fallbackText = "") => {
    const u = normalUsage(raw) ?? { prompt_tokens: roughTokens(JSON.stringify(request.messages)), completion_tokens: roughTokens(fallbackText), total_tokens: 0 };
    usage.prompt_tokens += u.prompt_tokens; usage.completion_tokens += u.completion_tokens;
    usage.total_tokens = usage.prompt_tokens + usage.completion_tokens;
    cost += costMicro(m, u.prompt_tokens, u.completion_tokens);
    return u;
  };
  let overheadMs = 0;
  const metaHeaders = () => {
    overheadMs = Math.max(0, performance.now() - started - externalMs);
    const h: Record<string, string> = { "x-tomato-trace-id": id, "x-tomato-cache": cache, "x-tomato-overhead-ms": overheadMs.toFixed(1), ...admission?.headers };
    if (routeName) h["x-tomato-route"] = routeName;
    if (model) { h["x-tomato-provider"] = model.provider; h["x-tomato-model"] = model.id; }
    if (attempts.length) {
      h["x-tomato-fallback"] = String(isFallback());
      h["x-tomato-attempts"] = attempts.map((a) => `${a.provider}/${a.model}:${a.outcome}`).join(", ");
    }
    if (promptVersion) h["x-tomato-prompt"] = `${promptName}@${promptVersion}`;
    if (variant) h["x-tomato-variant"] = variant.name;
    return h;
  };
  const isFallback = () => attempts.some((a) => a.outcome !== "ok" && a.model !== model?.id);

  let status = 200, errorCode: string | undefined;
  try {
    team = await authenticate(header("authorization"));
    validate(request);
    const wantsStream = request.stream === true;

    // ---- Which route? A known model is honoured, a named route or policy name is used, anything else follows the team policy.
    const asked = String(request.model ?? "auto");
    let pinned = resolvePinned(asked);
    if (!pinned) { // an explicit model choice is never overridden by an experiment
      variant = pickVariant(team, request.user ?? header("x-tomato-session") ?? id);
      pinned = resolvePinned(variant?.model);
    }
    const named = pinned ? null : POLICIES.includes(asked as Policy) ? { name: asked, policy: asked as Policy, models: [] } : await getRoute(asked);
    policy = named?.policy ?? team.policy;
    routeName = pinned ? `model:${pinned.id}` : named ? `route:${named.name}` : `team:${policy}`;

    // ---- Prompt registry: {"prompt": {"name", "version"?, "variables"?}} becomes the system message.
    if (request.prompt?.name) {
      promptName = String(request.prompt.name);
      const p = await getPrompt(promptName, request.prompt.version ?? variant?.promptVersion);
      if (!p) throw new ApiError(404, "prompt_not_found", `Prompt '${promptName}' has no ${request.prompt.version ? `version ${request.prompt.version}` : "production version"}.`);
      promptVersion = p.version;
      let system: string;
      try { system = render(p.template, request.prompt.variables); } catch (e: any) { throw new ApiError(400, "missing_prompt_variables", e.message); }
      request = { ...request, messages: [{ role: "system", content: system }, ...request.messages] };
    }

    // ---- PII leaves the request here. From this line on nobody sees the original: not the provider, cache, trace or logs.
    const pii: PiiCounts = {};
    request = { ...request, messages: redactMessages(request.messages, pii) };
    if (Object.keys(pii).length) guardrails.pii = pii;

    const checkOutput = outputChecker(request.response_format);

    // ---- Limits. Reserve an estimate now; settle() replaces it with the real cost later.
    const priced = pinned ?? rank("cheapest", models)[0] ?? { inUsd: 0.1, outUsd: 0.4 };
    const inputTokens = roughTokens(JSON.stringify(request.messages) + JSON.stringify(request.tools ?? ""));
    const outputGuess = Math.min(request.max_completion_tokens ?? request.max_tokens ?? 512, 4_096);
    admission = await admit(team, id, costMicro(priced, inputTokens, 0), costMicro(priced, inputTokens, outputGuess));

    const chaos = parseChaos(header("x-tomato-chaos"));
    const question = request.messages.at(-1)?.role === "user" ? textOf(request.messages.at(-1).content) : "";

    // ---- Blocked topics. All user turns are word-matched; the classifier reads the newest one.
    if (team.blocked_topics.length) {
      const userText = request.messages.filter((m: any) => m.role === "user").map((m: any) => textOf(m.content)).at(-1) ?? "";
      const verdict = await checkTopics(userText, team.blocked_topics, { teamId: team.id, signal: clientGone.signal, chaos: chaos.providers });
      externalMs += verdict.externalMs;
      guardrails.topics = { layer: verdict.layer, blocked: verdict.topic, tokens: verdict.tokens };
      if (verdict.topic) throw new ApiError(400, "blocked_topic", `This request was blocked: the topic '${verdict.topic}' is not allowed for team '${team.name}'.`, "content_policy_violation");
    }

    // ---- Cache.
    const scope = scopeOf(request, `${routeName}|${promptName ?? ""}@${promptVersion ?? ""}`);
    const skip = !team.cache_enabled ? "off" : header("x-tomato-cache") === "bypass" ? "bypass"
      : header("x-tomato-chaos") ? "bypass" : uncacheableReason(request, question, !!guardrails.pii) ? "skip" : null;
    cache = skip ?? "miss";
    if (cache === "skip") guardrails.cache_skip = uncacheableReason(request, question, !!guardrails.pii);
    if (!skip) {
      looked = await lookup(team, scope, question, clientGone.signal);
      externalMs += looked.externalMs;
      if (looked.rejected) guardrails.cache_rejected = looked.rejected;
      if (looked.checkedBy) guardrails.cache_checked_by = looked.checkedBy;
      if (looked.answer) {
        cache = looked.status;
        const a: CachedAnswer = looked.answer;
        output = a.message.content ?? "";
        model = findModel(a.model);
        if (wantsStream) {
          openSse(reply, metaHeaders());
          responded = true; ttftMs = since();
          sendAsStream(reply, id, a.model, a.message, "stop", request.stream_options?.include_usage ? a.usage : null);
        } else {
          reply.headers(metaHeaders()).send(completion(id, a.model, a.message, "stop", a.usage));
          responded = true;
        }
        return reply;
      }
    }

    // ---- Provider call.
    const base = {
      request, policy, teamId: team.id, signal: clientGone.signal, pinned: pinned ?? undefined, only: named?.models,
      noFallback: header("x-tomato-no-fallback") === "true", chaos: chaos.providers, attempts,
    };
    const timed = async <T>(p: Promise<T>) => { const s = performance.now(); try { return await p; } finally { externalMs += performance.now() - s; } };
    // JSON output must be checked before the client sees it, so such streams are buffered and replayed.
    const liveStream = wantsStream && !checkOutput;
    let finish = "stop", message: any;

    if (liveStream) {
      const s = await timed(route({ ...base, stream: true })) as StreamResult;
      model = s.model;
      openSse(reply, metaHeaders());
      responded = true; ttftMs = since();
      const r = await pipe(reply, s, id, request.stream_options?.include_usage === true, (raw, text) => bill(s.model, raw, text), clientGone.signal);
      ({ message, finish } = r);
      output = message.content ?? "";
      if (r.error) { status = r.error.status; errorCode = r.error.code; }
    } else {
      let r = await timed(route({ ...base, stream: false })) as JsonResult;
      model = r.model;
      let u = bill(r.model, r.body.usage, r.body.choices[0].message?.content ?? "");
      ({ message, finish } = tidy(r.body.choices[0]));
      if (chaos.badJson && checkOutput) message.content = `{"broken": `; // test hook: forces the repair path

      if (checkOutput && !message.tool_calls?.length) {
        let check = checkOutput(message.content ?? "");
        if (!check.ok) {
          guardrails.schema = { repaired: false, first_errors: check.errors };
          r = await timed(route({ ...base, pinned: model, stream: false, request: repairRequest(request, message.content ?? "", check.errors) })) as JsonResult;
          model = r.model;
          bill(r.model, r.body.usage, r.body.choices[0].message?.content ?? "");
          u = { ...usage }; // the client sees the true total of both calls
          ({ message, finish } = tidy(r.body.choices[0]));
          check = checkOutput(message.content ?? "");
          if (!check.ok) {
            guardrails.schema.second_errors = check.errors;
            throw new ApiError(422, "schema_validation_failed", `The model's output did not match the JSON schema, even after one repair attempt: ${check.errors}`, "invalid_output_error");
          }
          guardrails.schema.repaired = true;
        } else guardrails.schema = { valid: true };
        message.content = check.json;
      }
      output = message.content ?? "";
      if (wantsStream) {
        openSse(reply, metaHeaders());
        responded = true; ttftMs = since();
        sendAsStream(reply, id, model.id, message, finish, request.stream_options?.include_usage ? u : null);
      } else {
        const headers = { ...metaHeaders(), "x-tomato-cost-inr": (cost / 1e6).toFixed(6) };
        reply.headers(headers).send(completion(id, model.id, message, finish, u));
        responded = true;
      }
    }
    if (message.tool_calls?.length && !output) output = JSON.stringify(message.tool_calls.map((c: any) => c.function));

    // ================= The hot path ends here. The client has its answer. =================
    if (cache === "miss" && status === 200 && finish === "stop" && message.content && !message.tool_calls?.length) {
      void store(team, scope, question, { model: model.id, provider: model.provider, message: { role: "assistant", content: message.content }, usage: { ...usage } }, looked?.embedding ?? null);
    }
    if (team.shadow_model && Math.random() * 100 < team.shadow_pct && status === 200 && !message.tool_calls?.length) {
      const { stream, stream_options, prompt, user, ...copy } = request;
      emit(STREAMS.shadow, { trace_id: id, team_id: team.id, candidate: team.shadow_model, request: copy,
        primary: { model: model.id, ms: since(), cost, output: redactText(output).text } });
    }
  } catch (e: any) {
    const err = e instanceof ApiError ? e
      : e instanceof ProviderError && e.kind === "cancelled" ? new ApiError(499, "client_closed_request", "The client disconnected.")
      : new ApiError(500, "internal_error", "Something went wrong inside the gateway.", "server_error");
    if (err.status === 500) log("gateway", "unexpected error", { trace: id, error: e?.stack ?? String(e) });
    status = err.status; errorCode = err.code;
    if (!responded && !reply.raw.destroyed) reply.code(err.status).headers({ ...metaHeaders(), ...err.headers }).send(err.body());
    else if (!reply.raw.writableEnded) reply.raw.end();
  } finally {
    if (team) {
      if (admission) void settle(team.id, admission.reserved, cost, usage.total_tokens);
      emit(STREAMS.traces, {
        id, ts: new Date().toISOString(), team_id: team.id, key_id: team.key_id, route: routeName, policy, requested_model: String(request?.model ?? "").slice(0, 200),
        provider: model?.provider, model: model?.id, status, error_code: errorCode, stream: request?.stream === true,
        prompt_tokens: usage.prompt_tokens, completion_tokens: usage.completion_tokens, cost_micro: cost,
        latency_ms: since(), ttft_ms: ttftMs, provider_ms: Math.round(externalMs), overhead_ms: Math.round(overheadMs * 10) / 10,
        cache, similarity: looked?.similarity, fallback: isFallback(), attempts, guardrails,
        prompt_name: promptName, prompt_version: promptVersion, experiment: variant ? team.experiment?.name : undefined, variant: variant?.name,
        session_id: header("x-tomato-session")?.slice(0, 100),
        // admission is only set after redaction, so an un-redacted request can never reach a trace.
        input: admission ? clip(request.messages) : null, output: clip(redactText(output).text),
      });
    }
  }
  return reply;
}

function validate(b: any) {
  const bad = (m: string) => new ApiError(400, "invalid_request", m);
  if (!b || typeof b !== "object") throw bad("The body must be a JSON object.");
  if (!Array.isArray(b.messages) || !b.messages.length) throw bad("'messages' must be a non-empty array.");
  for (const m of b.messages) {
    if (!m || !["system", "developer", "user", "assistant", "tool", "function"].includes(m.role)) throw bad("Every message needs a valid 'role'.");
    if (m.role === "developer") m.role = "system"; // not every provider knows the newer name
  }
  if (b.tools !== undefined && !Array.isArray(b.tools)) throw bad("'tools' must be an array.");
  if (Array.isArray(b.tools) && !b.tools.length) delete b.tools;
}

/** "fail-provider=groq" (our tests also allow a comma list) and "bad-json". */
function parseChaos(value: string | undefined) {
  const providers = new Set<string>();
  let badJson = false;
  for (const part of (value ?? "").split(";")) {
    const [k, v] = part.split("=").map((s) => s.trim().toLowerCase());
    if (k === "fail-provider" && v) for (const name of v.split(",")) providers.add(name.trim());
    if (k === "bad-json") badJson = true;
  }
  return { providers, badJson };
}

/** A/B test: the same user always lands in the same variant, because the choice is a hash and not a dice roll. */
export function pickVariant(team: Pick<Team, "experiment">, unit: string): Variant | undefined {
  const e = team.experiment;
  if (!e?.variants?.length) return undefined;
  const total = e.variants.reduce((s, v) => s + v.weight, 0);
  let point = (parseInt(sha256(`${e.name}:${unit}`).slice(0, 8), 16) / 0xffffffff) * total;
  for (const v of e.variants) { point -= v.weight; if (point <= 0) return v; }
  return e.variants.at(-1);
}

function tidy(choice: any) {
  const { reasoning, reasoning_content, ...message } = choice.message ?? {};
  message.role = "assistant";
  message.content ??= message.tool_calls?.length ? null : "";
  if (Array.isArray(message.content)) message.content = textOf(message.content.filter((p: any) => p.type === "text"));
  if (!message.tool_calls?.length) delete message.tool_calls;
  else message.tool_calls = message.tool_calls.map((c: any) => ({ ...c, type: "function", function: { ...c.function, arguments: argsText(c.function?.arguments) } }));
  const finish = message.tool_calls ? "tool_calls" : choice.finish_reason ?? "stop";
  return { message, finish };
}

/** The OpenAI format wants arguments as a JSON string; some providers send an object. */
const argsText = (a: unknown) => (typeof a === "string" ? a : a == null ? "" : JSON.stringify(a));

const completion = (id: string, model: string, message: any, finish: string, usage: any) => ({
  id: `chatcmpl-${id}`, object: "chat.completion", created: Math.floor(Date.now() / 1000), model,
  choices: [{ index: 0, message, logprobs: null, finish_reason: finish }], usage,
});
const chunkOf = (id: string, model: string, choices: any[], usage?: any) => ({
  id: `chatcmpl-${id}`, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model, choices, ...(usage !== undefined ? { usage } : {}),
});

function openSse(reply: FastifyReply, headers: Record<string, string>) {
  reply.hijack(); // we write to the socket ourselves from here on
  reply.raw.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform", connection: "keep-alive", "x-accel-buffering": "no", ...headers });
}

/** Replay a finished answer as a stream (cache hits and schema-checked output). */
function sendAsStream(reply: FastifyReply, id: string, model: string, message: any, finish: string, usage: any) {
  const w = (d: unknown) => reply.raw.write(sseLine(d));
  w(chunkOf(id, model, [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }]));
  for (const piece of (message.content ?? "").match(/[\s\S]{1,80}/g) ?? []) w(chunkOf(id, model, [{ index: 0, delta: { content: piece }, finish_reason: null }]));
  if (message.tool_calls) w(chunkOf(id, model, [{ index: 0, delta: { tool_calls: message.tool_calls.map((c: any, index: number) => ({ index, ...c })) }, finish_reason: null }]));
  w(chunkOf(id, model, [{ index: 0, delta: {}, finish_reason: finish }]));
  if (usage) w(chunkOf(id, model, [], usage));
  w("[DONE]");
  reply.raw.end();
}

/** Forward a live provider stream chunk by chunk, while collecting the text and usage for billing and the trace. */
async function pipe(reply: FastifyReply, s: StreamResult, id: string, sendUsage: boolean, bill: (rawUsage: any, text: string) => Usage, gone: AbortSignal) {
  const write = async (d: unknown) => {
    if (!reply.raw.write(sseLine(d)) && !gone.aborted) {
      // The client reads slower than the provider writes. Pause, so chunks do not pile up in memory.
      await new Promise<void>((r) => { const done = () => { reply.raw.off("drain", done); gone.removeEventListener("abort", done); r(); }; reply.raw.once("drain", done); gone.addEventListener("abort", done); });
    }
  };
  let content = "", finish = "stop", rawUsage: any, error: { status: number; code: string } | undefined, first = true;
  const calls: any[] = [];
  try {
    for await (const c of s.chunks) {
      if (gone.aborted) throw new ProviderError("cancelled", 499, "client disconnected");
      rawUsage = c.usage ?? c.x_groq?.usage ?? rawUsage;
      const choice = c.choices?.[0];
      if (!choice) continue;
      const delta: any = {};
      if (first) { delta.role = "assistant"; first = false; }
      const text = textOf(choice.delta?.content);
      if (text) { delta.content = text; content += text; }
      if (choice.delta?.tool_calls?.length) delta.tool_calls = choice.delta.tool_calls.map((t: any) => mergeToolCall(calls, t));
      if (choice.finish_reason) finish = calls.length ? "tool_calls" : choice.finish_reason;
      if (Object.keys(delta).length || choice.finish_reason) {
        await write(chunkOf(id, s.model.id, [{ index: 0, delta, finish_reason: choice.finish_reason ? finish : null }], sendUsage ? null : undefined));
      }
    }
  } catch (e: any) {
    const cancelled = gone.aborted;
    error = cancelled ? { status: 499, code: "client_closed_request" } : { status: 502, code: "stream_interrupted" };
    s.abort();
    if (!cancelled) await write({ error: { message: "The provider failed mid-answer. Text already sent may be incomplete.", type: "server_error", param: null, code: "stream_interrupted" } });
  }
  const usage = bill(rawUsage, content);
  if (!error) {
    if (sendUsage) await write(chunkOf(id, s.model.id, [], usage));
    await write("[DONE]");
  }
  reply.raw.end();
  return { message: { role: "assistant", content, ...(calls.length ? { tool_calls: calls } : {}) }, finish, error };
}

/** Collect streamed tool calls. Some providers send every parallel call with index 0; a new id means a new call. */
function mergeToolCall(calls: any[], t: any) {
  let index = t.index ?? Math.max(0, calls.length - 1);
  if (t.id && calls[index] && calls[index].id !== t.id) {
    const known = calls.findIndex((c) => c.id === t.id);
    index = known >= 0 ? known : calls.length;
  }
  const call = (calls[index] ??= { id: t.id, type: "function", function: { name: "", arguments: "" } });
  if (t.extra_content) call.extra_content = t.extra_content;
  if (t.function?.name) call.function.name = t.function.name;
  const args = argsText(t.function?.arguments);
  call.function.arguments += args;
  return { ...t, index, ...(t.function ? { function: { ...t.function, arguments: args } } : {}) };
}
