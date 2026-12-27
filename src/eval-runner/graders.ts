/** Graders turn a model answer into pass or fail. "llm_judge" is handled by the runner, since it needs a model. */
export function grade(grader: string, output: string, expected: string): boolean {
  const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
  if (grader.startsWith("json_field:")) {
    try {
      const json = JSON.parse(/\{[\s\S]*\}/.exec(output)![0]);
      return norm(String(json[grader.slice("json_field:".length)])) === norm(String(expected));
    } catch { return false; }
  }
  if (grader === "contains") return norm(output).includes(norm(expected));
  return norm(output) === norm(expected); // "exact"
}
