// Admin UI. Plain JavaScript modules, no framework and no build step.
// h() builds DOM nodes and sets text as text, so data from requests can never inject HTML.
const $ = (id) => document.getElementById(id);
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "value") el.value = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  el.append(...children.flat(3).filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}
function s(tag, attrs, ...children) {
  const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  el.append(...children);
  return el;
}

// ------------------------------------------------------------ API and state
const state = { token: localStorage.getItem("tomato-admin") ?? "", admin: false, hooks: false, catalog: null };
async function api(path, method = "GET", body) {
  const res = await fetch(path, { method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...(state.token ? { authorization: `Bearer ${state.token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error?.message ?? `Request failed (${res.status})`);
  return data;
}
function toast(text) { const t = $("toast"); t.textContent = text; t.classList.add("on"); clearTimeout(toast.timer); toast.timer = setTimeout(() => t.classList.remove("on"), 4000); }
/** Wrap a click or submit: block double clicks, show errors. */
const act = (fn) => async (e) => {
  e.preventDefault();
  const b = e.submitter ?? e.currentTarget; if (b instanceof HTMLButtonElement) b.disabled = true;
  try { await fn(e); } catch (err) { toast(err.message); } finally { if (b instanceof HTMLButtonElement) b.disabled = false; }
};
const adminOnly = (fn) => act(async (e) => { if (!state.admin) { signIn(); return; } await fn(e); });

// ------------------------------------------------------------ Formatting
const ms = (v) => (v == null ? "–" : v >= 10_000 ? `${(v / 1000).toFixed(1)} s` : `${Math.round(v)} ms`);
const inr = (v) => `₹${Number(v ?? 0).toLocaleString("en-IN", { maximumFractionDigits: v && Math.abs(v) < 1 ? 4 : 2 })}`;
const pct = (v) => `${((v ?? 0) * 100).toFixed(1)}%`;
const n = (v) => Number(v ?? 0).toLocaleString("en-IN");
const when = (t) => new Date(t).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
const clock = (t) => new Date(t).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", hour12: false });

// ------------------------------------------------------------ Shared pieces
const card = (title, ...body) => h("section", { class: "card" }, title && h("h2", {}, title), ...body);
const head = (title, text, ...actions) => h("div", { class: "head" }, h("div", {}, h("h1", {}, title), text && h("p", { class: "muted" }, text)), h("div", { class: "row" }, ...actions));
const field = (label, input) => h("label", {}, label, input);
const select = (props, options, value) => { const el = h("select", props, options.map((o) => h("option", { value: o.value ?? o }, o.label ?? o))); if (value != null) el.value = value; return el; };
const empty = (text) => h("p", { class: "empty" }, text);
/** cols: [heading, cell(row), isNumber?] */
function table(cols, rows, onRow) {
  if (!rows.length) return empty("Nothing here yet.");
  return h("div", { class: "scroll" }, h("table", {}, h("thead", {}, h("tr", {}, cols.map(([t, , num]) => h("th", { class: num && "num" }, t)))),
    h("tbody", {}, rows.map((r) => h("tr", onRow ? { class: "link", tabindex: 0, onclick: () => onRow(r), onkeydown: (e) => e.key === "Enter" && onRow(r) } : {}, cols.map(([, cell, num]) => h("td", { class: num && "num" }, cell(r) ?? "–")))))));
}
function openDialog(...content) { const d = $("dialog"); d.replaceChildren(h("div", {}, ...content, h("div", { class: "row" }, h("button", { class: "quiet", onclick: () => d.close() }, "Close")))); if (!d.open) d.showModal(); }
$("dialog").addEventListener("click", (e) => { if (e.target === $("dialog")) $("dialog").close(); });
const tip = (e, text) => { const t = $("tip"); t.textContent = text; t.style.opacity = 1; t.style.left = `${Math.min(e.clientX + 12, innerWidth - t.offsetWidth - 8)}px`; t.style.top = `${e.clientY + 14}px`; };
const hideTip = () => { $("tip").style.opacity = 0; };

/** Line chart with a shared crosshair tooltip. series: [{label, color, get(row)}] */
function lineChart(rows, series, format, bucketSeconds) {
  if (!rows.length) return empty("No traffic in this period.");
  const W = 640, H = 210, L = 56, R = 10, T = 10, B = 24;
  const xs = rows.map((r) => +new Date(r.at)), x0 = Math.min(...xs), x1 = Math.max(...xs, x0 + 1);
  const top = Math.max(...rows.flatMap((r) => series.map((q) => q.get(r) ?? 0)), 1) * 1.1;
  const X = (v) => (rows.length === 1 ? (L + W - R) / 2 : L + ((v - x0) / (x1 - x0)) * (W - L - R)), Y = (v) => H - B - (v / top) * (H - T - B);
  const svg = s("svg", { class: "chart", viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": series.map((q) => q.label).join(" and ") + " over time" });
  for (const f of [0, 0.5, 1]) { const y = Y(top * f / 1.1); svg.append(s("line", { class: "gridline", x1: L, x2: W - R, y1: y, y2: y }), s("text", { x: L - 8, y: y + 4, "text-anchor": "end" }, format(top * f / 1.1))); }
  const ticks = rows.length === 1 ? [0] : [0, Math.floor((rows.length - 1) / 2), rows.length - 1];
  for (const i of new Set(ticks)) svg.append(s("text", { x: X(xs[i]), y: H - 6, "text-anchor": i === 0 && rows.length > 1 ? "start" : i === rows.length - 1 && rows.length > 1 ? "end" : "middle" }, bucketSeconds > 3600 ? when(rows[i].at).slice(0, 6) : clock(rows[i].at)));
  for (const q of series) {
    const pts = rows.map((r, i) => [X(xs[i]), q.get(r), xs[i]]).filter(([, v]) => v != null);
    // Break the line where a period had no traffic, so a gap does not look like data.
    const d = pts.map(([x, v, t], i) => `${i && t - pts[i - 1][2] <= bucketSeconds * 1500 ? "L" : "M"}${x},${Y(v)}`).join("");
    svg.append(s("path", { d, fill: "none", stroke: q.color, "stroke-width": 2, "stroke-linejoin": "round" }));
    if (rows.length < 40) for (const [x, v] of pts) svg.append(s("circle", { cx: x, cy: Y(v), r: 3, fill: q.color }));
  }
  const cross = s("line", { class: "gridline", y1: T, y2: H - B, x1: -9, x2: -9 }); svg.append(cross);
  svg.addEventListener("pointermove", (e) => {
    const box = svg.getBoundingClientRect(), scale = Math.min(box.width / W, box.height / H), px = (e.clientX - box.left - (box.width - W * scale) / 2) / scale;
    const i = xs.reduce((best, x, j) => (Math.abs(X(x) - px) < Math.abs(X(xs[best]) - px) ? j : best), 0);
    cross.setAttribute("x1", X(xs[i])); cross.setAttribute("x2", X(xs[i]));
    tip(e, `${when(rows[i].at).slice(0, -3)}\n${series.map((q) => `${q.label}: ${q.get(rows[i]) == null ? "–" : format(q.get(rows[i]))}`).join("\n")}\n${n(rows[i].requests)} requests`);
  });
  svg.addEventListener("pointerleave", () => { hideTip(); cross.setAttribute("x1", -9); cross.setAttribute("x2", -9); });
  return h("div", {}, series.length > 1 && h("div", { class: "legend" }, series.map((q) => h("span", {}, h("i", { style: `background:${q.color}` }), q.label))), svg);
}
function bars(rows, label, value, format, note) {
  if (!rows.length) return empty("No traffic in this period.");
  const top = Math.max(...rows.map(value), 1e-9);
  return h("div", { class: "bars" }, rows.map((r) => [h("span", {}, label(r)), h("div", { onpointermove: (e) => tip(e, note(r)), onpointerleave: hideTip }, h("i", { style: `width:${(value(r) / top) * 100}%` })), h("span", { class: "num" }, format(value(r)))]));
}
const statusTag = (t) => h("span", { class: `tag ${t.status === 200 ? "good" : t.status >= 500 ? "bad" : "warn"}` }, t.status === 200 ? "✓ 200" : `${t.status >= 500 ? "✕" : "!"} ${t.status}${t.error_code ? ` ${t.error_code}` : ""}`);
const isHit = (c) => c === "exact" || c === "semantic";

// ------------------------------------------------------------ Pages
let hours = 24;
const pages = {
  async overview() {
    const m = await api(`/api/metrics?hours=${hours}`), t = m.total;
    const kpi = (label, value, note) => h("div", {}, h("span", { class: "muted small" }, label), h("b", {}, value), h("span", { class: "muted small" }, note));
    const breakers = { closed: ["good", "● closed"], open: ["bad", "✕ open"], half_open: ["warn", "◐ testing"] };
    return [
      head("Overview", "Every request through the gateway, by speed, errors and spend.",
        select({ "aria-label": "Period", onchange: (e) => { hours = +e.target.value; show(); } }, [{ value: 1, label: "Last hour" }, { value: 24, label: "Last 24 hours" }, { value: 168, label: "Last 7 days" }], hours),
        h("button", { class: "quiet", onclick: () => show() }, "Refresh")),
      h("div", { class: "kpis" },
        kpi("Requests", n(t.requests), `${n(t.limited)} limited, ${n(t.blocked)} blocked`), kpi("p50 latency", ms(t.p50_ms), "half are faster"), kpi("p95 latency", ms(t.p95_ms), "95% are faster"),
        kpi("Error rate", pct(t.error_rate), `${n(t.errors)} platform errors`), kpi("Spend", inr(t.spend_inr), `${n(t.tokens)} tokens`),
        kpi("Cache hit rate", pct(t.cache_hit_rate), `${n(t.cache_hits)} of ${n(t.cache_lookups)} lookups`), kpi("Fallbacks", n(t.fallbacks), "saved by another model"), kpi("Gateway overhead", t.overhead_p95_ms == null ? "–" : `${t.overhead_p95_ms.toFixed(1)} ms`, "p95, provider time excluded")),
      h("div", { class: "grid" },
        card("Latency", lineChart(m.series, [{ label: "p50", color: "var(--s1)", get: (r) => r.p50_ms }, { label: "p95", color: "var(--s2)", get: (r) => r.p95_ms }], ms, m.bucket_seconds)),
        card("Spend by team", bars(m.by_team.slice(0, 8), (r) => r.team, (r) => r.spend_inr, inr, (r) => `${r.team}\n${inr(r.spend_inr)}, ${n(r.tokens)} tokens\n${n(r.requests)} requests`)),
        card("Error rate", lineChart(m.series, [{ label: "Error rate", color: "var(--s1)", get: (r) => r.error_rate * 100 }], (v) => `${v.toFixed(1)}%`, m.bucket_seconds)),
        card("Providers right now", table([["Model", (r) => r.model], ["Provider", (r) => r.provider], ["Circuit breaker", (r) => h("span", { class: breakers[r.breaker][0] }, breakers[r.breaker][1])], ["Quota", (r) => (r.resting ? h("span", { class: "warn" }, "◐ resting") : "ok")], ["Latency", (r) => ms(r.latency_ms), 1]], m.health),
          h("p", { class: "muted small" }, `Traces waiting in the queue: ${m.trace_queue ?? "unknown"}`))),
      card("By team", table([["Team", (r) => r.team], ["Requests", (r) => n(r.requests), 1], ["p50", (r) => ms(r.p50_ms), 1], ["p95", (r) => ms(r.p95_ms), 1], ["Error rate", (r) => pct(r.error_rate), 1], ["Cache hits", (r) => pct(r.cache_hit_rate), 1], ["Tokens", (r) => n(r.tokens), 1], ["Spend", (r) => inr(r.spend_inr), 1]], m.by_team)),
      card("By model", table([["Model", (r) => r.model], ["Provider", (r) => r.provider], ["Requests", (r) => n(r.requests), 1], ["p50", (r) => ms(r.p50_ms), 1], ["p95", (r) => ms(r.p95_ms), 1], ["Tokens", (r) => n(r.tokens), 1], ["Spend", (r) => inr(r.spend_inr), 1]], m.by_model)),
    ];
  },

  async playground() {
    const out = h("pre", {}, "The answer appears here."), meta = h("dl", { class: "kv" });
    const key = h("input", { placeholder: "tmt_...", value: sessionStorage.getItem("tomato-key") ?? "", autocomplete: "off" });
    const providers = [...new Set(state.catalog.models.filter((m) => m.available).map((m) => m.provider))];
    const model = select({}, ["auto", ...state.catalog.policies, ...state.catalog.models.filter((m) => m.available).map((m) => m.id)]);
    const chaos = select({}, [{ value: "", label: "None" }, ...providers.map((p) => ({ value: `fail-provider=${p}`, label: `Fail ${p}` })), { value: "bad-json", label: "Corrupt JSON once" }]);
    const text = h("textarea", { "aria-label": "Message" }, "My phone is 98765 43210. In two sentences, how long does paneer stay fresh in a fridge?");
    const stream = h("input", { type: "checkbox", checked: true }), schema = h("input", { type: "checkbox" });
    const send = act(async () => {
      if (!key.value) throw new Error("Paste a team key, or create a demo key first.");
      sessionStorage.setItem("tomato-key", key.value);
      out.textContent = "Waiting…"; meta.replaceChildren();
      const body = { model: model.value, stream: stream.checked, messages: [{ role: "user", content: text.value }] };
      if (schema.checked) body.response_format = { type: "json_schema", json_schema: { name: "answer", schema: { type: "object", properties: { answer: { type: "string" }, confidence: { type: "number", minimum: 0, maximum: 1 } }, required: ["answer", "confidence"] } } };
      const res = await fetch("/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${key.value.trim()}`, ...(chaos.value ? { "x-tomato-chaos": chaos.value } : {}) }, body: JSON.stringify(body) });
      const names = { provider: "Provider", model: "Model", route: "Route", cache: "Cache", fallback: "Fell back", attempts: "Attempts", "overhead-ms": "Gateway overhead (ms)", "trace-id": "Trace" };
      for (const [k, label] of Object.entries(names)) { const v = res.headers.get(`x-tomato-${k}`); if (v) meta.append(h("dt", {}, label), h("dd", {}, k === "trace-id" ? h("button", { class: "text", onclick: act(() => showTrace(v)) }, v) : v)); }
      if (!res.headers.get("content-type").includes("event-stream")) { const j = await res.json(); out.textContent = j.error ? `${res.status} ${j.error.code}\n${j.error.message}` : j.choices[0].message.content; return; }
      out.textContent = "";
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader(); let buf = "";
      for (;;) {
        const { value, done } = await reader.read(); if (done) break;
        buf += value; const lines = buf.split("\n"); buf = lines.pop();
        for (const l of lines) if (l.startsWith("data: ") && l !== "data: [DONE]") { const c = JSON.parse(l.slice(6)); out.textContent += c.error ? `\n[${c.error.message}]` : c.choices?.[0]?.delta?.content ?? ""; }
      }
    });
    return [head("Playground", "Send a real request through the gateway. Try failing a provider, or repeating a question to hit the cache."),
      h("div", { class: "grid" },
        h("form", { class: "card", onsubmit: send }, h("div", { class: "row" }, field("Team key", key), state.hooks && h("button", { type: "button", class: "quiet", onclick: act(async () => { key.value = (await api("/api/eval/team", "POST", { rpm: 60, budget_inr: 5 })).api_key; toast("Demo team created: 60 requests a minute, ₹5 budget."); }) }, "Create demo key")),
          h("div", { class: "row" }, field("Model or policy", model), field("Chaos test", chaos)), field("Message", text),
          h("div", { class: "row" }, h("label", { class: "check" }, stream, "Stream"), h("label", { class: "check" }, schema, "Require JSON schema"), h("button", {}, "Send"))),
        card("Response", out, meta))];
  },

  async teams() {
    const [teams, routes] = await Promise.all([api("/api/teams"), api("/api/routes")]);
    const budget = (t) => h("div", {}, `${inr(t.spent_inr)} of ${inr(t.budget_inr)}`, h("div", { class: "meter" }, h("i", { class: t.spent_inr >= t.budget_inr && "full", style: `width:${Math.min(100, (t.spent_inr / (t.budget_inr || 1e-9)) * 100)}%` })));
    return [head("Teams and policies", "Each team has its own keys, budget, routing policy and guardrails. Changes reach the gateway at once.", h("button", { onclick: adminOnly(() => editTeam()) }, "New team")),
      card("Teams", table([["Team", (t) => h("b", {}, t.name)], ["Policy", (t) => h("span", { class: "tag" }, t.policy)], ["Spend this month", budget], ["Tokens", (t) => `${n(t.tokens_used)} of ${n(t.token_budget)}`, 1], ["Blocked topics", (t) => t.blocked_topics.join(", ") || "none"], ["Cache", (t) => (t.cache_enabled ? `≥ ${t.cache_threshold.toFixed(2)}, ${t.cache_ttl_s}s` : "off")], ["Active keys", (t) => t.keys.filter((k) => !k.revoked).length, 1]], teams, editTeam)),
      card("Named routes", h("p", { class: "muted" }, "Use a route name as the model, for example \"model\": \"support-chat\". The policy decides the order, and the rest are fallbacks."),
        table([["Route", (r) => h("code", {}, r.name)], ["Policy", (r) => h("span", { class: "tag" }, r.policy)], ["Models", (r) => r.models.join(", ") || "all"], ["", (r) => h("button", { class: "text", onclick: adminOnly(async () => { await api(`/api/routes/${encodeURIComponent(r.name)}`, "DELETE"); show(); }) }, "Delete")]], routes),
        h("form", { class: "row", onsubmit: adminOnly(async (e) => { const f = new FormData(e.target); await api(`/api/routes/${encodeURIComponent(f.get("name"))}`, "PUT", { policy: f.get("policy"), models: f.getAll("models") }); toast("Route saved."); show(); }) },
          field("Route name", h("input", { name: "name", required: true, pattern: "[\\w\\-]+" })), field("Policy", select({ name: "policy" }, state.catalog.policies)), field("Limit to models (none = all)", select({ name: "models", multiple: true, size: 3 }, state.catalog.models.map((m) => m.id))), h("button", {}, "Save route"))),
      card("Model catalogue", table([["Model", (m) => m.id], ["Provider", (m) => m.provider], ["Status", (m) => (m.available ? h("span", { class: "good" }, "● key set") : h("span", { class: "muted" }, "○ no key"))], ["Input, $/1M", (m) => m.inUsd.toFixed(2), 1], ["Output, $/1M", (m) => m.outUsd.toFixed(2), 1], ["Quality estimate", (m) => m.quality.toFixed(2), 1]], state.catalog.models), h("p", { class: "muted small" }, `Budgets use published paid prices at ₹${state.catalog.usd_inr} per dollar, even on free keys.`))];
  },

  async prompts() {
    const prompts = await api("/api/prompts");
    return [head("Prompt registry", "Versions never change once saved. Promoting one switches live traffic without a deploy, and rolling back is the same click.",
      h("button", { onclick: adminOnly(() => { openDialog(h("h2", {}, "New prompt"), h("form", { onsubmit: adminOnly(async (e) => { const f = new FormData(e.target); await api("/api/prompts", "POST", Object.fromEntries(f)); $("dialog").close(); show(); }) }, field("Name", h("input", { name: "name", required: true })), field("What it is for", h("input", { name: "description" })), h("button", {}, "Create prompt"))); }) }, "New prompt")),
      ...prompts.map((p) => card(p.name, h("p", { class: "muted" }, p.description),
        p.versions.map((v) => h("details", { open: v.version === p.production_version }, h("summary", {}, h("b", {}, `v${v.version}`), " ", v.version === p.production_version && h("span", { class: "tag good" }, "● in production"), " ", h("span", { class: "muted" }, v.notes)),
          h("div", { class: "steps", style: "margin-top:8px" }, h("pre", {}, v.template), h("div", { class: "row" }, h("span", { class: "muted small", style: "flex:1" }, v.variables.length ? `Variables: ${v.variables.join(", ")}` : "No variables"),
            v.version !== p.production_version && h("button", { onclick: adminOnly(async () => { await api(`/api/prompts/${p.name}/promote`, "POST", { version: v.version }); toast(`${p.name} v${v.version} is now live.`); show(); }) }, `Promote v${v.version}`))))),
        h("details", {}, h("summary", {}, "Add a version"), h("form", { class: "steps", style: "margin-top:8px", onsubmit: adminOnly(async (e) => { const f = new FormData(e.target); const r = await api(`/api/prompts/${p.name}/versions`, "POST", Object.fromEntries(f)); toast(`Saved as v${r.version}. It is not live until you promote it.`); show(); }) },
          field("Template, with {{variables}}", h("textarea", { name: "template", required: true }, p.versions[0]?.template ?? "")), field("What changed", h("input", { name: "notes" })), h("button", {}, "Save version"))),
        p.promotions.length > 0 && h("p", { class: "muted small" }, "History: ", p.promotions.slice(0, 5).map((x) => `v${x.from_version ?? "–"} to v${x.to_version} on ${when(x.at)}`).join("; "))))];
  },

  async evals() {
    const [runs, prompts, datasets] = await Promise.all([api("/api/evals"), api("/api/prompts"), api("/api/datasets")]);
    const holder = h("div", { style: "display:grid;gap:20px" });
    const versions = select({ name: "versions", multiple: true, size: 3, required: true }, []);
    const fill = (name) => versions.replaceChildren(...prompts.find((p) => p.name === name).versions.map((v) => { const o = h("option", { value: v.version }, `v${v.version}`); o.selected = true; return o; }));
    const first = prompts.find((p) => p.name === "refund-triage")?.name ?? prompts[0]?.name; if (first) fill(first);
    const open = async (id) => {
      const r = await api(`/api/evals/${id}`); if (location.hash !== "#evals") return;
      holder.replaceChildren(card(`${r.prompt_name}: v${r.versions.join(" vs v")}`, h("p", { class: "muted" }, r.status === "done" ? `Finished ${when(r.finished_at)}.` : r.status === "failed" ? `Failed: ${r.error}` : `Running: ${r.results.length} of ${r.total_cases} answers. Free provider limits make this take a few minutes.`),
        table([["Prompt", (c) => `v${c.version}`], ["Model", (c) => c.model], ["Accuracy", (c) => h("b", {}, pct(c.accuracy)), 1], ["Passed", (c) => `${c.passed} of ${c.cases}`, 1], ["p50 latency", (c) => ms(c.p50_ms), 1], ["Cost", (c) => inr(c.cost_inr), 1], ["Errors", (c) => c.errors, 1]], r.summary),
        r.recommended && h("div", { class: "row" }, h("p", { style: "flex:1" }, `Best result: v${r.recommended.version} on ${r.recommended.model}, ${pct(r.recommended.accuracy)} accurate.`), h("button", { onclick: adminOnly(async () => { await api(`/api/prompts/${r.prompt_name}/promote`, "POST", { version: r.recommended.version }); toast(`${r.prompt_name} v${r.recommended.version} is now live.`); }) }, `Promote v${r.recommended.version}`)),
        h("details", {}, h("summary", {}, "Every answer"), table([["Case", (x) => r.cases[x.case_index]?.variables?.complaint ?? r.cases[x.case_index]?.input], ["Prompt", (x) => `v${x.version}`], ["Model", (x) => x.model], ["Expected", (x) => String(r.cases[x.case_index]?.expected)], ["Answer", (x) => x.error ?? x.output], ["Result", (x) => (x.passed ? h("span", { class: "good" }, "✓ pass") : h("span", { class: "bad" }, "✕ fail"))]], r.results))));
      if (["queued", "running"].includes(r.status)) later(() => open(id), 3000);
    };
    if (runs[0]) open(runs[0].id).catch((e) => toast(e.message));
    return [head("Evals", "Run prompt versions against the same cases on several models, then promote the winner."),
      h("form", { class: "card", onsubmit: adminOnly(async (e) => { const f = new FormData(e.target); await api("/api/evals", "POST", { prompt: f.get("prompt"), versions: f.getAll("versions").map(Number), models: f.getAll("models"), dataset: f.get("dataset") }); toast("Eval started."); show(); }) }, h("h2", {}, "New run"),
        h("div", { class: "row" }, field("Prompt", select({ name: "prompt", onchange: (e) => fill(e.target.value) }, prompts.map((p) => p.name), first)), field("Versions", versions), field("Models (pick two)", select({ name: "models", multiple: true, size: 3, required: true }, state.catalog.models.filter((m) => m.available).map((m) => m.id))), field("Dataset", select({ name: "dataset" }, datasets.map((d) => ({ value: d.name, label: `${d.name} (${d.cases.length})` })))), h("button", {}, "Run eval"))),
      holder, card("Past runs", table([["Started", (r) => when(r.created_at)], ["Prompt", (r) => r.prompt_name], ["Versions", (r) => r.versions.map((v) => `v${v}`).join(", ")], ["Models", (r) => r.models.join(", ")], ["Status", (r) => r.status]], runs, (r) => open(r.id).catch((e) => toast(e.message))))];
  },

  async traces() {
    const box = h("div"), kind = select({ "aria-label": "Kind" }, [{ value: "", label: "All requests" }, { value: "errors", label: "Errors" }, { value: "limited", label: "Limited (429)" }, { value: "blocked", label: "Blocked topics" }, { value: "fallback", label: "Fell back" }, { value: "cached", label: "Cache hits" }, { value: "redacted", label: "PII redacted" }]);
    const team = h("input", { placeholder: "Any team", "aria-label": "Team name" });
    const load = async () => box.replaceChildren(table([["Time", (t) => when(t.ts)], ["Team", (t) => t.team], ["Status", statusTag], ["Route", (t) => t.route || "–"], ["Model", (t) => t.model], ["Cache", (t) => (isHit(t.cache) ? h("span", { class: "tag good" }, `✓ ${t.cache}`) : t.cache)], ["Fell back", (t) => (t.fallback ? "yes" : "no")], ["Tokens", (t) => n(t.prompt_tokens + t.completion_tokens), 1], ["Cost", (t) => inr(t.cost_inr), 1], ["Latency", (t) => ms(t.latency_ms), 1]],
      await api(`/api/traces?${new URLSearchParams({ kind: kind.value, team: team.value.trim(), limit: 100 })}`), (t) => showTrace(t.id).catch((e) => toast(e.message))));
    kind.onchange = team.onchange = act(load); await load();
    return [head("Traces", "One row per request. Open one to see each provider attempt and what the guardrails did.", team, kind, h("button", { class: "quiet", onclick: act(load) }, "Refresh")), card(null, box)];
  },

  async experiments() {
    const [shadow, ab] = await Promise.all([api("/api/shadow"), api("/api/experiments")]);
    return [head("Experiments", "Compare models on real traffic. Set either one up on a team's page."),
      card("Shadow traffic", h("p", { class: "muted" }, "A copy of the request goes to a candidate model after the user has been answered. The user never sees the candidate's reply."),
        table([["Team", (r) => r.team], ["Live model", (r) => r.primary_model], ["Candidate", (r) => r.candidate_model], ["Samples", (r) => r.samples, 1], ["Answer similarity", (r) => (r.avg_similarity == null ? "–" : pct(r.avg_similarity)), 1], ["Candidate errors", (r) => r.candidate_errors, 1], ["p50: live / candidate", (r) => `${ms(r.primary_p50_ms)} / ${ms(r.candidate_p50_ms)}`, 1], ["Cost: live / candidate", (r) => `${inr(r.primary_cost_inr)} / ${inr(r.candidate_cost_inr)}`, 1]], shadow.pairs),
        shadow.recent.length > 0 && h("details", {}, h("summary", {}, "Latest answers side by side"), table([["Live answer", (r) => (r.primary_output ?? "").slice(0, 300)], ["Candidate answer", (r) => (r.error ?? r.candidate_output ?? "").slice(0, 300)], ["Similarity", (r) => (r.similarity == null ? "–" : pct(r.similarity)), 1]], shadow.recent))),
      card("A/B tests", h("p", { class: "muted" }, "Users are split by a hash of their id, so each one always gets the same variant. Scores come from POST /v1/feedback."),
        table([["Team", (r) => r.team], ["Test", (r) => r.experiment], ["Variant", (r) => r.variant], ["Requests", (r) => n(r.requests), 1], ["p50", (r) => ms(r.p50_ms), 1], ["p95", (r) => ms(r.p95_ms), 1], ["Error rate", (r) => pct(r.error_rate), 1], ["Cost per request", (r) => inr(r.spend_inr / r.requests), 1], ["Avg score", (r) => (r.avg_feedback == null ? "–" : `${r.avg_feedback.toFixed(2)} (${r.feedback_count})`), 1]], ab))];
  },

  async agent() {
    const chat = h("div", { class: "chat", "aria-live": "polite" }, h("div", { class: "msg" }, "Hi! I am Tomato's refund agent. What went wrong with your order?"));
    const steps = h("div", { class: "steps" }, empty("The agent's model calls and tool calls appear here.")), orders = h("div");
    const input = h("input", { placeholder: "Type a message", "aria-label": "Message", required: true });
    const providers = [...new Set(state.catalog.models.filter((m) => m.available).map((m) => m.provider))];
    const chaos = select({}, [{ value: "", label: "No outage" }, ...providers.map((p) => ({ value: p, label: `${p} is down` }))]);
    let session = null;
    const loadOrders = async () => orders.replaceChildren(table([["Order", (o) => h("button", { class: "text", onclick: () => { input.value = `Hi, I have a problem with order ${o.id}. `; input.focus(); } }, o.id)], ["Restaurant", (o) => o.restaurant], ["Total", (o) => inr(o.total_inr), 1], ["On record", (o) => o.issue ?? o.status], ["Refunded", (o) => (o.refunded_inr == null ? "no" : inr(o.refunded_inr)), 1]], await (await fetch("/agent/orders")).json()));
    const add = (text, me) => { const m = h("div", { class: `msg ${me ? "me" : ""}` }, text); chat.append(m); chat.scrollTop = chat.scrollHeight; return m; };
    const send = act(async () => {
      const text = input.value.trim(); if (!text) return; input.value = ""; add(text, true); const reply = add("Working on it…"); steps.replaceChildren();
      const res = await fetch("/agent/chat", { method: "POST", headers: { "content-type": "application/json", accept: "text/event-stream", ...(chaos.value ? { "x-tomato-chaos": `fail-provider=${chaos.value}` } : {}) }, body: JSON.stringify({ message: text, session }) });
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader(); let buf = "", answered = false;
      const trace = (id) => id && h("button", { class: "text", onclick: act(() => showTrace(id)) }, "trace");
      for (;;) {
        const { value, done } = await reader.read(); if (done) break;
        buf += value; const lines = buf.split("\n"); buf = lines.pop();
        for (const l of lines.filter((x) => x.startsWith("data: "))) {
          const e = JSON.parse(l.slice(6));
          if (e.type === "session") session = e.session;
          if (e.type === "model") steps.append(h("div", {}, h("b", {}, "Model "), `${e.model} in ${ms(e.ms)}${e.fallback ? ", after a fallback" : ""} `, trace(e.trace_id)));
          if (e.type === "tool") steps.append(h("div", {}, h("b", {}, `Tool ${e.name} `), h("pre", {}, `${JSON.stringify(e.args)}\n→ ${JSON.stringify(e.result, null, 1)}`)));
          if (e.type === "error") { steps.append(h("div", { class: "bad" }, e.message ?? "Failed", " ", trace(e.trace_id))); if (!answered) reply.textContent = "Sorry, I cannot help right now. Please try again in a minute."; }
          if (e.type === "answer") { answered = true; reply.textContent = e.text; }
        }
      }
      if (reply.textContent === "Working on it…") reply.textContent = "This case needs a person. I have passed it to our support team.";
      chat.scrollTop = chat.scrollHeight; await loadOrders();
    });
    await loadOrders();
    return [head("Refund agent", "The reference app. It reaches models only through the gateway, and refund rules are enforced in code, not by the prompt."),
      h("div", { class: "grid" }, h("section", { class: "card" }, h("h2", {}, "Chat"), chat, h("form", { class: "row", onsubmit: send }, h("div", { style: "flex:1 1 200px" }, input), h("button", {}, "Send")), field("Simulate a provider outage", chaos)), card("What the agent did", steps)),
      card("Mock orders", orders, h("div", {}, h("button", { class: "quiet", onclick: act(async () => { await fetch("/agent/reset", { method: "POST" }); session = null; toast("Orders and refunds were reset."); await loadOrders(); }) }, "Reset mock orders")))];
  },
};

