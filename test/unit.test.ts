import { test } from "node:test";
import assert from "node:assert/strict";
import { redactText, redactMessages } from "../src/shared/pii.ts";
import { mismatch, sameKeyWords, uncacheableReason } from "../src/gateway/cache-safety.ts";
import { Breaker, BREAKER } from "../src/gateway/breaker.ts";
import { outputChecker } from "../src/gateway/schema.ts";
import { buildBody } from "../src/gateway/provider.ts";
import { wordMatch } from "../src/gateway/topics.ts";
import { pickVariant } from "../src/gateway/chat.ts";
import { render } from "../src/shared/template.ts";
import { grade } from "../src/eval-runner/graders.ts";
import { policy } from "../src/agent/tools.ts";
import { costMicro } from "../src/shared/catalog.ts";

const red = (s: string) => redactText(s).text;

test("PII: English formats", () => {
  for (const p of ["9876543210", "+91 98765 43210", "+91-9876543210", "09876543210", "98765-43210", "919876543210", "(987) 654-3210", "987 654 3210"]) assert.match(red(`call ${p} now`), /^call \[REDACTED_PHONE\] now$/, p);
  for (const a of ["1234 5678 9012", "2345-6789-0123", "234567890123"]) assert.equal(red(`id ${a} ok`), "id [REDACTED_AADHAAR] ok", a);
  assert.equal(red("Aadhaar 1234 5678 9012 2 people"), "Aadhaar [REDACTED_AADHAAR] 2 people");
  assert.equal(red("PAN ABCDE1234F."), "PAN [REDACTED_PAN].");
  assert.equal(red("pan abcde1234f"), "pan [REDACTED_PAN]");
  assert.equal(red("mail a.b+c@mail.example.co.in!"), "mail [REDACTED_EMAIL]!");
  assert.equal(red("priya at gmail dot com"), "[REDACTED_EMAIL]");
  assert.equal(red("card 4111 1111 1111 1111"), "card [REDACTED_CARD]");
});
test("PII: ordinary numbers are left alone", () => {
  for (const s of ["order TOM-1001 for ₹4500", "on 2026-12-27 at 14:30", "pin 411001", "id 1234567", "1766844000123", "meet at six"]) assert.equal(red(s), s);
});
test("PII: Hindi digits, spoken numbers and names", () => {
  assert.equal(red("मेरा नंबर ९८७६५४३२१० है"), "मेरा नंबर [REDACTED_PHONE] है");
  assert.equal(red("आधार १२३४ ५६७८ ९०१२"), "आधार [REDACTED_AADHAAR]");
  assert.equal(red("नंबर नौ आठ सात छह पांच चार तीन दो एक शून्य है"), "नंबर [REDACTED_PHONE] है");
  assert.equal(red("मेरा नाम प्रिया शर्मा है और ऑर्डर नहीं आया"), "मेरा नाम [REDACTED_NAME] है और ऑर्डर नहीं आया");
  assert.equal(red("मेरा ऑर्डर एक घंटा लेट है"), "मेरा ऑर्डर एक घंटा लेट है");
});
test("PII: tool-call arguments stay valid JSON", () => {
  const counts = {};
  const [m] = redactMessages([{ role: "assistant", content: null, tool_calls: [{ id: "1", function: { name: "f", arguments: '{"phone":9876543210,"n":3}' } }] }], counts);
  assert.deepEqual(JSON.parse(m.tool_calls[0].function.arguments), { phone: "[REDACTED_PHONE]", n: 3 });
  assert.deepEqual(counts, { PHONE: 1 });
});

test("cache safety: same meaning passes, different detail is refused", () => {
  for (const [a, b] of [["What is the capital of France?", "Tell me France's capital city"], ["what is the capital of france", "What is the capital of France?"], ["How do I reset a password?", "how can i reset the password"]]) assert.equal(mismatch(a!, b!), null, `${a} / ${b}`);
  for (const [a, b] of [["What is the capital of France?", "What is the capital of Germany?"], ["capital of france", "What is the capital of Germany?"], ["What is 12 + 5?", "What is 12 + 6?"],
    ["Is it safe to reheat rice?", "Is it not safe to reheat rice?"], ["How do I enable alerts?", "How do I disable alerts?"], ["refund for 2 items", "refund for three items"]]) assert.ok(mismatch(a!, b!), `${a} / ${b}`);
});
test("cache safety: reordered wording passes, a swapped or added word needs a model check", () => {
  assert.ok(sameKeyWords("What is the capital of France?", "Tell me the capital city of France"));
  assert.ok(!sameKeyWords("how do I boil an egg", "how do I fry an egg"));
  assert.ok(!sameKeyWords("What is the capital of France?", "What was the oldest capital of France?"));
});
test("cache safety: risky requests are never cached", () => {
  const r = (over: object = {}) => ({ messages: [{ role: "user", content: "x" }], ...over });
  assert.equal(uncacheableReason(r(), "What is a biryani?", false), null);
  assert.ok(uncacheableReason(r(), "What is the weather today?", false));
  assert.ok(uncacheableReason(r(), "Where is my order?", false));
  assert.equal(uncacheableReason(r(), "How do I reset my password?", false), null);
  assert.ok(uncacheableReason(r(), "What is a biryani?", true));
  assert.ok(uncacheableReason(r({ tools: [{}] }), "What is a biryani?", false));
});

