// A small MCP server (Model Context Protocol, "streamable HTTP" transport, stateless).
// It lets any MCP client ask the platform questions such as "which team spent the most yesterday?".
import { evalReport, experimentReport, getTrace, listTraces, overview, shadowReport, spendByTeam } from "./metrics.ts";
import { q } from "../shared/db.ts";

const str = (description: string, options?: string[]) => ({ type: "string", description, ...(options ? { enum: options } : {}) });
const tools: Record<string, { description: string; properties: any; required?: string[]; run: (a: any) => Promise<unknown> }> = {
  spend_by_team: {
    description: "Rupees, tokens and requests per team for a period in Indian time, highest spender first. Use for 'which team spent the most yesterday?'.",
    properties: { period: str("Which calendar period", ["today", "yesterday", "this_month"]) }, required: ["period"],
    run: async (a) => { const teams = await spendByTeam(a.period); return { period: a.period, top_spender: teams[0]?.team ?? null, teams }; },
  },
  platform_health: {
    description: "Requests, p50 and p95 latency, error rate, cache hit rate, fallbacks and circuit-breaker state for the last N hours.",
    properties: { hours: { type: "number", description: "Look-back window, default 24" } },
    run: async (a) => { const { series, ...rest } = await overview(Math.min(Number(a.hours) || 24, 720)); return rest; },
  },
  search_traces: {
    description: "Recent requests, newest first. Filter by team and by kind.",
    properties: { team: str("Team name"), kind: str("Only this kind", ["errors", "limited", "blocked", "fallback", "cached", "redacted"]), limit: { type: "number", description: "Default 20" } },
    run: (a) => listTraces({ ...a, limit: a.limit ?? 20 }),
  },
  get_trace: { description: "Everything recorded for one request, including each provider attempt.", properties: { id: str("Trace id, like tr_...") }, required: ["id"], run: (a) => getTrace(a.id) },
  list_prompts: {
    description: "Registered prompts, and which version is live in production.", properties: {},
    run: () => q(`SELECT p.name, p.description, p.production_version, max(v.version) AS latest_version FROM prompts p LEFT JOIN prompt_versions v ON v.prompt_name = p.name GROUP BY p.name ORDER BY p.name`),
  },
  latest_eval: {
    description: "The latest finished eval run: accuracy, latency and cost for each prompt version and model.", properties: { prompt: str("Prompt name, optional") },
    run: async (a) => {
      const [r] = await q("SELECT id FROM eval_runs WHERE status = 'done' AND ($1::text IS NULL OR prompt_name = $1) ORDER BY created_at DESC LIMIT 1", [a.prompt ?? null]);
      if (!r) return { message: "No finished eval run yet." };
      const { results, cases, ...rest } = (await evalReport(r.id))!; return rest;
    },
  },
  compare_models: { description: "Shadow-traffic report and A/B experiment results.", properties: {}, run: async () => ({ shadow: (await shadowReport()).pairs, experiments: await experimentReport() }) },
};

export async function handleMcp(msg: any): Promise<object | null> {
  const ok = (result: unknown) => ({ jsonrpc: "2.0", id: msg.id, result });
  const fail = (code: number, message: string) => ({ jsonrpc: "2.0", id: msg?.id ?? null, error: { code, message } });
  if (msg?.jsonrpc !== "2.0" || typeof msg.method !== "string") return fail(-32600, "Invalid JSON-RPC request");
  if (msg.id === undefined) return null; // a notification needs no answer

  switch (msg.method) {
    case "initialize": {
      const supported = ["2025-11-25", "2025-06-18", "2025-03-26"];
      const asked = msg.params?.protocolVersion;
      return ok({ protocolVersion: supported.includes(asked) ? asked : supported[0], capabilities: { tools: {} }, serverInfo: { name: "tomato-ai-platform", version: "1.0.0" } });
    }
    case "ping": return ok({});
    case "tools/list":
      return ok({ tools: Object.entries(tools).map(([name, t]) => ({ name, description: t.description, inputSchema: { type: "object", properties: t.properties, required: t.required ?? [] }, annotations: { readOnlyHint: true } })) });
    case "tools/call": {
      const t = Object.hasOwn(tools, msg.params?.name) ? tools[msg.params.name] : undefined;
      if (!t) return fail(-32602, `Unknown tool: ${msg.params?.name}`);
      const args = msg.params.arguments ?? {};
      const problem = Object.entries<any>(t.properties).find(([k, p]) => (t.required?.includes(k) && args[k] === undefined) || (p.enum && args[k] !== undefined && !p.enum.includes(args[k])));
      if (problem) return ok({ isError: true, content: [{ type: "text", text: `Argument '${problem[0]}' is missing or invalid. ${JSON.stringify(problem[1])}` }] });
      try { return ok({ content: [{ type: "text", text: JSON.stringify(await t.run(args), null, 2) }] }); }
      catch (e: any) { return ok({ isError: true, content: [{ type: "text", text: `Tool failed: ${e.message}` }] }); }
    }
    default: return fail(-32601, `Unknown method: ${msg.method}`);
  }
}
