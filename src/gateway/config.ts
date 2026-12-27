// The gateway's view of the control plane: teams, routes and prompts, cached in memory.
// The database is only read on a cache miss. When an admin changes anything, the control plane
// publishes on a Redis channel and we drop the cache, so changes apply in milliseconds.
import { q } from "../shared/db.ts";
import { blockingRedis, CONFIG_CHANNEL } from "../shared/redis.ts";
import { sha256 } from "../shared/ids.ts";
import type { Policy } from "../shared/catalog.ts";
import { ApiError } from "./errors.ts";

export interface Variant { name: string; weight: number; model?: string; promptVersion?: number }
export interface Team {
  id: string; name: string; policy: Policy; budget_inr: number; token_budget: number; blocked_topics: string[];
  cache_enabled: boolean; cache_threshold: number; cache_ttl_s: number;
  shadow_model: string | null; shadow_pct: number; experiment: { name: string; variants: Variant[] } | null;
  key_id: string; rpm: number;
}
export interface Route { name: string; policy: Policy; models: string[] }

const TTL_MS = 60_000; // safety net in case a pub/sub message is missed
let cache = new Map<string, { value: any; until: number }>();

async function cached<T>(key: string, load: () => Promise<T>): Promise<T> {
  const hit = cache.get(key);
  if (hit && hit.until > Date.now()) return hit.value;
  const owner = cache; // if the cache is reset while we load, do not store a stale value in the new one
  const value = await load();
  if (owner.size > 5_000) owner.clear();
  owner.set(key, { value, until: Date.now() + TTL_MS });
  return value;
}

export async function watchConfig() {
  const sub = blockingRedis();
  sub.on("message", () => { cache = new Map(); });
  await sub.subscribe(CONFIG_CHANNEL);
  return sub;
}

export async function authenticate(header: string | undefined): Promise<Team> {
  const key = /^Bearer\s+(\S+)$/i.exec(header ?? "")?.[1];
  if (!key) throw new ApiError(401, "missing_api_key", "Send your team key as 'Authorization: Bearer <key>'.", "authentication_error");
  const team = await cached(`key:${sha256(key)}`, async () => (await q<Team>(
    `SELECT t.*, k.id AS key_id, k.rpm FROM api_keys k JOIN teams t ON t.id = k.team_id
     WHERE k.key_hash = $1 AND k.revoked_at IS NULL`, [sha256(key)]))[0] ?? null);
  if (!team) throw new ApiError(401, "invalid_api_key", "This API key is not valid or was revoked.", "authentication_error");
  return team;
}

export const getRoute = (name: string) =>
  cached<Route | null>(`route:${name}`, async () => (await q<Route>("SELECT name, policy, models FROM routes WHERE name = $1", [name]))[0] ?? null);

/** The requested version, or whichever version is in production right now. */
export const getPrompt = (name: string, version?: number) =>
  cached<{ version: number; template: string } | null>(`prompt:${name}:${version ?? "prod"}`, async () => (await q(
    `SELECT v.version, v.template FROM prompts p JOIN prompt_versions v ON v.prompt_name = p.name
     WHERE p.name = $1 AND v.version = COALESCE($2::int, p.production_version)`, [name, version ?? null]))[0] ?? null);
