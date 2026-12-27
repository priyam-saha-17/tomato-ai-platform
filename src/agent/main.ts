import Fastify from "fastify";
import { env } from "../shared/env.ts";
import { q } from "../shared/db.ts";
import { newId } from "../shared/ids.ts";
import { internalKey } from "../shared/internal-keys.ts";
import { log } from "../shared/log.ts";
import { resetShop } from "../control/seed-data.ts";
import { runAgent, type Step } from "./agent.ts";

const app = Fastify({ logger: false, forceCloseConnections: true });
const key = internalKey("refund-agent");

/** Body: {message, session?}. With "Accept: text/event-stream" each step is sent as it happens. */
app.post("/agent/chat", async (req, reply) => {
  const b = req.body as any;
  if (typeof b?.message !== "string" || !b.message.trim()) return reply.code(400).send({ error: { message: "message is required." } });
  const session = /^[\w-]{4,64}$/.test(b.session ?? "") ? b.session : newId("ses");
  // Lets a demo show the agent surviving a provider outage.
  const chaos = req.headers["x-tomato-chaos"];
  const extra: Record<string, string> = typeof chaos === "string" ? { "x-tomato-chaos": chaos } : {};
  const live = req.headers.accept?.includes("text/event-stream");
  const steps: Step[] = [];
  if (live) {
    reply.hijack();
    reply.raw.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", "x-accel-buffering": "no" });
    reply.raw.write(`data: ${JSON.stringify({ type: "session", session })}\n\n`);
  }
  let answer: string;
  try {
    answer = await runAgent(key, session, b.message.slice(0, 4_000), (s) => { steps.push(s); if (live) reply.raw.write(`data: ${JSON.stringify(s)}\n\n`); }, extra);
  } catch (e: any) {
    log("agent", "run failed", { error: e.message });
    answer = "Sorry, something went wrong. Please try again.";
    if (live) reply.raw.write(`data: ${JSON.stringify({ type: "error", message: answer })}\n\n`);
  }
  if (live) { reply.raw.end(); return reply; }
  return { session, answer, steps };
});

app.get("/agent/orders", async () => q(`SELECT o.id, o.customer_name, o.restaurant, o.items, o.total_inr, o.status, o.issue, o.placed_at, r.amount_inr AS refunded_inr
  FROM shop_orders o LEFT JOIN shop_refunds r ON r.order_id = o.id ORDER BY o.id`));
app.post("/agent/reset", async () => { await resetShop(); return { ok: true }; }); // mock data only
app.get("/agent/healthz", async () => ({ ok: true, service: "agent" }));

await app.listen({ port: env.agentPort, host: "0.0.0.0" });
log("agent", "listening", { port: env.agentPort });
process.on("SIGTERM", async () => { await app.close(); process.exit(0); });
