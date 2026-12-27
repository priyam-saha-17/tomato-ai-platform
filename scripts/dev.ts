// npm run dev: every service on this machine, plus a tiny proxy on :8080 that plays the role of nginx.
import { createServer, request } from "node:http";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { startAll } from "./processes.ts";

if (existsSync(".env")) process.loadEnvFile(".env");
execFileSync(process.execPath, ["src/control/migrate.ts"], { stdio: "inherit" });
const names = ["gateway", "control", "trace-worker", "eval-runner", "agent"];
if (process.env.MOCK_PROVIDERS === "true") names.unshift("mock-provider");
const stop = startAll(names, {}, { restart: true });

const target = (url: string) => (url.startsWith("/v1/") || url === "/healthz" ? 4001 : url.startsWith("/agent/") ? 4003 : 4002);
createServer((req, res) => {
  const up = request({ port: target(req.url!), path: req.url, method: req.method, headers: req.headers }, (r) => { res.writeHead(r.statusCode!, r.headers); r.pipe(res); });
  up.on("error", () => { if (!res.headersSent) res.writeHead(502); res.end("service is starting"); });
  res.on("close", () => up.destroy());
  req.pipe(up);
}).listen(8080, () => console.log("Tomato AI platform: http://localhost:8080"));
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => { stop(); setTimeout(() => process.exit(0), 700); });
