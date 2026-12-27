// "How do you stop the cache from serving a wrong answer?"
// Embeddings are good at topic but weak at detail: "refund for order 12" and "refund for order 13", or
// "is it safe" and "is it not safe", score almost the same. So similarity alone never decides.
// These checks compare the details that change an answer. When in doubt, we miss and ask the model.

const NEGATIONS = new Set(["not", "no", "never", "without", "cannot", "cant", "dont", "doesnt", "isnt", "arent", "wont", "shouldnt", "except", "नहीं", "मत", "बिना", "nahi"]);
// If one question has one side of a pair and the other question has the other side, they are opposites.
const OPPOSITES = [
  ["increase", "decrease"], ["before", "after"], ["min", "max"], ["minimum", "maximum"], ["highest", "lowest"], ["buy", "sell"],
  ["open", "close"], ["enable", "disable"], ["best", "worst"], ["most", "least"], ["largest", "smallest"], ["first", "last"],
  ["start", "stop"], ["add", "remove"], ["cheap", "expensive"], ["cheapest", "costliest"], ["pros", "cons"], ["hot", "cold"],
  ["accept", "reject"], ["allow", "deny"], ["win", "lose"], ["veg", "nonveg"], ["advantages", "disadvantages"], ["oldest", "newest"],
  ["longest", "shortest"], ["biggest", "smallest"], ["import", "export"], ["left", "right"], ["encode", "decode"], ["encrypt", "decrypt"],
];
const NUMBER_WORDS = "zero one two three four five six seven eight nine ten eleven twelve".split(" ");
// Capitalised only because they start a sentence, so they are not names.
const STARTERS = new Set(("what who whom whose which when where why how is are was were do does did can could should would will may might " +
  "tell explain describe give list name write please summarize summarise define compare find show the a an in on at of for to and or but if " +
  "i im hey hi hello say translate suggest create make generate calculate solve answer you your it its this that these those there").split(" "));

const words = (s: string) => s.toLowerCase().replace(/non[- ]veg/g, "nonveg").replace(/['’]s\b/g, "").replace(/['’]/g, "").match(/[\p{L}\p{M}\p{N}]+(?:\.\d+)?/gu) ?? [];

function numbers(ws: string[]) {
  return ws.map((w) => (NUMBER_WORDS.includes(w) ? String(NUMBER_WORDS.indexOf(w)) : w)).filter((w) => /\p{N}/u.test(w)).sort().join(",");
}
function names(s: string) {
  return (s.replace(/['’]s\b/g, "").match(/\p{Lu}[\p{L}\p{M}\p{N}]*/gu) ?? []).map((w) => w.toLowerCase()).filter((w) => !STARTERS.has(w));
}

/** Null if the cached answer is safe to reuse, otherwise the reason it is not. */
export function mismatch(a: string, b: string): string | null {
  const wa = words(a), wb = words(b);
  const sa = new Set(wa), sb = new Set(wb);
  if (numbers(wa) !== numbers(wb)) return "different numbers";
  const negations = (ws: string[]) => ws.filter((w) => NEGATIONS.has(w)).length % 2;
  if (negations(wa) !== negations(wb)) return "one is negated";
  // Every name in one question must appear somewhere in the other, in any letter case.
  if (names(a).some((n) => !sb.has(n)) || names(b).some((n) => !sa.has(n))) return "different names";
  for (const [x, y] of OPPOSITES as [string, string][]) {
    if ((sa.has(x) && !sa.has(y) && sb.has(y) && !sb.has(x)) || (sa.has(y) && !sa.has(x) && sb.has(x) && !sb.has(y))) return `opposites: ${x} and ${y}`;
  }
  return null;
}

// Words that can be added or dropped without changing the answer.
const HARMLESS = new Set("city exactly actually basically kindly quickly briefly short simple simply words sentence sentences way ways steps get know help want need like just also really there here have has had be been being any some so then than from by about into me us we they he she".split(" "));
const stem = (w: string) => (w.length > 4 ? w.replace(/(ing|ed|es|s|e)$/, "") : w);
const keyWords = (s: string) => new Set(words(s).filter((w) => !STARTERS.has(w) && !HARMLESS.has(w)).map(stem));

/** True when both questions use the same key words, only arranged differently. Then no second opinion is needed. */
export function sameKeyWords(a: string, b: string) {
  const ka = keyWords(a), kb = keyWords(b);
  return ka.size > 0 && ka.size === kb.size && [...ka].every((w) => kb.has(w));
}

/** Questions whose right answer depends on when, or by whom, they are asked. */
const TIME_SENSITIVE = /\b(today|tonight|now|current(ly)?|latest|recent(ly)?|yesterday|tomorrow|this (week|month|year)|right now|live|aaj|abhi)\b|आज|अभी|कल/iu;
const PERSONAL = /\b(my|mine|our) (\w+ )?(order|orders|account|refund|refunds|balance|payment|payments|address|name|delivery|subscription|invoice|bill|ticket|booking|profile|password)\b|मेरा|मेरी|मेरे/iu;

export function uncacheableReason(request: any, question: string, hasPii: boolean): string | null {
  if (!question) return "no user question";
  if (hasPii) return "contains personal data";
  if (request.tools?.length || request.messages.some((m: any) => m.role === "tool" || m.tool_calls)) return "uses tools";
  if ((request.n ?? 1) > 1) return "asks for several answers";
  if ((request.temperature ?? 0) > 1) return "asks for variety";
  if (request.messages.some((m: any) => Array.isArray(m.content) && m.content.some((p: any) => p.type !== "text"))) return "contains non-text input";
  if (TIME_SENSITIVE.test(question)) return "time-sensitive question";
  // "How do I reset my password?" has one answer for everyone. "Where is my order?" does not.
  if (PERSONAL.test(question) && !/^\W*(how (do|can|to|should|would) |what('s| is| are) the (way|steps|process|best way)|steps to )/i.test(question)) return "personal question";
  return null;
}
