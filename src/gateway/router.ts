// Picks which models to try, in what order, and moves to the next one when a provider fails.
import { models, findModel, type Model, type Policy } from "../shared/catalog.ts";
import { env } from "../shared/env.ts";
import { breakerFor } from "./breaker.ts";
import { callProvider, ProviderError, toProviderError } from "./provider.ts";
import { nextWithin, readSse } from "./sse.ts";
import { ApiError } from "./errors.ts";

export interface Attempt { provider: string; model: string; outcome: string; status: number; ms: number; error?: string }
export interface RouteRequest {
  request: any; stream: boolean; policy: Policy; teamId: string; signal: AbortSignal;
  pinned?: Model;             // try this model first
  only?: string[];            // restrict to these model ids (named routes)
  noFallback?: boolean;       // evals compare models, so a silent switch would spoil the result
  chaos: Set<string>;         // provider names to treat as failing
  attempts: Attempt[];        // filled in as we go, ends up in the trace
}
export interface JsonResult { model: Model; body: any }
export interface StreamResult { model: Model; chunks: AsyncGenerator<any>; abort: () => void }

// ---- Live latency: a moving average per model, used by the "fastest" policy. ----
const latency = new Map<string, number>();
export const latencyOf = (m: Model) => latency.get(m.id) ?? m.priorMs;
const recordLatency = (m: Model, ms: number) => latency.set(m.id, latencyOf(m) * 0.7 + ms * 0.3);

// ---- After a 429 the model rests until its limit resets. This is per model, as provider quotas are. ----
const restingUntil = new Map<string, number>();
export const isResting = (m: Model) => (restingUntil.get(m.id) ?? 0) > Date.now();

const blendedPrice = (m: Model) => m.inUsd * 3 + m.outUsd; // typical chat traffic is about 3 parts input to 1 part output

export function rank(policy: Policy, pool: Model[]): Model[] {
  const score: Record<Policy, (m: Model) => number> = {
    cheapest: blendedPrice,
    fastest: latencyOf,
    best: (m) => -m.quality,
  };
  return [...pool].sort((a, b) => score[policy](a) - score[policy](b));
}

