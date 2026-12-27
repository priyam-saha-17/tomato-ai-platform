import { env } from "./env.ts";

export interface GatewayReply { status: number; body: any; headers: Headers; ms: number }

/** Plain HTTP call to our own gateway. The agent and eval runner have no other way to reach a model. */
export async function callGateway(apiKey: string, body: object, headers: Record<string, string> = {}): Promise<GatewayReply> {
  const start = performance.now();
  const res = await fetch(`${env.gatewayUrl}/v1/chat/completions`, {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}`, ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(90_000),
  });
  return { status: res.status, body: await res.json(), headers: res.headers, ms: Math.round(performance.now() - start) };
}

/** Free provider tiers allow few calls per minute, so background work waits out 429s. */
export async function callPatiently(apiKey: string, body: object, headers: Record<string, string>, tries = 6): Promise<GatewayReply> {
  for (let i = 1; ; i++) {
    let r: GatewayReply;
    try { r = await callGateway(apiKey, body, headers); } catch (e) {
      if (i >= tries) throw e;                       // the gateway may still be starting
      await new Promise((ok) => setTimeout(ok, 5_000));
      continue;
    }
    const temporary = r.status === 503 || (r.status === 429 && r.body?.error?.code !== "budget_exceeded" && r.body?.error?.code !== "token_budget_exceeded");
    if (!temporary || i >= tries) return r;
    await new Promise((ok) => setTimeout(ok, (Number(r.headers.get("retry-after")) || 10) * 1_000));
  }
}
