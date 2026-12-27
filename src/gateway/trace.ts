// Emits one trace per request to a Redis Stream. The request path only pushes onto an in-memory list;
// a timer ships the list in batches. If Redis is slow or down, traces are dropped, never requests.
import { redis, STREAMS } from "../shared/redis.ts";
import { log } from "../shared/log.ts";

const MAX_BUFFERED = 2_000;
let buffer: { stream: string; data: unknown }[] = [];
let dropped = 0;

export function emit(stream: string, data: unknown) {
  if (buffer.length >= MAX_BUFFERED) { dropped++; return; }
  buffer.push({ stream, data });
}

async function flush() {
  if (!buffer.length) return;
  const batch = buffer.splice(0, 100);
  try {
    const p = redis.pipeline();
    // MAXLEN bounds Redis memory if the worker is down for a long time.
    for (const { stream, data } of batch) p.xadd(stream, "MAXLEN", "~", 3_000, "*", "d", JSON.stringify(data));
    const results = await p.exec();
    const failed = results?.find(([e]) => e);
    if (failed) throw failed[0];
  } catch (e: any) {
    buffer = [...batch, ...buffer].slice(0, MAX_BUFFERED); // try again on the next tick
    log("gateway", "trace flush failed", { error: e.message, waiting: buffer.length });
  }
  if (dropped) { log("gateway", "traces dropped", { dropped }); dropped = 0; }
}

let running = false;
export function startTraceShipping() {
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try { while (buffer.length > 0) { const before = buffer.length; await flush(); if (buffer.length >= before) break; } } finally { running = false; }
  }, 200);
  return async () => { clearInterval(timer); await flush(); };
}

/** Keep stored inputs and outputs small. Called only with text that is already redacted. */
export function clip(value: any, max = 4_000): any {
  const s = JSON.stringify(value);
  if (!s || s.length <= max) return value;
  return typeof value === "string" ? value.slice(0, max) + "…" : { truncated: s.slice(0, max) + "…" };
}