export function candidates(r: Pick<RouteRequest, "policy" | "pinned" | "only" | "noFallback">): Model[] {
  if (r.pinned && r.noFallback) return [r.pinned];
  const pool = r.only?.length ? models.filter((m) => r.only!.includes(m.id)) : models;
  const ranked = rank(r.policy, pool).filter((m) => m.id !== r.pinned?.id);
  const ordered = r.pinned ? [r.pinned, ...ranked] : ranked;
  // Resting models go last rather than away: if everything else fails, their quota may have reset.
  return [...ordered.filter((m) => !isResting(m)), ...ordered.filter(isResting)];
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const backoffMs = (retry: number) => 150 * 2 ** retry + Math.random() * 100; // jitter stops clients retrying in step
const SAME_MODEL_RETRIES = 1;

/**
 * Try candidates in order until one succeeds.
 * For streams, "succeeds" means the first real chunk arrived. Until then nothing was sent to the
 * client, so falling back is invisible. After that, switching models would garble the answer.
 */
export async function route(r: RouteRequest): Promise<JsonResult | StreamResult> {
  if (!models.length) throw new ApiError(503, "no_providers", "No LLM provider is configured. Set at least one provider API key.", "server_error");
  const deadline = Date.now() + env.requestTimeoutMs * 1.5;
  const failedProviders = new Set<string>();
  let last: ProviderError | undefined;

  for (const model of candidates(r)) {
    if (failedProviders.has(model.provider)) continue; // the whole provider is down, not only one model
    const chaos = r.chaos.has(model.provider);
    const breaker = breakerFor(model.provider, chaos ? r.teamId : undefined);

    for (let retry = 0; ; retry++) {
      if (Date.now() > deadline) throw exhausted(r, last);
      if (!breaker.tryAcquire()) {
        r.attempts.push({ provider: model.provider, model: model.id, outcome: "breaker_open", status: 0, ms: 0 });
        failedProviders.add(model.provider);
        break;
      }
      const start = performance.now();
      const ms = () => Math.round(performance.now() - start);
      try {
        const result = r.stream ? await openStream(model, r, chaos) : await fetchJson(model, r, chaos);
        breaker.success();
        recordLatency(model, ms());
        r.attempts.push({ provider: model.provider, model: model.id, outcome: "ok", status: 200, ms: ms() });
        return result;
      } catch (e) {
        const err = toProviderError(e, model.provider);
        r.attempts.push({ provider: model.provider, model: model.id, outcome: err.kind, status: err.status, ms: ms(), error: err.message });
        last = err;
        if (err.kind === "cancelled") { breaker.release(); throw err; }

        const unhealthy = err.kind === "server" || err.kind === "network" || err.kind === "timeout";
        if (unhealthy) breaker.failure(); else breaker.release();

        if (err.kind === "rate_limit") {
          if (err.retryAfterMs > 0 && err.retryAfterMs <= 1_000 && retry < SAME_MODEL_RETRIES) { await sleep(err.retryAfterMs); continue; }
          restingUntil.set(model.id, Date.now() + Math.min(err.retryAfterMs || 20_000, 10 * 60_000));
          break;                                   // next model, possibly at the same provider
        }
        // A quick 5xx is often a blip, so retry once. A timeout already cost the user seconds: move on.
        if ((err.kind === "server" || err.kind === "network") && retry < SAME_MODEL_RETRIES) { await sleep(backoffMs(retry)); continue; }
        // A rejected key or a retired model will not fix itself, so it goes to the back of the line for a while.
        if (err.kind === "not_found") restingUntil.set(model.id, Date.now() + err.retryAfterMs);
        if (err.kind === "auth") for (const m of models) if (m.provider === model.provider) restingUntil.set(m.id, Date.now() + err.retryAfterMs);
        if (unhealthy || err.kind === "auth") failedProviders.add(model.provider);
        break;
      }
    }
  }
  throw exhausted(r, last);
}

function exhausted(r: RouteRequest, last?: ProviderError): ApiError {
  // If every provider called the request itself invalid, it is the caller's mistake, not an outage.
  const real = r.attempts.filter((a) => a.outcome !== "breaker_open");
  if (last && real.length && real.every((a) => a.outcome === "bad_request")) return new ApiError(400, "provider_rejected_request", last.message);
  if (real.length && real.some((a) => a.outcome === "rate_limit") && real.every((a) => a.outcome === "rate_limit" || a.outcome === "auth" || a.outcome === "not_found")) {
    return new ApiError(429, "providers_rate_limited", "Every available provider is rate limited right now. Try again shortly.", "rate_limit_error", { "retry-after": "20" });
  }
  return new ApiError(503, "all_providers_failed", `No provider could serve this request. Last error: ${last?.message ?? "all circuit breakers are open"}`, "server_error", { "retry-after": "15" });
}

async function fetchJson(model: Model, r: RouteRequest, chaos: boolean): Promise<JsonResult> {
  const { response } = await callProvider(model, r.request, { stream: false, signal: r.signal, chaos });
  const body: any = await response.json();
  if (!body.choices?.length) throw new ProviderError("server", 502, `${model.provider} returned no choices`);
  return { model, body };
}

const hasOutput = (c: any) => c.choices?.some((x: any) => x.delta?.content || x.delta?.tool_calls?.length || x.finish_reason);

async function openStream(model: Model, r: RouteRequest, chaos: boolean): Promise<StreamResult> {
  const { response, abort } = await callProvider(model, r.request, { stream: true, signal: r.signal, chaos });
  const upstream = readSse(response.body!);
  const timedOut = (what: string) => () => {
    const e = new ProviderError("timeout", 504, `${model.provider} ${what}`);
    abort.abort(e);
    return e;
  };
  // Hold back chunks until there is real output, so an empty or broken stream can still fall back.
  const held: any[] = [];
  for (;;) {
    const { value, done } = await nextWithin(upstream, env.firstByteTimeoutMs, timedOut("sent no output in time"));
    if (done) throw new ProviderError("server", 502, `${model.provider} closed the stream without output`);
    if (value.error) throw new ProviderError("server", value.error.code >= 400 ? value.error.code : 502, value.error.message ?? "stream error");
    held.push(value);
    if (hasOutput(value)) break;
  }
  async function* chunks() {
    yield* held;
    for (;;) {
      const { value, done } = await nextWithin(upstream, env.firstByteTimeoutMs, timedOut("stalled mid-stream"));
      if (done) return;
      if (value.error) throw new ProviderError("server", 502, value.error.message ?? "stream error");
      yield value;
    }
  }
  return { model, chunks: chunks(), abort: () => abort.abort(new ProviderError("cancelled", 499, "client disconnected")) };
}

/** A pinned model the caller asked for by name, if we know it. */
export const resolvePinned = (name: string | undefined) => (name ? findModel(name) : undefined);

export function health() {
  return models.map((m) => ({
    provider: m.provider, model: m.id, breaker: breakerFor(m.provider).state, resting: isResting(m), latency_ms: Math.round(latencyOf(m)),
  }));
}
