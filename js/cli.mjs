#!/usr/bin/env node
// vall-flags: the vAll Flags CLI (Node 18+ or Bun, no dependencies). https://flags.vall.fyi/docs
// Config: VALL_FLAGS_TOKEN (or VALL_FLAGS_KEY), VALL_FLAGS_PROJECT, VALL_FLAGS_ENV (default prod), VALL_FLAGS_URL.
const HELP = `vall-flags <command> [args] [--project p] [--env e]

  projects                              projects (from Env) and their environments
  list                                  flags of the project with their state per environment
  get <key>                             one flag in every environment
  create <key> [--type boolean|string|number|json] [--default v] [--description d]
  set <key> on|off|<value> [--rollout N] [--rollout-by attr] [--note text]
  set <key> --rollout N                 change only the rollout
  eval [key] [-c attr=value …] [--context '{"userId":"u1"}']
  stale [--days 30]                     flags that serve one value to everyone
  schedule <key> on|off|<value> --at 2026-12-24T09:00:00Z [--note text]

Options: --project/-p (VALL_FLAGS_PROJECT), --env/-e (VALL_FLAGS_ENV, default prod), --json (raw output).
Token: VALL_FLAGS_TOKEN, a Flags SDK key (read-and-write for changes) or an Env token (read-only).`;

const argv = process.argv.slice(2), pos = [], opt = { c: [] };
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "-c" || a === "--ctx") opt.c.push(argv[++i] ?? "");
  else if (a === "--json" || a === "-h" || a === "--help") opt[a.replace(/^-+/, "")] = true;
  else if (a.startsWith("--")) { const [k, v] = a.slice(2).split(/=(.*)/s); opt[k] = v ?? argv[++i]; }
  else if (a === "-p" || a === "-e") opt[a === "-p" ? "project" : "env"] = argv[++i];
  else pos.push(a);
}
const env = process.env, URL_ = (env.VALL_FLAGS_URL ?? "https://flags.vall.fyi").replace(/\/+$/, "");
const token = env.VALL_FLAGS_TOKEN ?? env.VALL_FLAGS_KEY, project = opt.project ?? env.VALL_FLAGS_PROJECT, envName = opt.env ?? env.VALL_FLAGS_ENV ?? "prod";
const die = (m, code = 1) => { console.error(m); process.exit(code); };
const [cmd, key, val] = pos;
if (!cmd || opt.h || opt.help) die(HELP, cmd ? 0 : 1);
if (!token) die("Set VALL_FLAGS_TOKEN to a key from https://flags.vall.fyi/tokens (or an Env token).");
const needProject = () => project || die("Say which project: --project <slug> or VALL_FLAGS_PROJECT.");
const enc = encodeURIComponent;

