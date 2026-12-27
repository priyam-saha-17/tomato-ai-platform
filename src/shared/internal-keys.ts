import { createHmac } from "node:crypto";
import { env } from "./env.ts";

/** Our own services need gateway keys too. Deriving them from a secret means no plain key is ever stored. */
export function internalKey(teamName: string) {
  if (!env.internalToken) throw new Error("Set INTERNAL_TOKEN or ADMIN_TOKEN.");
  return `tmt_${createHmac("sha256", env.internalToken).update(teamName).digest("base64url")}`;
}
