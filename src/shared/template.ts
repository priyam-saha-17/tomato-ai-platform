export const variablesIn = (template: string) => [...new Set([...template.matchAll(/\{\{\s*(\w+)\s*\}\}/g)].map((m) => m[1]!))];

/** Fill {{variables}}. A missing variable is an error, because a half-filled prompt fails silently in production. */
export function render(template: string, variables: Record<string, unknown> = {}): string {
  const missing = variablesIn(template).filter((v) => !(v in variables));
  if (missing.length) throw new Error(`Missing prompt variables: ${missing.join(", ")}`);
  return template.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, v) => String(variables[v]));
}
