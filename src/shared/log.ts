import { redactText } from "./pii.ts";

// Structured logs. Every string goes through PII redaction, so a stray phone number in an
// error message can never reach the log store.
export function log(service: string, message: string, fields: Record<string, unknown> = {}) {
  const line = JSON.stringify({ t: new Date().toISOString(), service, message, ...fields });
  console.log(redactText(line).text);
}
