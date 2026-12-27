import pg from "pg";
import { env } from "./env.ts";

// numeric and bigint arrive as strings by default; our values fit safely in a JS number.
pg.types.setTypeParser(1700, Number);
pg.types.setTypeParser(20, Number);

export const pool = new pg.Pool({ connectionString: env.databaseUrl, max: 5, idleTimeoutMillis: 30_000 });
pool.on("error", (e) => console.error("postgres pool error:", e.message));

export async function q<T = any>(sql: string, params: unknown[] = []): Promise<T[]> {
  return (await pool.query(sql, params)).rows as T[];
}
