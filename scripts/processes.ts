// Starts the services as child processes. Used by local dev, the tests, and the single-container deployment.
import { spawn, type ChildProcess } from "node:child_process";

export function startAll(names: string[], extraEnv: Record<string, string> = {}, opts: { quiet?: boolean; restart?: boolean } = {}) {
  const children = new Map<string, ChildProcess>();
  let stopping = false;
  const start = (name: string) => {
    const startedAt = Date.now();
    // A small heap cap per process keeps the total inside a 512 MB free instance.
    const child = spawn(process.execPath, ["--max-old-space-size=80", `src/${name}/main.ts`], { env: { ...process.env, ...extraEnv }, stdio: opts.quiet ? "ignore" : "inherit" });
    children.set(name, child);
    child.on("exit", (code) => {
      if (stopping || !opts.restart) return;
      const wait = Date.now() - startedAt < 10_000 ? 5_000 : 500; // do not spin on a crash loop
      console.error(`${name} exited with code ${code}, restarting in ${wait}ms`);
      setTimeout(() => { if (!stopping) start(name); }, wait);
    });
  };
  names.forEach(start);
  return () => { stopping = true; for (const c of children.values()) c.kill("SIGTERM"); };
}
