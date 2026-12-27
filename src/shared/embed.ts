import { embeddingModels, providers } from "./catalog.ts";

export interface Embedding { model: string; vector: number[] }
const restingUntil = new Map<string, number>();

/**
 * Embed one text with the first available embedding model, or return null.
 * A null only means "no semantic cache for this request". It must never fail the request.
 */
export async function embed(text: string, timeoutMs = 2_000): Promise<Embedding | null> {
  const deadline = Date.now() + timeoutMs;
  for (const m of embeddingModels) {
    if ((restingUntil.get(m.id) ?? 0) > Date.now()) continue;
    const left = deadline - Date.now();
    if (left < 100) return null;
    try {
      const p = providers.get(m.provider)!;
      const res = await fetch(`${p.baseUrl}/embeddings`, {
        method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${p.apiKey}` },
        body: JSON.stringify({ model: m.id, input: text.slice(0, 6_000) }), signal: AbortSignal.timeout(left),
      });
      if (!res.ok) throw new Error(`embedding status ${res.status}`);
      const vector = ((await res.json()) as any).data?.[0]?.embedding;
      if (Array.isArray(vector) && vector.length) return { model: m.id, vector };
      throw new Error("no vector returned");
    } catch {
      restingUntil.set(m.id, Date.now() + 30_000);
    }
  }
  return null;
}

export function cosine(a: number[], b: number[]) {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i]! * b[i]!; na += a[i]! ** 2; nb += b[i]! ** 2; }
  return dot / (Math.sqrt(na * nb) || 1);
}
