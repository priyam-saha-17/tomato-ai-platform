import { Ajv, type ValidateFunction } from "ajv";
import addFormats from "ajv-formats";
import { ApiError } from "./errors.ts";

const compiled = new Map<string, ValidateFunction>();

function newAjv() {
  const ajv = new Ajv({ allErrors: true, strict: false });
  (addFormats as any)(ajv);
  return ajv;
}

/** Null when the request does not ask for JSON. */
export function outputChecker(format: any): ((content: string) => { ok: true; json: string } | { ok: false; errors: string }) | null {
  if (format?.type !== "json_schema" && format?.type !== "json_object") return null;
  let validate: ValidateFunction | undefined;
  if (format.type === "json_schema") {
    const schema = format.json_schema?.schema;
    if (!schema || typeof schema !== "object") throw new ApiError(400, "invalid_json_schema", "response_format.json_schema.schema is required.");
    const key = JSON.stringify(schema);
    validate = compiled.get(key);
    if (!validate) {
      try { validate = newAjv().compile(schema); } catch (e: any) { throw new ApiError(400, "invalid_json_schema", `The JSON schema does not compile: ${e.message}`); }
      if (compiled.size > 200) compiled.clear();
      compiled.set(key, validate);
    }
  }
  return (content) => {
    const text = content.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, ""); // models love code fences
    let value: unknown;
    try { value = JSON.parse(text); } catch (e: any) { return { ok: false, errors: `Not valid JSON: ${e.message}` }; }
    if (validate && !validate(value)) {
      return { ok: false, errors: validate.errors!.slice(0, 10).map((e) => `${e.instancePath || "(root)"} ${e.message}${e.params?.allowedValues ? `: ${JSON.stringify(e.params.allowedValues)}` : ""}`).join("; ") };
    }
    return { ok: true, json: text };
  };
}

/** The original conversation, plus the bad answer and exactly what was wrong with it. */
export const repairRequest = (request: any, bad: string, errors: string) => ({
  ...request,
  messages: [...request.messages, { role: "assistant", content: bad || "(empty)" },
    { role: "user", content: `Your reply did not match the required JSON format.\nProblems: ${errors}\nReply again with only the corrected JSON.` }],
});
