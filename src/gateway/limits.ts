// Requests-per-minute and monthly budgets, checked together in one atomic Redis script.
// Atomic matters: 50 parallel requests must not all see "one slot left".
import { redis, costKey, tokenKey, reservedKey } from "../shared/redis.ts";
import { q } from "../shared/db.ts";
import { month } from "../shared/redis.ts";
import { log } from "../shared/log.ts";
import { ApiError } from "./errors.ts";
import type { Team } from "./config.ts";

// rpm is a sliding window: a sorted set holding the timestamps of the last 60 seconds of requests.
// A budget check compares spent + reserved (in-flight estimates) + this request's input cost.
const ADMIT = `
local now = tonumber(ARGV[1])
redis.call('ZREMRANGEBYSCORE', KEYS[1], 0, now - 60000)
local used = redis.call('ZCARD', KEYS[1])
if used >= tonumber(ARGV[2]) then
  local oldest = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
  return {'rpm', used, tonumber(oldest[2] or now) + 60000 - now}
end
local spent = tonumber(redis.call('GET', KEYS[2]) or '0')
local reserved = tonumber(redis.call('GET', KEYS[4]) or '0')
local budget = tonumber(ARGV[3])
if spent >= budget or spent + reserved + tonumber(ARGV[5]) > budget then return {'budget', used, spent} end
local tokens = tonumber(redis.call('GET', KEYS[3]) or '0')
if tokens >= tonumber(ARGV[4]) then return {'tokens', used, tokens} end
redis.call('ZADD', KEYS[1], now, ARGV[7])
redis.call('PEXPIRE', KEYS[1], 61000)
redis.call('INCRBY', KEYS[4], ARGV[6])
redis.call('EXPIRE', KEYS[4], 300)
return {'ok', used + 1, spent}`;

export interface Admission { reserved: number; remaining: number; headers: Record<string, string> }

export async function admit(team: Team, requestId: string, inputCost: number, estimatedCost: number): Promise<Admission> {
  await ensureCounters(team.id);
  let res: [string, number, number];
  try {
    res = await redis.eval(ADMIT, 4, `rpm:${team.key_id}`, costKey(team.id), tokenKey(team.id), reservedKey(team.id),
      Date.now(), team.rpm, Math.round(team.budget_inr * 1e6), team.token_budget, inputCost, estimatedCost, requestId) as any;
  } catch (e: any) {
    // Redis is down. We choose availability: serve the request and let the trace ledger catch up on spend.
    log("gateway", "limits unavailable, failing open", { error: e.message });
    return { reserved: 0, remaining: team.rpm, headers: {} };
  }
  const [verdict, used, extra] = res;
  if (verdict === "rpm") {
    const wait = Math.max(1, Math.ceil(extra / 1000));
    throw new ApiError(429, "rate_limit_exceeded", `Rate limit reached: ${team.rpm} requests per minute for this key. Retry in ${wait}s.`, "rate_limit_error",
      { "retry-after": String(wait), "x-ratelimit-limit-requests": String(team.rpm), "x-ratelimit-remaining-requests": "0", "x-ratelimit-reset-requests": `${wait}s` });
  }
  if (verdict === "budget") {
    throw new ApiError(429, "budget_exceeded", `Team '${team.name}' has used its monthly budget: spent ₹${(extra / 1e6).toFixed(4)} of ₹${team.budget_inr}. Ask an admin to raise it.`, "insufficient_quota");
  }
  if (verdict === "tokens") {
    throw new ApiError(429, "token_budget_exceeded", `Team '${team.name}' has used its monthly token budget: ${extra} of ${team.token_budget} tokens.`, "insufficient_quota");
  }
  const remaining = Math.max(0, team.rpm - used);
  return { reserved: estimatedCost, remaining, headers: { "x-ratelimit-limit-requests": String(team.rpm), "x-ratelimit-remaining-requests": String(remaining) } };
}

/** Replace the reservation with what the provider actually billed. */
export async function settle(teamId: string, reserved: number, cost: number, tokens: number) {
  const m = redis.multi();
  if (reserved) m.decrby(reservedKey(teamId), reserved);
  if (cost) m.incrby(costKey(teamId), cost);
  if (tokens) m.incrby(tokenKey(teamId), tokens);
  await m.exec().catch((e) => log("gateway", "settle failed", { error: e.message }));
}

// Redis on a free plan can lose its memory. If a team's counter is missing, reload it from the
// Postgres ledger with SET NX, so a restart never hands every team a fresh budget.
async function ensureCounters(teamId: string) {
  try {
    if (await redis.exists(costKey(teamId))) return;
    const [row] = await q("SELECT cost_micro, tokens FROM usage_monthly WHERE team_id = $1 AND month = $2", [teamId, month()]);
    const ttl = 40 * 86_400;
    await redis.multi().set(tokenKey(teamId), row?.tokens ?? 0, "EX", ttl, "NX").set(costKey(teamId), row?.cost_micro ?? 0, "EX", ttl, "NX").exec();
  } catch (e: any) {
    log("gateway", "could not rebuild counters", { error: e.message });
  }
}

export async function usage(team: Team) {
  await ensureCounters(team.id);
  const [cost, tokens] = await redis.mget(costKey(team.id), tokenKey(team.id));
  const spent = Number(cost ?? 0) / 1e6;
  return {
    team: team.name, month: month(), spent_inr: spent, budget_inr: team.budget_inr, remaining_inr: Math.max(0, team.budget_inr - spent),
    tokens_used: Number(tokens ?? 0), token_budget: team.token_budget, rpm: team.rpm,
  };
}
