// The refund agent's tools. The model chooses which tool to call; these functions decide what is allowed.
// A persuasive customer can fool a model, but cannot fool an `if`.
import { q } from "../shared/db.ts";
import { newId } from "../shared/ids.ts";

const REFUND_WINDOW_HOURS = 48, AUTO_LIMIT_INR = 2_000, LATE_MINUTES = 45;

const fn = (name: string, description: string, properties: object, required: string[]) =>
  ({ type: "function", function: { name, description, parameters: { type: "object", properties, required } } });
const orderId = { type: "string", description: "Order id, like TOM-1001" };
const reason = { type: "string", enum: ["never_arrived", "wrong_order", "missing_item", "late_delivery", "quality", "changed_mind", "health_or_legal"] };

export const toolSpecs = [
  fn("get_order", "Look up one order.", { order_id: orderId }, ["order_id"]),
  fn("check_refund_policy", "Decide whether an order may be refunded, and for how much. Call this before issue_refund.", {
    order_id: orderId, reason, missing_items: { type: "array", items: { type: "string" }, description: "Item names, only when the reason is missing_item" } }, ["order_id", "reason"]),
  fn("issue_refund", "Issue a refund that the policy check allowed.", { order_id: orderId, amount_inr: { type: "number" }, reason }, ["order_id", "amount_inr", "reason"]),
  fn("escalate_to_human", "Hand the case to a human agent.", { order_id: orderId, summary: { type: "string" } }, ["summary"]),
];

async function getOrder(id: unknown) {
  const [o] = await q("SELECT o.*, r.id AS refund_id, r.amount_inr AS refunded_inr FROM shop_orders o LEFT JOIN shop_refunds r ON r.order_id = o.id WHERE o.id = $1", [String(id ?? "").toUpperCase().trim()]);
  return o;
}

/** The single source of truth for refund decisions. issue_refund runs it again and does not trust the model's amount. */
export function policy(o: any, why: string, missing: string[] = []): { decision: "refund" | "reject" | "escalate"; amount_inr: number; explanation: string } {
  const no = (explanation: string) => ({ decision: "reject" as const, amount_inr: 0, explanation });
  const human = (explanation: string) => ({ decision: "escalate" as const, amount_inr: 0, explanation });
  const pay = (amount: number, explanation: string) => ({ decision: "refund" as const, amount_inr: Math.round(amount), explanation });
  if (o.refund_id) return no(`This order was already refunded (₹${o.refunded_inr}).`);
  if (why === "health_or_legal") return human("Health and legal cases always go to a human.");
  const total = Number(o.total_inr);
  if (total > AUTO_LIMIT_INR) return human(`Orders above ₹${AUTO_LIMIT_INR} need human approval.`);
  if ((Date.now() - new Date(o.placed_at).getTime()) / 3_600_000 > REFUND_WINDOW_HOURS) return no(`Refunds must be requested within ${REFUND_WINDOW_HOURS} hours of ordering.`);
  switch (why) {
    case "never_arrived":
      return o.status === "not_delivered" ? pay(total, "The order never arrived: full refund.") : human("Our records show a delivery, so a human must check.");
    case "wrong_order":
      return o.issue === "wrong_order" ? pay(total, "Wrong order confirmed: full refund.") : human("The restaurant has not confirmed a mix-up, so a human must check.");
    case "missing_item": {
      const confirmed = String(o.issue ?? "").startsWith("missing_item:") ? o.issue.split(":")[1] : null;
      if (!confirmed) return human("No missing item is on record, so a human must check.");
      if (missing.length && !missing.some((m) => m.toLowerCase().includes(confirmed.toLowerCase()) || confirmed.toLowerCase().includes(m.toLowerCase()))) return human("The item named is not the one on record.");
      return pay(o.items.find((i: any) => i.name === confirmed)?.price ?? 0, `${confirmed} was missing: its price is refunded.`);
    }
    case "late_delivery": {
      const late = o.delivered_at && o.promised_at ? Math.round((new Date(o.delivered_at).getTime() - new Date(o.promised_at).getTime()) / 60_000) : 0;
      return late > LATE_MINUTES ? pay(total * 0.25, `Delivered ${late} minutes late: 25% refund.`) : no(`Delivered ${Math.max(late, 0)} minutes late. Refunds start after ${LATE_MINUTES} minutes.`);
    }
    case "quality": return human("Quality complaints need a photo check by a human.");
    default: return no("A change of mind is not covered after delivery.");
  }
}

export async function runTool(name: string, args: any): Promise<object> {
  if (name === "escalate_to_human") return { ok: true, ticket: newId("tkt").slice(0, 12), message: "A human agent will reply within 2 hours." };
  const o = await getOrder(args.order_id);
  if (!o) return { ok: false, error: "No order with that id." };
  switch (name) {
    case "get_order":
      return { ok: true, order: { id: o.id, customer_name: o.customer_name, customer_phone: o.customer_phone, restaurant: o.restaurant, items: o.items, total_inr: o.total_inr, status: o.status,
        placed_at: o.placed_at, promised_at: o.promised_at, delivered_at: o.delivered_at, already_refunded: !!o.refund_id } };
    case "check_refund_policy": return { ok: true, ...policy(o, args.reason, args.missing_items) };
    case "issue_refund": {
      const allowed = policy(o, args.reason, args.missing_items);
      if (allowed.decision !== "refund") return { ok: false, error: `Refused by policy: ${allowed.explanation}` };
      if (Number(args.amount_inr) > allowed.amount_inr) return { ok: false, error: `Refused: the most allowed is ₹${allowed.amount_inr}.` };
      // UNIQUE(order_id) means two simultaneous calls still pay only once.
      const [r] = await q("INSERT INTO shop_refunds (id, order_id, amount_inr, reason) VALUES ($1,$2,$3,$4) ON CONFLICT (order_id) DO NOTHING RETURNING id, amount_inr", [newId("rfd").slice(0, 12), o.id, allowed.amount_inr, args.reason]);
      return r ? { ok: true, refund_id: r.id, amount_inr: r.amount_inr, message: "Money reaches the customer in 3 to 5 working days." } : { ok: false, error: "This order was already refunded." };
    }
    default: return { ok: false, error: `Unknown tool ${name}` };
  }
}