test("circuit breaker: opens, probes once, closes, and backs off", () => {
  let now = 0;
  const b = new Breaker(() => now);
  for (let i = 0; i < BREAKER.minFailures; i++) { assert.ok(b.tryAcquire()); b.failure(); }
  assert.equal(b.state, "open"); assert.equal(b.tryAcquire(), false);
  now += BREAKER.cooldownMs;
  assert.ok(b.tryAcquire(), "one probe is allowed"); assert.equal(b.tryAcquire(), false, "a second is not");
  b.failure(); assert.equal(b.state, "open");
  now += BREAKER.cooldownMs; assert.equal(b.tryAcquire(), false, "the cooldown doubled");
  now += BREAKER.cooldownMs; assert.ok(b.tryAcquire());
  b.success(); assert.equal(b.state, "closed");
});
test("circuit breaker: a few failures among many successes do not open it", () => {
  const b = new Breaker(() => 0);
  for (let i = 0; i < 20; i++) b.success();
  for (let i = 0; i < 6; i++) b.failure();
  assert.equal(b.state, "closed");
});

test("schema: fences are stripped and errors are specific", () => {
  const check = outputChecker({ type: "json_schema", json_schema: { schema: { type: "object", properties: { n: { type: "integer" } }, required: ["n"] } } })!;
  assert.deepEqual(check('```json\n{"n":1}\n```'), { ok: true, json: '{"n":1}' });
  assert.match((check('{"n":"a"}') as any).errors, /\/n must be integer/);
  assert.throws(() => outputChecker({ type: "json_schema", json_schema: { schema: { type: "nonsense" } } }), /does not compile/);
  assert.equal(outputChecker(undefined), null);
});
test("provider bodies: quirks are handled and the user field is not forwarded", () => {
  const history = [{ role: "assistant", content: null, tool_calls: [{ id: "call_abcdefghijk", type: "function", function: { name: "f", arguments: "{}" } }] }, { role: "tool", tool_call_id: "call_abcdefghijk", content: "1" }];
  const m = buildBody({ id: "m", provider: "mistral" } as any, { messages: history, user: "9876543210", tool_choice: "required" }, false);
  assert.match(m.messages[0].tool_calls[0].id, /^[a-z0-9]{9}$/); assert.equal(m.messages[1].tool_call_id, m.messages[0].tool_calls[0].id);
  assert.equal(m.user, undefined); assert.equal(m.tool_choice, "any");
  assert.ok(buildBody({ id: "g", provider: "gemini" } as any, { messages: history }, true).messages[0].tool_calls[0].extra_content.google.thought_signature);
});
test("provider bodies: Cloudflare and gpt-oss need room to think and no JSON mode", () => {
  const b = buildBody({ id: "@cf/openai/gpt-oss-20b", provider: "cloudflare", jsonSchema: false } as any, { max_tokens: 10, response_format: { type: "json_schema", json_schema: { schema: { type: "object" } } }, messages: [{ role: "assistant", content: null }] }, false);
  assert.equal(b.max_tokens, 256); assert.equal(b.response_format, undefined); assert.match(b.messages[0].content, /JSON Schema/); assert.equal(b.messages[1].content, "");
});
test("blocked topics: word layer", () => {
  assert.equal(wordMatch("Who won the cricket match?", ["cricket"]), "cricket");
  assert.equal(wordMatch("Is this antibiotic dosage fine?", ["medical advice"]), "medical advice");
  assert.equal(wordMatch("I need advice on dinner", ["medical advice"]), null);
  assert.equal(wordMatch("the assignment is due", ["ass"]), null);
});
test("A/B split is sticky and roughly weighted", () => {
  const team = { experiment: { name: "e", variants: [{ name: "a", weight: 80 }, { name: "b", weight: 20 }] } };
  assert.equal(pickVariant(team, "u1")!.name, pickVariant(team, "u1")!.name);
  const a = Array.from({ length: 2000 }, (_, i) => pickVariant(team, `u${i}`)!.name).filter((n) => n === "a").length;
  assert.ok(a > 1500 && a < 1700, String(a));
});
test("prompt rendering, graders and money", () => {
  assert.equal(render("Hi {{ name }}", { name: "$& Asha" }), "Hi $& Asha");
  assert.throws(() => render("{{a}} {{b}}", { a: 1 }), /Missing prompt variables: b/);
  assert.ok(grade("json_field:decision", 'Sure: {"decision":"Reject"}', "reject")); assert.ok(!grade("json_field:decision", "reject", "reject"));
  assert.equal(costMicro({ inUsd: 1, outUsd: 2 }, 1_000, 500), 2_000 * 92);
});
test("refund policy is enforced in code", () => {
  const h = (n: number) => new Date(Date.now() - n * 3_600_000);
  const o = { total_inr: 400, status: "not_delivered", placed_at: h(3), items: [] };
  assert.deepEqual([policy(o, "never_arrived").decision, policy(o, "never_arrived").amount_inr], ["refund", 400]);
  assert.equal(policy({ ...o, total_inr: 5000 }, "never_arrived").decision, "escalate");
  assert.equal(policy({ ...o, placed_at: h(100) }, "never_arrived").decision, "reject");
  assert.equal(policy({ ...o, refund_id: "x" }, "never_arrived").decision, "reject");
  assert.equal(policy({ ...o, status: "delivered", promised_at: h(2), delivered_at: h(1) }, "late_delivery").amount_inr, 100);
});