async function showTrace(id) {
  let t; for (let i = 0; ; i++) { try { t = await api(`/api/traces/${id}`); break; } catch (e) { if (i > 5) throw e; await new Promise((r) => setTimeout(r, 500)); } } // new traces arrive through the queue
  const kv = { Time: when(t.ts), Team: t.team, Status: statusTag(t), Route: t.route, Policy: t.policy, Model: t.model ? `${t.model} (${t.provider})` : null, Prompt: t.prompt_name ? `${t.prompt_name} v${t.prompt_version}` : null, Variant: t.variant ? `${t.experiment}: ${t.variant}` : null,
    Tokens: `${t.prompt_tokens} in, ${t.completion_tokens} out`, Cost: inr(t.cost_inr), Latency: `${ms(t.latency_ms)} total${t.ttft_ms != null ? `, ${ms(t.ttft_ms)} to first token` : ""}, ${t.overhead_ms} ms gateway overhead`,
    Cache: `${t.cache}${t.similarity != null ? `, best similarity ${t.similarity.toFixed(3)}` : ""}`, Session: t.session_id, Feedback: t.feedback };
  openDialog(h("h2", {}, `Trace ${t.id}`), h("dl", { class: "kv" }, Object.entries(kv).filter(([, v]) => v != null && v !== "").map(([k, v]) => [h("dt", {}, k), h("dd", {}, v)])),
    t.attempts.length > 0 && [h("h2", {}, "Provider attempts"), table([["Model", (a) => a.model], ["Outcome", (a) => h("span", { class: a.outcome === "ok" ? "good" : "bad" }, a.outcome === "ok" ? "✓ ok" : `✕ ${a.outcome}`)], ["Time", (a) => ms(a.ms), 1], ["Error", (a) => a.error ?? ""]], t.attempts)],
    Object.keys(t.guardrails).length > 0 && [h("h2", {}, "Guardrails"), h("pre", {}, JSON.stringify(t.guardrails, null, 2))],
    h("h2", {}, "Input, after redaction"), h("pre", {}, JSON.stringify(t.input, null, 2)), h("h2", {}, "Output"), h("pre", {}, t.output || "(none)"));
}

