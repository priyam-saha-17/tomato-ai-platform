// All configuration comes from environment variables (a local .env file is loaded if present).
import { existsSync } from "node:fs";
if (existsSync(".env")) process.loadEnvFile(".env");

const str = (name: string, fallback = "") => process.env[name] || fallback;
const num = (name: string, fallback: number) => Number(process.env[name] || fallback);
const flag = (name: string, fallback = false) => (process.env[name] ? process.env[name] === "true" : fallback);

export const env = {
  databaseUrl: str("DATABASE_URL", "postgres://tomato:tomato@127.0.0.1:5432/tomato"),
  redisUrl: str("REDIS_URL", "redis://127.0.0.1:6379"),
  adminToken: str("ADMIN_TOKEN"),
  publicDashboard: flag("PUBLIC_DASHBOARD", true),
  evalHooks: flag("EVAL_HOOKS_ENABLED"),
  usdInr: num("USD_INR", 92),

  gatewayPort: num("GATEWAY_PORT", 4001),
  controlPort: num("CONTROL_PORT", 4002),
  agentPort: num("AGENT_PORT", 4003),
  mockPort: num("MOCK_PORT", 4010),
  gatewayUrl: str("GATEWAY_URL", "http://127.0.0.1:4001"),
  // Shared secret for calls between our own services (eval runner, agent). Falls back to the admin token.
  internalToken: str("INTERNAL_TOKEN", str("ADMIN_TOKEN")),

  mockProviders: flag("MOCK_PROVIDERS"),          // replace real providers with the local mock (tests, load test)
  mockUrl: str("MOCK_URL", "http://127.0.0.1:4010"),

  firstByteTimeoutMs: num("FIRST_BYTE_TIMEOUT_MS", 12_000),
  requestTimeoutMs: num("REQUEST_TIMEOUT_MS", 30_000),
};
