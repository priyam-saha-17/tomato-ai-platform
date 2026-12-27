import { readFileSync } from "node:fs";
import { env } from "./env.ts";

export type Policy = "cheapest" | "fastest" | "best";
export const POLICIES: Policy[] = ["cheapest", "fastest", "best"];

export interface Model {
  id: string; provider: string; inUsd: number; outUsd: number;
  quality: number; priorMs: number; jsonSchema: boolean;
}
export interface Provider { name: string; baseUrl: string; apiKey: string }

const file = JSON.parse(readFileSync(new URL("../../config/models.json", import.meta.url), "utf8"));

/** Providers that have a key. In mock mode every provider points at the local mock server. */
export const providers = new Map<string, Provider>();
for (const [name, p] of Object.entries<any>(file.providers)) {
  const apiKey = env.mockProviders ? "mock" : (process.env[p.keyEnv] ?? "").trim();
  // A URL may contain ${ENV_NAME}, for providers whose address includes an account id.
  let complete = true;
  const baseUrl = p.baseUrl.replace(/\$\{(\w+)\}/g, (_: string, key: string) => { const v = (process.env[key] ?? "").trim(); if (!v) complete = false; return v; });
  if (apiKey && (complete || env.mockProviders)) providers.set(name, { name, baseUrl: env.mockProviders ? `${env.mockUrl}/${name}` : baseUrl, apiKey });
}

export const allModels: Model[] = file.models;
export const models: Model[] = allModels.filter((m) => providers.has(m.provider));
export const embeddingModels: { id: string; provider: string }[] = file.embeddings.filter((m: any) => providers.has(m.provider));
export const findModel = (id: string) => models.find((m) => m.id === id);

/**
 * Cost in micro-rupees (1,000,000 = 1 rupee). Integers avoid float drift in counters.
 * USD per 1M tokens x tokens = micro-dollars; x USD_INR = micro-rupees.
 */
export function costMicro(m: Pick<Model, "inUsd" | "outUsd">, promptTokens: number, completionTokens: number) {
  return Math.ceil((promptTokens * m.inUsd + completionTokens * m.outUsd) * env.usdInr);
}
