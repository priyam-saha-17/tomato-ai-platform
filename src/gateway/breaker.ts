// Circuit breaker, one per provider.
//   closed    -> normal. Opens when, within 30s, there were 5+ failures and they are at least half of calls.
//   open      -> provider is skipped instantly, so users do not wait on something known to be down.
//   half-open -> after the cooldown, exactly one probe request is let through.
//                Probe succeeds -> closed. Probe fails -> open again with double the cooldown (max 2 min).
// Only 5xx, network errors and timeouts count. A 429 means "busy", not "broken", and is handled per model.
export type BreakerState = "closed" | "open" | "half_open";

export const BREAKER = { windowMs: 30_000, minFailures: 5, failureRate: 0.5, cooldownMs: 15_000, maxCooldownMs: 120_000 };

export class Breaker {
  state: BreakerState = "closed";
  openUntil = 0;
  private cooldown = BREAKER.cooldownMs;
  private probing = false;
  private calls: { at: number; ok: boolean }[] = [];
  private now: () => number;
  constructor(now: () => number = Date.now) { this.now = now; }

  /** May this request call the provider? In half-open, only the first caller gets a yes. */
  tryAcquire(): boolean {
    if (this.state === "open" && this.now() >= this.openUntil) { this.state = "half_open"; this.probing = false; }
    if (this.state === "closed") return true;
    if (this.state === "half_open" && !this.probing) { this.probing = true; return true; }
    return false;
  }

  success() {
    if (this.state !== "closed") { this.state = "closed"; this.calls = []; this.cooldown = BREAKER.cooldownMs; this.probing = false; return; }
    this.record(true);
  }

  failure() {
    if (this.state === "half_open") { this.cooldown = Math.min(this.cooldown * 2, BREAKER.maxCooldownMs); return this.open(); }
    if (this.state === "open") return;
    this.record(false);
    const failures = this.calls.filter((c) => !c.ok).length;
    if (failures >= BREAKER.minFailures && failures / this.calls.length >= BREAKER.failureRate) this.open();
  }

  /** The call ended without telling us about provider health (429, client left): free the probe slot. */
  release() { this.probing = false; }

  private open() { this.state = "open"; this.openUntil = this.now() + this.cooldown; this.probing = false; this.calls = []; }
  private record(ok: boolean) {
    const t = this.now();
    this.calls = this.calls.filter((c) => c.at > t - BREAKER.windowMs);
    this.calls.push({ at: t, ok });
  }
}

const breakers = new Map<string, Breaker>();

/**
 * Chaos-test failures use a separate breaker per team. The chaos header promises to fail the provider
 * "for that request" only, so one team's chaos test must never open the breaker other teams rely on.
 */
export function breakerFor(provider: string, chaosTeam?: string): Breaker {
  const key = chaosTeam ? `chaos:${chaosTeam}:${provider}` : provider;
  let b = breakers.get(key);
  if (!b) {
    if (breakers.size > 1_000) for (const k of breakers.keys()) if (k.startsWith("chaos:")) breakers.delete(k);
    breakers.set(key, (b = new Breaker()));
  }
  return b;
}