function editTeam(t) {
  const available = state.catalog.models.filter((m) => m.available).map((m) => m.id), ab = t?.experiment?.variants ?? [];
  const modelPick = (name, value) => select({ name }, [{ value: "", label: "None" }, ...available], value ?? "");
  const save = adminOnly(async (e) => {
    const f = Object.fromEntries(new FormData(e.target));
    const body = { name: f.name, policy: f.policy, budget_inr: +f.budget_inr, token_budget: +f.token_budget, blocked_topics: f.blocked_topics.split(",").map((x) => x.trim()).filter(Boolean), cache_enabled: f.cache_enabled === "on", cache_threshold: +f.cache_threshold, cache_ttl_s: +f.cache_ttl_s, shadow_model: f.shadow_model, shadow_pct: +f.shadow_pct,
      experiment: f.ab_a && f.ab_b ? { name: f.ab_name || "model-test", variants: [{ name: "A", weight: 100 - f.ab_split || 1, model: f.ab_a }, { name: "B", weight: +f.ab_split || 1, model: f.ab_b }] }
        : t?.experiment && !ab[0]?.model ? t.experiment : null }; // a prompt-version test was set through the API: keep it
    const saved = await api(t ? `/api/teams/${t.id}` : "/api/teams", t ? "PATCH" : "POST", body);
    toast("Saved. The gateway is already using it."); if (!t) editTeam({ ...saved, keys: [] }); else $("dialog").close(); show();
  });
  const num = (name, value, step = 1, more = {}) => h("input", { name, type: "number", min: 0, step, value, required: true, ...more });
  openDialog(h("h2", {}, t ? t.name : "New team"), h("form", { onsubmit: save },
    h("div", { class: "row" }, field("Name", h("input", { name: "name", required: true, value: t?.name ?? "" })), field("Routing policy", select({ name: "policy" }, state.catalog.policies, t?.policy ?? "cheapest"))),
    h("div", { class: "row" }, field("Monthly budget, ₹", num("budget_inr", t?.budget_inr ?? 100, "any")), field("Monthly token budget", num("token_budget", t?.token_budget ?? 2000000))),
    field("Blocked topics, separated by commas", h("input", { name: "blocked_topics", value: (t?.blocked_topics ?? []).join(", ") })),
    h("div", { class: "row" }, h("label", { class: "check" }, h("input", { type: "checkbox", name: "cache_enabled", checked: t?.cache_enabled ?? true }), "Semantic cache"), field("Similarity threshold", num("cache_threshold", (t?.cache_threshold ?? 0.9).toFixed(2), 0.01, { min: 0.5, max: 1 })), field("Keep answers for, seconds", num("cache_ttl_s", t?.cache_ttl_s ?? 3600, 1, { min: 1 }))),
    h("div", { class: "row" }, field("Shadow candidate", modelPick("shadow_model", t?.shadow_model)), field("Share of traffic to copy, %", num("shadow_pct", t?.shadow_pct ?? 0, 1, { max: 100 }))),
    h("div", { class: "row" }, field("A/B test name", h("input", { name: "ab_name", value: t?.experiment?.name ?? "" })), field("Model A", modelPick("ab_a", ab[0]?.model)), field("Model B", modelPick("ab_b", ab[1]?.model)), field("Traffic to B, %", num("ab_split", ab[1]?.weight ?? 50, 1, { min: 1, max: 99 }))),
    h("button", {}, t ? "Save changes" : "Create team")),
    t && [h("h2", {}, "API keys"), table([["Name", (k) => k.name], ["Key", (k) => h("code", {}, `${k.prefix}…`)], ["Requests per minute", (k) => k.rpm, 1], ["", (k) => (k.revoked ? h("span", { class: "muted" }, "revoked") : h("button", { class: "text", onclick: adminOnly(async () => { await api(`/api/keys/${k.id}`, "DELETE"); toast("Key revoked."); $("dialog").close(); show(); }) }, "Revoke"))]], t.keys),
      h("form", { onsubmit: adminOnly(async (e) => { const f = new FormData(e.target); const r = await api(`/api/teams/${t.id}/keys`, "POST", { name: f.get("name"), rpm: +f.get("rpm") }); e.target.replaceChildren(h("p", {}, "Copy this key now. It is shown only once."), h("pre", {}, r.api_key)); show(); }) }, h("div", { class: "row" }, field("Key name", h("input", { name: "name", value: "default" })), field("Requests per minute", num("rpm", 60)), h("button", { class: "quiet" }, "Create key")))]);
}

