// Two-level response cache.
//   Level 1: exact match in Redis. Same scope and same text. No embedding call needed.
//   Level 2: semantic match in Postgres + pgvector, for the same question in different words.
// Every key starts with the team id, so one team can never receive another team's answer.
import { q } from "../shared/db.ts";
import { redis } from "../shared/redis.ts";
import { sha256 } from "../shared/ids.ts";
import { log } from "../shared/log.ts";
import { embed, type Embedding } from "../shared/embed.ts";
import { mismatch } from "./cache-safety.ts";
import type { Team } from "./config.ts";

export interface CachedAnswer { model: string; provider: string; message: any; usage: any }
export interface Lookup {
  status: "exact" | "semantic" | "miss"; answer?: CachedAnswer; similarity?: number;
  rejected?: string;            // why a similar entry was refused
  embedding: Embedding | null; externalMs: number;
}

export const textOf = (content: any): string =>
  typeof content === "string" ? content : Array.isArray(content) ? content.map((p) => p?.text ?? "").join("\n") : "";

/**
 * Everything except the last user message must match exactly: system prompt, earlier turns, output format,
 * sampling settings and route. Only the final question is allowed to be "similar".
 */
export function scopeOf(request: any, routeKey: string) {
  const last = request.messages.length - 1;
  const { temperature, top_p, max_tokens, max_completion_tokens, response_format, stop, seed } = request;
  return sha256(JSON.stringify([routeKey, request.messages.slice(0, last), { temperature, top_p, max_tokens, max_completion_tokens, response_format, stop, seed }]));
}

const exactKey = (teamId: string, scope: string, question: string) =>
  `cache:${teamId}:${sha256(scope + question.replace(/\s+/g, " ").trim())}`;

export async function lookup(team: Team, scope: string, question: string): Promise<Lookup> {
  const none: Lookup = { status: "miss", embedding: null, externalMs: 0 };
  try {
    const exact = await redis.get(exactKey(team.id, scope, question));
    if (exact) return { ...none, status: "exact", answer: JSON.parse(exact), similarity: 1 };
  } catch { /* cache trouble is only a miss */ }

  const start = performance.now();
  const embedding = await embed(question);
  const externalMs = performance.now() - start;
  if (!embedding) return { ...none, externalMs };
  try {
    const rows = await q(
      `SELECT question, response, 1 - (embedding <=> $4::vector) AS similarity FROM semantic_cache
       WHERE team_id = $1 AND scope = $2 AND embed_model = $3 AND expires_at > now()
       ORDER BY embedding <=> $4::vector LIMIT 3`, [team.id, scope, embedding.model, JSON.stringify(embedding.vector)]);
    let rejected: string | undefined;
    for (const row of rows) {
      if (row.similarity < team.cache_threshold) break;
      const reason = mismatch(question, row.question);
      if (!reason) return { status: "semantic", answer: row.response, similarity: row.similarity, embedding, externalMs };
      rejected ??= reason;
    }
    return { status: "miss", similarity: rows[0]?.similarity, rejected, embedding, externalMs };
  } catch (e: any) {
    log("gateway", "semantic lookup failed", { error: e.message });
    return { ...none, embedding, externalMs };
  }
}

/** Runs after the response is sent. Storing must never slow down or fail a request. */
export async function store(team: Team, scope: string, question: string, answer: CachedAnswer, embedding: Embedding | null) {
  try {
    await redis.set(exactKey(team.id, scope, question), JSON.stringify(answer), "EX", team.cache_ttl_s);
    if (embedding) {
      await q(`INSERT INTO semantic_cache (team_id, scope, embed_model, embedding, question, response, expires_at)
               VALUES ($1,$2,$3,$4::vector,$5,$6, now() + make_interval(secs => $7))`,
        [team.id, scope, embedding.model, JSON.stringify(embedding.vector), question, JSON.stringify(answer), team.cache_ttl_s]);
    }
  } catch (e: any) {
    log("gateway", "cache store failed", { error: e.message });
  }
}
