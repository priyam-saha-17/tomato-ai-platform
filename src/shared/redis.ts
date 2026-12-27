import { Redis } from "ioredis";
import { env } from "./env.ts";

// commandTimeout keeps a slow Redis from holding a user request hostage.
export const redis = new Redis(env.redisUrl, { commandTimeout: 1_000, maxRetriesPerRequest: 1 });
redis.on("error", (e) => console.error("redis error:", e.message));

// A blocking reader (XREADGROUP BLOCK) needs its own connection with no command timeout.
export function blockingRedis() {
  const r = new Redis(env.redisUrl, { maxRetriesPerRequest: null });
  r.on("error", (e) => console.error("redis error:", e.message));
  return r;
}

export const CONFIG_CHANNEL = "tomato:config-changed";
export const STREAMS = { traces: "tomato:traces", evals: "tomato:evals", shadow: "tomato:shadow" };

/** Tell every gateway to drop its cached teams, routes and prompts. This is what makes "promote" instant. */
export const announceConfigChange = () => redis.publish(CONFIG_CHANNEL, String(Date.now()));

export const month = (d = new Date()) => d.toISOString().slice(0, 7);
export const costKey = (teamId: string) => `spend:cost:${teamId}:${month()}`;
export const tokenKey = (teamId: string) => `spend:tokens:${teamId}:${month()}`;
export const reservedKey = (teamId: string) => `spend:reserved:${teamId}`;