function signIn() {
  openDialog(h("h2", {}, "Admin sign-in"), h("p", { class: "muted" }, "Viewing is open. Changes need the ADMIN_TOKEN set on the server."), h("form", { onsubmit: act(async (e) => {
    state.token = new FormData(e.target).get("token").trim(); const me = await api("/api/me");
    if (!me.admin) { state.token = ""; throw new Error("That token is not correct."); }
    localStorage.setItem("tomato-admin", state.token); state.admin = true; $("dialog").close(); authButton(); toast("Signed in as admin.");
  }) }, field("Admin token", h("input", { name: "token", type: "password", required: true, autocomplete: "current-password" })), h("button", {}, "Sign in")));
}
function authButton() { const b = $("auth"); b.textContent = state.admin ? "Sign out" : "Admin sign-in"; b.onclick = () => { if (!state.admin) return signIn(); localStorage.removeItem("tomato-admin"); state.token = ""; state.admin = false; authButton(); toast("Signed out."); }; }

// ------------------------------------------------------------ Navigation
const titles = { overview: "Overview", playground: "Playground", teams: "Teams", prompts: "Prompts", evals: "Evals", traces: "Traces", experiments: "Experiments", agent: "Refund agent" };
let timers = [], ticket = 0;
const later = (fn, delay) => timers.push(setTimeout(() => fn().catch?.((e) => toast(e.message)), delay));
async function show() {
  const page = pages[location.hash.slice(1)] ? location.hash.slice(1) : "overview", mine = ++ticket;
  timers.forEach(clearTimeout); timers = []; hideTip();
  $("nav").replaceChildren(...Object.entries(titles).map(([id, t]) => h("a", { href: `#${id}`, "aria-current": id === page && "page" }, t)));
  try { const content = await pages[page](); if (mine === ticket) $("main").replaceChildren(...content); }
  catch (e) { if (mine === ticket) $("main").replaceChildren(card("This page did not load", h("p", { class: "muted" }, e.message), h("div", {}, h("button", { class: "quiet", onclick: show }, "Try again")))); }
}
addEventListener("hashchange", () => { show(); scrollTo(0, 0); });
try { const me = await api("/api/me"); state.admin = me.admin; state.hooks = me.eval_hooks; state.catalog = await api("/api/catalog"); } catch (e) { toast(e.message); }
authButton(); show();