async function api(method, path, body) {
  const r = await fetch(`${URL_}/api/v1${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const j = await r.json().catch(() => null);
  if (!r.ok) die(`${r.status}: ${j?.error?.message ?? j?.error ?? r.statusText}${j?.error?.details?.upgradeUrl ? ` (${j.error.details.upgradeUrl})` : ""}`);
  return j;
}
const out = (x, text) => console.log(opt.json ? JSON.stringify(x, null, 2) : text());
const state = (e) => !e.enabled ? "off" : ["on", e.rollout < 100 ? `${e.rollout}%` : "", e.rules.length ? `${e.rules.length} rule${e.rules.length > 1 ? "s" : ""}` : ""].filter(Boolean).join(" · ");
const pad = (rows) => { const w = rows[0].map((_, i) => Math.max(...rows.map((r) => String(r[i]).length))); return rows.map((r) => r.map((c, i) => String(c).padEnd(w[i])).join("  ").trimEnd()).join("\n"); };
/** A typed value from the command line: on/off/true/false, numbers and JSON parse; anything else is text. */
const parse = (s, type) => {
  if (type === "string") return s;
  if (type === "boolean") return s === "on" || s === "true";
  if (type === "number") { const n = Number(s); if (!Number.isFinite(n)) die(`${s} is not a number.`); return n; }
  try { return JSON.parse(s); } catch { return type === "json" ? die(`${s} is not valid JSON.`) : s; }
};
const flagType = async (k) => (await api("GET", `/projects/${enc(needProject())}/flags/${enc(k)}`)).type;
const num = (s, what) => { const n = Number(s); if (!Number.isInteger(n)) die(`${what} must be a whole number.`); return n; };

switch (cmd) {
  case "projects": {
    const r = await api("GET", "/projects");
    out(r.data, () => r.data.length ? pad([["PROJECT", "FLAGS", "ENVIRONMENTS"], ...r.data.map((p) => [p.slug, p.flags, p.environments.map((e) => p.protected.includes(e) ? `${e}*` : e).join(", ")])]) : "No projects: create one in Env.");
    break;
  }
  case "list": {
    const r = await api("GET", `/projects/${enc(needProject())}/flags`);
    const envs = r.data[0] ? Object.keys(r.data[0].environments) : [];
    out(r.data, () => r.data.length ? pad([["FLAG", "TYPE", ...envs.map((e) => e.toUpperCase())], ...r.data.map((f) => [f.key, f.type, ...envs.map((e) => state(f.environments[e]))])]) : `No flags in ${project}.`);
    break;
  }
  case "get": {
    if (!key) die("vall-flags get <key>");
    const f = await api("GET", `/projects/${enc(needProject())}/flags/${enc(key)}`);
    out(f, () => [`${f.key} (${f.type}) default ${JSON.stringify(f.default)}${f.description ? ` · ${f.description}` : ""}`,
      ...Object.entries(f.environments).map(([e, x]) => `  ${e}: ${state(x)}${f.type !== "boolean" ? ` value ${JSON.stringify(x.value)}` : ""}${x.rolloutBy !== "userId" ? ` by ${x.rolloutBy}` : ""}`)].join("\n"));
    break;
  }
  case "create": {
    if (!key) die("vall-flags create <key> [--type t] [--default v]");
    const type = opt.type ?? "boolean";
    const f = await api("POST", `/projects/${enc(needProject())}/flags`, { key, type, description: opt.description, default: opt.default === undefined ? undefined : parse(opt.default, type) });
    out(f, () => `${f.key} created (${f.type}), off in every environment.`);
    break;
  }
  case "set": {
    if (!key || (val === undefined && opt.rollout === undefined && opt["rollout-by"] === undefined)) die("vall-flags set <key> on|off|<value> [--rollout N] [--env e]");
    const body = { note: opt.note };
    if (val === "on" || val === "off") body.enabled = val === "on";
    else if (val !== undefined) body.value = parse(val, await flagType(key));
    if (opt.rollout !== undefined) body.rollout = num(opt.rollout, "--rollout");
    if (opt["rollout-by"] !== undefined) body.rolloutBy = opt["rollout-by"];
    const r = await api("PATCH", `/projects/${enc(needProject())}/flags/${enc(key)}/envs/${enc(envName)}`, body);
    out(r, () => `${key} in ${envName}: ${state(r)}${val !== undefined && val !== "on" && val !== "off" ? ` value ${JSON.stringify(r.value)}` : ""}`);
    break;
  }
  case "eval": {
    const ctx = opt.context ? JSON.parse(opt.context) : {};
    for (const kv of opt.c) { const [k, v] = kv.split(/=(.*)/s); ctx[k] = v ?? ""; }
    const r = await api("POST", `/evaluate/${enc(needProject())}/${enc(envName)}`, { context: ctx, ...(key ? { flags: [key] } : {}) });
    out(r.flags, () => key ? JSON.stringify(r.flags[key].value) : pad([["FLAG", "VALUE", "REASON"], ...Object.entries(r.flags).map(([k, x]) => [k, JSON.stringify(x.value), x.reason])]));
    break;
  }
  case "stale": {
    const r = await api("GET", `/projects/${enc(needProject())}/stale?days=${num(opt.days ?? 30, "--days")}`);
    out(r.data, () => r.data.length ? r.data.map((f) => `${f.key}: ${f.reason}\n  ${f.hint}`).join("\n") : "Nothing stale.");
    break;
  }
  case "schedule": {
    if (!key || val === undefined || !opt.at) die("vall-flags schedule <key> on|off|<value> --at <ISO time> [--env e]");
    const body = { environment: envName, runAt: opt.at, note: opt.note };
    if (val === "on" || val === "off") body.enabled = val === "on"; else body.value = parse(val, await flagType(key));
    const r = await api("POST", `/projects/${enc(needProject())}/flags/${enc(key)}/schedules`, body);
    out(r, () => `Scheduled for ${new Date(r.runAt).toISOString()} (${r.id}).`);
    break;
  }
  default: die(`Unknown command ${cmd}.\n\n${HELP}`);
}
