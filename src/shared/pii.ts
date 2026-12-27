// PII detection for Indian customer data: email, phone, Aadhaar and PAN, in English and Hindi.
// Pure string work with no network call, so it is cheap enough for the hot path.

export type PiiCounts = Record<string, number>;
interface Match { type: string; start: number; end: number }

// Hindi (Devanagari) digits map one-to-one to ASCII digits, so match positions stay the same.
const toAsciiDigits = (s: string) => s.replace(/[०-९]/g, (d) => String(d.charCodeAt(0) - 0x0966));

const SEP = "[\\s.\\-\\u200b\\u00a0]?";
const PATTERNS: [string, RegExp][] = [
  ["EMAIL", /[\p{L}\p{N}._%+\-]+@[\p{L}\p{N}\-]+(?:\.[\p{L}\p{M}\p{N}\-]+)+/gu],
  // Also catches "name at gmail dot com".
  ["EMAIL", /\b[a-z0-9._%+\-]+\s*(?:\(at\)|\[at\]|\sat\s)\s*[a-z0-9\-]+\s*(?:\(dot\)|\[dot\]|\sdot\s)\s*(?:com|in|org|net|co)\b/gi],
  ["PAN", /(?<![A-Za-z0-9])[A-Za-z]{5}[\s\-]?[0-9]{4}[\s\-]?[A-Za-z](?![A-Za-z0-9])/g],
  // Phone with +91 / 0091 / 91 / 0 prefix, or a bare 10-digit mobile starting 6-9.
  ["PHONE", new RegExp(`(?<![\\d])(?:(?:\\+|00)?91${SEP}|0)?\\(?[6-9]\\d(?:${SEP}\\)?${SEP}\\d){8}(?!\\d)`, "g")],
  ["CARD", new RegExp(`(?<!\\d)(?:\\d{4}${SEP}){3}\\d{4}(?!\\d)`, "g")],
  // Aadhaar: 12 digits in groups of 4. We skip the checksum on purpose: masking a typo is safer than leaking it.
  ["AADHAAR", new RegExp(`(?<!\\d)\\d{4}${SEP}\\d{4}${SEP}\\d{4}(?!\\d)`, "g")],
  // Other international numbers must start with +.
  ["PHONE", /\+\d{1,3}(?:[\s.\-]?\(?\d{2,5}\)?){2,4}(?!\d)/g],
  ["PHONE", /(?<!\d)\(?\d{3}\)?[\s.\-]\d{3}[\s.\-]\d{4}(?!\d)/g],
];

// Numbers read out as words, as in voice transcripts: "nau aath saat..." in Hindi script, or English.
const DIGIT_WORDS = "शून्य|ज़ीरो|जीरो|एक|दो|तीन|चार|पांच|पाँच|छह|छः|छे|सात|आठ|नौ|zero|one|two|three|four|five|six|seven|eight|nine";
const SPOKEN_NUMBER = new RegExp(`(?<![\\p{L}\\p{M}])(?:(?:${DIGIT_WORDS})(?![\\p{L}\\p{M}])[\\s,\\-]*){10,}`, "giu");
// "mera naam <name> hai" and "main <name> bol raha hoon" in Hindi script.
const HINDI_NAME = /(?<=(?:मेरा|उनका|उसका|ग्राहक का)\s+नाम\s+)(?!क्या)[\p{Script=Devanagari}]+(?:\s+(?!है|हैं|और|मेरा|मेरी)[\p{Script=Devanagari}]+)?(?=\s*(?:है|हैं|और|,|।|$))/gu;

function findMatches(text: string): Match[] {
  const normal = toAsciiDigits(text);
  const found: Match[] = [];
  const add = (type: string, re: RegExp) => {
    for (const m of normal.matchAll(re)) {
      const start = m.index, end = start + m[0].trimEnd().replace(/[,\-]+$/, "").length;
      // The first pattern to claim a span wins, so one number is never counted twice.
      if (!found.some((f) => start < f.end && end > f.start)) found.push({ type, start, end });
    }
  };
  for (const [type, re] of PATTERNS) add(type, re);
  add("PHONE", SPOKEN_NUMBER);
  add("NAME", HINDI_NAME);
  return found.sort((a, b) => a.start - b.start);
}

export function redactText(text: string, counts: PiiCounts = {}): { text: string; counts: PiiCounts } {
  // Quick exit: no digit, no @ and no Hindi or spoken cue means nothing can match.
  if (!/[\d०-९@]|\p{Script=Devanagari}|\bat\b|\(at\)|\[at\]|zero|one|two|three|four|five|six|seven|eight|nine/iu.test(text)) return { text, counts };
  let out = "", last = 0;
  for (const m of findMatches(text)) {
    counts[m.type] = (counts[m.type] ?? 0) + 1;
    out += text.slice(last, m.start) + `[REDACTED_${m.type}]`;
    last = m.end;
  }
  return { text: out + text.slice(last), counts };
}

/** Redact every string (and phone-like number) inside a JSON value. */
export function redactDeep(value: any, counts: PiiCounts): any {
  if (typeof value === "string") return redactText(value, counts).text;
  if (typeof value === "number") {
    const r = redactText(String(value), counts).text;
    return r === String(value) ? value : r;
  }
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, counts));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactDeep(v, counts)]));
  return value;
}

/** Redact chat messages: text, text parts, and tool-call arguments (kept as valid JSON). */
export function redactMessages(messages: any[], counts: PiiCounts): any[] {
  return messages.map((m) => {
    const out = { ...m };
    if (typeof m.content === "string") out.content = redactText(m.content, counts).text;
    else if (Array.isArray(m.content)) {
      out.content = m.content.map((p: any) => (typeof p?.text === "string" ? { ...p, text: redactText(p.text, counts).text } : p));
    }
    if (typeof m.name === "string") out.name = redactText(m.name, counts).text;
    if (Array.isArray(m.tool_calls)) {
      out.tool_calls = m.tool_calls.map((c: any) => {
        const args = c?.function?.arguments;
        if (typeof args !== "string") return c;
        let clean: string;
        try { clean = JSON.stringify(redactDeep(JSON.parse(args), counts)); } catch { clean = redactText(args, counts).text; }
        return { ...c, function: { ...c.function, arguments: clean } };
      });
    }
    return out;
  });
}
