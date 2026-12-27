// A small consumer-group reader over Redis Streams, shared by the trace worker and the eval runner.
// A message is acknowledged only after `handle` succeeds, so a crash means redelivery, not loss.
import { hostname } from "node:os";
import { blockingRedis, redis } from "./redis.ts";
import { log } from "./log.ts";

export async function consume(stream: string, group: string, batch: number, handle: (items: any[]) => Promise<void>, stop: AbortSignal) {
  const reader = blockingRedis();
  stop.addEventListener("abort", () => reader.disconnect());
  const me = `${hostname()}-${process.pid}`;
  const ensureGroup = () => reader.xgroup("CREATE", stream, group, "0", "MKSTREAM").catch(() => {});
  await ensureGroup();

  while (!stop.aborted) {
    try {
      // First take over messages another consumer read but never acknowledged (it crashed).
      const claimed: any = await reader.xautoclaim(stream, group, me, 60_000, "0", "COUNT", batch);
      let entries: [string, string[]][] = claimed?.[1] ?? [];
      if (!entries.length) {
        const res: any = await reader.xreadgroup("GROUP", group, me, "COUNT", batch, "BLOCK", 5_000, "STREAMS", stream, ">");
        entries = res?.[0]?.[1] ?? [];
      }
      if (!entries.length) continue;
      await handle(entries.map(([, fields]) => JSON.parse(fields[1]!)));
      const ids = entries.map(([id]) => id);
      await redis.xack(stream, group, ...ids);
      await redis.xdel(stream, ...ids);
    } catch (e: any) {
      if (stop.aborted) return;
      log(group, "queue error, will retry", { error: e.message });
      if (String(e.message).includes("NOGROUP")) await ensureGroup(); // Redis restarted and lost the stream
      await new Promise((r) => setTimeout(r, 1_000));
    }
  }
}
