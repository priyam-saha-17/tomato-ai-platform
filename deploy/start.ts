// Entry point of the single-container deployment (Render free plan): nginx in front, five services behind it.
import { execFileSync, spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { startAll } from "../scripts/processes.ts";

const port = process.env.PORT ?? "8080";
writeFileSync("/tmp/nginx.conf", readFileSync("deploy/nginx.conf", "utf8")
  .replaceAll("__PORT__", port).replaceAll("__GATEWAY__", "127.0.0.1:4001").replaceAll("__CONTROL__", "127.0.0.1:4002").replaceAll("__AGENT__", "127.0.0.1:4003"));

const nginx = spawn("nginx", ["-e", "stderr", "-c", "/tmp/nginx.conf", "-g", "daemon off;"], { stdio: "inherit" }); // first, so the host sees an open port early
nginx.on("exit", (code) => { console.error("nginx exited", code); process.exit(1); });
execFileSync(process.execPath, ["src/control/migrate.ts"], { stdio: "inherit" });
const stop = startAll([...(process.env.MOCK_PROVIDERS === "true" ? ["mock-provider"] : []), "gateway", "control", "trace-worker", "eval-runner", "agent"], {}, { restart: true });

// Render's free plan stops a service after 15 idle minutes. A visit to our own public URL prevents that.
if (process.env.KEEP_AWAKE === "true" && process.env.RENDER_EXTERNAL_URL) {
  setInterval(() => { fetch(`${process.env.RENDER_EXTERNAL_URL}/healthz`).catch(() => {}); }, 10 * 60_000);
}
process.on("SIGTERM", () => { stop(); nginx.removeAllListeners("exit"); nginx.kill("SIGQUIT"); setTimeout(() => process.exit(0), 1_500); });
