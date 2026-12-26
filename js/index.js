// vAll Flags: local evaluation client (npm: @vall.fyi/flags). Served at https://flags.vall.fyi/sdk.js and as a package at
// https://flags.vall.fyi/sdk/vall-flags.tgz; no dependencies.
//
//   import { createFlags } from "@vall.fyi/flags";            // or "./flags.js" when you copied sdk.js
//   const flags = await createFlags({ key: process.env.VALL_FLAGS_API_KEY, project: "shop", env: "prod" });
//   if (flags.bool("new-checkout", { userId: user.id, plan: user.plan })) { … }
//   const days = flags.number("trial-days", { userId: user.id }, 14);
//
// It downloads the environment's ruleset once, then listens for changes (server-sent events, so a change is live within
// a second or two) and also polls every 30 s (ETag, unchanged = 304). Every check is evaluated in memory: a flag check
// never makes a network call, and context attributes never leave your process. If Flags is unreachable it keeps serving
// the last ruleset (and your fallbacks before the first one arrives). The key is a vk_live_ API key (a Flags SDK key or an
// Env API key): keep it on the server. Same logic as the server's POST /api/v1/evaluate and the Go and Python SDKs.

/** Stable bucket 0–99 for a flag key + an id (FNV-1a, 32 bit, over UTF-16 code units). */
export function bucket(key, id) {
  let h = 0x811c9dc5;
  const s = key + ":" + id;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0) % 100;
}

/** Semantic version "1.2.3", "v1.2", "1.2.3-beta.1" (build metadata ignored) → [major, minor, patch, pre[]] or null. */
export function semver(s) {
  const m = /^v?(\d{1,9})(?:\.(\d{1,9}))?(?:\.(\d{1,9}))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(s.trim());
  return m ? [+m[1], +(m[2] || 0), +(m[3] || 0), m[4] ? m[4].split(".") : []] : null;
}
/** Numeric identifiers compare as whole numbers of any length (no float rounding): fewer digits first, then digit by digit. */
const numCmp = (a, b) => { a = a.replace(/^0+(?=\d)/, ""); b = b.replace(/^0+(?=\d)/, ""); return a.length !== b.length ? (a.length < b.length ? -1 : 1) : a === b ? 0 : a < b ? -1 : 1; };
/** -1, 0 or 1 by semver precedence: numbers, then a prerelease sorts before its release, identifiers by number/text. */
export function semverCmp(a, b) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  const x = a[3], y = b[3];
  if (!x.length || !y.length) return x.length === y.length ? 0 : x.length ? -1 : 1;
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const p = /^\d+$/.test(x[i]), q = /^\d+$/.test(y[i]);
    if (p && q) { const d = numCmp(x[i], y[i]); if (d) return d; }
    else if (p !== q) return p ? -1 : 1;
    else if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  }
  return x.length === y.length ? 0 : x.length < y.length ? -1 : 1;
}
const monthDays = (y, mo) => mo === 2 ? (y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0) ? 29 : 28) : [4, 6, 9, 11].includes(mo) ? 30 : 31;
/** A time: epoch milliseconds (digits) or ISO "2026-12-24", "2026-12-24T09:00", "…:30.5Z", "…+01:00" (no zone = UTC) → ms or null.
 *  Every field must be real: 2027-02-29, 24:00 or an offset past ±18:59 is null, never rolled over. */
export function when(s) {
  s = s.trim();
  if (/^\d{1,15}$/.test(s)) return +s;
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})?)?$/.exec(s);
  if (!m || +m[1] < 1000 || +m[2] < 1 || +m[2] > 12 || +m[3] < 1 || +m[3] > monthDays(+m[1], +m[2]) || +(m[4] || 0) > 23 || +(m[5] || 0) > 59 || +(m[6] || 0) > 59) return null;
  if (m[8] && m[8] !== "Z" && (+m[8].slice(1, 3) > 18 || +m[8].slice(4) > 59)) return null;
  const off = !m[8] || m[8] === "Z" ? 0 : (m[8][0] === "-" ? -1 : 1) * (+m[8].slice(1, 3) * 60 + +m[8].slice(4)) * 60000;
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0), +((m[7] || "0") + "00").slice(0, 3)) - off;
}
const RX = new Map();
/** Patterns are checked by the server (no lookaround or backreferences: same meaning in JS, Go RE2 and Python re). */
function rx(p) {
  let r = RX.get(p);
  if (r === undefined) { try { r = new RegExp(p); } catch { r = null; } if (RX.size > 500) RX.clear(); RX.set(p, r); }
  return r;
}
const sv = (a, v, f) => { const x = semver(a), y = v.length ? semver(v[0]) : null; return !!x && !!y && f(semverCmp(x, y)); };
const tm = (a, v, f) => { const x = when(a), y = v.length ? when(v[0]) : null; return x != null && y != null && f(x - y); };

/** Numbers in gt/lt (attribute and value): ASCII decimal with an optional sign, fraction and exponent, spaces around allowed.
 *  No hex, binary, underscores, Infinity or blank: the same grammar in every SDK. */
const NUM = /^[ \t\n\r]*[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?[ \t\n\r]*$/;
const num = (s) => (typeof s === "string" && NUM.test(s) ? +s : null);
/** An attribute as the string conditions compare: strings as they are, booleans "true"/"false", numbers as JavaScript writes
 *  them (18, 1.5, 1e-7). Anything else (arrays, objects, null) isn't a scalar and never matches, like a missing attribute. */
export const scalar = (a) => typeof a === "string" ? a : typeof a === "boolean" || (typeof a === "number" && isFinite(a)) ? String(a) : null;
/** Condition operators. `values` is a list of strings; the attribute is compared as a string; a missing one never matches.
 *  has_any: the attribute is a list (roles, tags) and one of its items is one of the values; a single value counts as a list of one. */
export const OPS = {
  in: (a, v) => v.includes(a),
  has_any: (a, v) => v.includes(a),
  not_in: (a, v) => !v.includes(a),
  contains: (a, v) => v.some((x) => a.includes(x)),
  starts_with: (a, v) => v.some((x) => a.startsWith(x)),
  ends_with: (a, v) => v.some((x) => a.endsWith(x)),
  gt: (a, v) => { const x = num(a), y = num(v[0]); return x !== null && y !== null && x > y; },
  lt: (a, v) => { const x = num(a), y = num(v[0]); return x !== null && y !== null && x < y; },
  matches: (a, v) => v.some((x) => !!rx(x)?.test(a)),
  semver_eq: (a, v) => { const x = semver(a); return !!x && v.some((y) => { const z = semver(y); return !!z && semverCmp(x, z) === 0; }); },
  semver_gt: (a, v) => sv(a, v, (d) => d > 0),
  semver_lt: (a, v) => sv(a, v, (d) => d < 0),
  before: (a, v) => tm(a, v, (d) => d < 0),
  after: (a, v) => tm(a, v, (d) => d > 0),
};
const match = (c, ctx) => {
  const f = OPS[c.op], x = ctx[c.attr];
  if (!f) return false;
  if (c.op === "has_any" && Array.isArray(x)) return x.some((e) => { const a = scalar(e); return a !== null && f(a, c.values); });
  const a = scalar(x); return a !== null && f(a, c.values);
};
/** Weighted split: [{ value, weight }] (whole percents, sum 100) → index by the bucket of ctx[by]; a missing id gets the first. */
function pick(split, key, ctx, by) {
  const id = scalar(ctx[by || "userId"]);
  if (!id) return 0;
  const b = bucket(key, id);
  for (let i = 0, n = 0; i < split.length; i++) if (b < (n += split[i].weight)) return i;
  return split.length - 1;
}

/**
 * Evaluate one flag of a ruleset (`flags` = the ruleset's flags, for prerequisites): off → default; a prerequisite flag
 * that is off or doesn't serve the required value → default; the first rule whose conditions all match → its value (or one
 * of its split's values); else the flag's split, or the rollout percentage of ids (ctx[rolloutBy], default userId) → value,
 * the rest → default. `held` (the context is in the environment's holdout, see evaluateIn) applies to this flag and to every
 * prerequisite: a flag in a running experiment that would count the person serves its control value instead.
 */
export function evaluate(f, ctx = {}, flags = {}, depth = 0, held = false) {
  const r = raw(f, ctx, flags, depth, held);
  return held && f?.exp && "control" in f && exposed(r) ? { value: f.control, reason: "holdout" } : r;
}
function raw(f, ctx, flags, depth, held) {
  if (!f) return { value: undefined, reason: "missing" };
  if (!f.on) return { value: f.default, reason: "off" };
  for (const p of f.prereqs || []) {
    const r = depth < 10 ? evaluate(flags[p.flag], ctx, flags, depth + 1, held) : { reason: "missing" };
    if (r.reason === "missing" || r.reason === "off" || r.reason === "prerequisite" || r.value !== p.value) return { value: f.default, reason: "prerequisite", prerequisite: p.flag };
  }
  for (let i = 0; i < f.rules.length; i++) {
    const r = f.rules[i];
    if (!r.conditions.every((c) => match(c, ctx))) continue;
    if (r.split?.length) { const j = pick(r.split, f.key, ctx, r.by || f.rolloutBy); return { value: r.split[j].value, reason: "rule", rule: i, split: j }; }
    return { value: r.serve, reason: "rule", rule: i };
  }
  if (f.split?.length) { const j = pick(f.split, f.key, ctx, f.rolloutBy); return { value: f.split[j].value, reason: "split", split: j }; }
  if (f.rollout >= 100) return { value: f.value, reason: "on" };
  const id = scalar(ctx[f.rolloutBy || "userId"]);
  return id && bucket(f.key, id) < f.rollout
    ? { value: f.value, reason: "rollout_in" } : { value: f.default, reason: "rollout_out" };
}

/** Experiments count people in a split or a rollout (fixed rules and targets don't). */
export const exposed = (r) => r.split !== undefined || r.reason === "rollout_in" || r.reason === "rollout_out";

const plain = (x) => !!x && typeof x === "object" && !Array.isArray(x);
/**
 * Multi-context: nested objects become dotted attributes, two levels deep ({ user: { key, plan }, organization: { plan } } →
 * user.key, user.plan, organization.plan); `user.key` (or a single { kind: "user", key } context) becomes userId. A flat
 * context passes through unchanged. On a clash a plain value wins over one from a nested object, then keys in sorted order.
 */
/** @returns {Record<string, any>} */
export function normalize(ctx) {
  if (!plain(ctx)) return {};
  const out = {};
  const walk = (o, pre, depth) => {
    const ks = Object.keys(o).sort();
    for (const k of ks) { const v = o[k]; if (!plain(v) && !(pre && k === "kind") && out[pre + k] === undefined) out[pre + k] = v; }
    if (depth < 2) for (const k of ks) if (plain(o[k])) walk(o[k], `${pre}${k}.`, depth + 1);
  };
  walk(ctx, "", 0);
  if (out.userId == null) {
    if (out["user.key"] != null) out.userId = out["user.key"];
    else if (ctx.kind === "user" && ctx.key != null) out.userId = ctx.key;
  }
  return out;
}
/** Is this (normalized) context in the environment's holdout? By userId, in its own bucket, so independent of every flag. */
export const heldOut = (h, ctx) => { const id = scalar(ctx.userId); return !!h && !!id && bucket(`holdout:${h.id}`, id) < h.percent; };
/**
 * Evaluate a flag of a whole ruleset ({ holdout?, flags }) for a context (flat or nested): normalize, evaluate, and keep a
 * held-out person out of experiments (a flag in a running experiment that would count them gets its control value instead,
 * and prerequisites see that control value too).
 */
export function evaluateIn(rs, key, input) {
  const ctx = normalize(input);
  return evaluate(rs?.flags?.[key], ctx, rs?.flags || {}, 0, heldOut(rs?.holdout, ctx));
}

/** A ruleset from a project snapshot (GET /api/v1/snapshots/<project>: { envs: { <env>: ruleset } }), or the ruleset itself. */
export const fromSnapshot = (doc, env) => doc?.envs ? doc.envs[env] || { flags: {} } : doc || { flags: {} };
/**
 * Flags without a connection, for edge runtimes (Workers, edge functions): evaluate a ruleset or snapshot you fetched or
 * cached yourself (e.g. the snapshot in a KV store). Nothing is sent anywhere.
 */
export function staticFlags(doc, env) {
  const rs = fromSnapshot(doc, env);
  const get = (k, ctx, fallback, type) => { const v = evaluateIn(rs, k, ctx).value; return v === undefined || (type && typeof v !== type) ? fallback : v; };
  return {
    bool: (k, ctx = {}, fallback = false) => get(k, ctx, fallback, "boolean"),
    string: (k, ctx = {}, fallback = "") => get(k, ctx, fallback, "string"),
    number: (k, ctx = {}, fallback = 0) => get(k, ctx, fallback, "number"),
    json: (k, ctx = {}, fallback = null) => get(k, ctx, fallback),
    evaluate: (k, ctx = {}) => evaluateIn(rs, k, ctx),
    ruleset: rs,
  };
}

/**
 * `snapshot: true` reads the project's snapshot (GET /api/v1/snapshots/<project>, every environment in one document) and
 * serves `env` from it: point `url` at a relay or an edge cache that serves that document (see relay.js). `summaries`
 * (default on) sends how often each flag served each value (counts only) with the other events every 5 s.
 */
export async function createFlags({ key, project, env, url = "https://flags.vall.fyi", refreshMs = 30000, stream = true, events = true, summaries = true, snapshot = false, timeoutMs = 10_000 }) {
  let rules = { flags: {} }, etag = "", closed = false, ctl = null;
  const path = `${encodeURIComponent(project)}/${encodeURIComponent(env)}`, auth = { authorization: `Bearer ${key}` };
  const source = snapshot ? `${url}/api/v1/snapshots/${encodeURIComponent(project)}` : `${url}/api/v1/rulesets/${path}`;
  // One fetch at a time: a poll and an SSE "changed" can overlap, and an older response landing last would win. A refresh
  // asked for while one runs fetches once more after it, so the newest ruleset always lands last.
  let running = null, again = false;
  function refresh() {
    if (running) { again = true; return running; }
    running = (async () => { try { do { again = false; await fetchOnce(); } while (again && !closed); } finally { running = null; } })();
    return running;
  }
  // An answer that never comes is given up after timeoutMs: it would hold up the start, and every later refresh behind it.
  async function fetchOnce() {
    try {
      const r = await fetch(source, { headers: { ...auth, ...(etag ? { "if-none-match": etag } : {}) }, signal: AbortSignal.timeout(timeoutMs) });
      if (r.status === 200) { rules = fromSnapshot(await r.json(), env); etag = r.headers.get("etag") || ""; }
      else if (r.status !== 304) console.warn(`flags: ruleset fetch returned ${r.status}, keeping the last one`);
    } catch (e) { console.warn("flags: ruleset fetch failed, keeping the last one:", e?.message ?? e); }
  }
  // Server-sent events: "changed" → refetch (ETag). Reconnects after 5 s; polling covers the gaps.
  async function listen() {
    while (!closed) {
      try {
        ctl = new AbortController();
        const r = await fetch(`${url}/api/v1/stream/${path}`, { headers: { ...auth, accept: "text/event-stream" }, signal: ctl.signal });
        if (!r.ok || !r.body) throw new Error(`stream returned ${r.status}`);
        const rd = r.body.getReader(), dec = new TextDecoder();
        let buf = "";
        for (;;) {
          const { value, done } = await rd.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          for (let i; (i = buf.indexOf("\n\n")) >= 0; buf = buf.slice(i + 2)) if (/^event: ?changed/m.test(buf.slice(0, i))) refresh();
        }
      } catch { /* closed or unreachable: retry */ }
      if (!closed) await new Promise((res) => { const t = setTimeout(res, 5000); t.unref?.(); });
    }
  }
  // Experiments: flags marked `exp` report which value a userId got (once per process per value), a person kept out by the
  // environment's holdout is reported once, and track() reports goals. Summaries: per flag and value, how many checks.
  // Sent in batches every 5 s (or at 100); only userIds, values and counts leave your process, never other attributes.
  // Flags away or busy (no answer, 429, 5xx): the batch goes back and is tried again with the next one, up to 10,000 events.
  let queue = [], sending = null, counts = new Map(), retry = false;
  const seen = new Set();
  const send = async () => {
    for (;;) {
      if (!retry) { // while Flags is away the counts keep adding up here
        for (const [k, n] of counts) { const i = k.indexOf("\u0000"); queue.push({ type: "summary", flag: k.slice(0, i), value: JSON.parse(k.slice(i + 1)), n }); }
        counts = new Map();
      }
      const batch = queue.splice(0, 500);
      if (!batch.length) return;
      let status = 0;
      try { status = (await fetch(`${url}/api/v1/events/${path}`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ events: batch }), signal: AbortSignal.timeout(timeoutMs) })).status; } catch { /* unreachable */ }
      retry = !status || status === 429 || status >= 500;
      if (retry) { queue.unshift(...batch); return; }
      if (status >= 400) console.warn(`flags: events returned ${status}`);
    }
  };
  const flush = async () => { while (sending) await sending; await (sending = send().finally(() => { sending = null; })); };
  const enqueue = (ev) => { if (!events || closed) return; if (queue.length < 10000) queue.push(ev); if (queue.length >= 100 && !retry && !sending) flush(); };
  const once = (s) => { if (seen.has(s)) return false; if (seen.size > 50000) seen.clear(); seen.add(s); return true; };
  const run = (k, raw) => {
    const rs = rules, f = rs.flags[k], ctx = normalize(raw), r = evaluateIn(rs, k, ctx), id = ctx.userId;
    if (summaries && events && !closed && f) {
      const c = `${k}\u0000${JSON.stringify(r.value ?? null)}`;
      if (counts.size < 5000 || counts.has(c)) counts.set(c, (counts.get(c) || 0) + 1);
    }
    if (r.reason === "holdout") { if (once(`\u0000holdout\u0000${id}`)) enqueue({ type: "holdout", userId: String(id), ts: Date.now() }); }
    else if (f?.exp && id != null && id !== "" && exposed(r) && once(`${k}\u0000${id}\u0000${JSON.stringify(r.value)}`))
      enqueue({ type: "exposure", flag: k, value: r.value, userId: String(id), ts: Date.now() });
    return r;
  };
  await refresh();
  const timer = setInterval(() => { refresh(); }, refreshMs);
  timer.unref?.();
  const etimer = setInterval(flush, 5000);
  etimer.unref?.();
  if (stream) listen();
  const get = (k, ctx, fallback, type) => {
    const v = run(k, ctx).value;
    return v === undefined || (type && typeof v !== type) ? fallback : v;
  };
  return {
    bool: (k, ctx = {}, fallback = false) => get(k, ctx, fallback, "boolean"),
    string: (k, ctx = {}, fallback = "") => get(k, ctx, fallback, "string"),
    number: (k, ctx = {}, fallback = 0) => get(k, ctx, fallback, "number"),
    json: (k, ctx = {}, fallback = null) => get(k, ctx, fallback),
    evaluate: (k, ctx = {}) => run(k, ctx),
    /** A goal reached by ctx.userId (e.g. "signup"), for experiments; value is optional (e.g. revenue). Nested contexts work too. */
    track: (event, raw = {}, value) => { const ctx = normalize(raw); if (ctx.userId != null && ctx.userId !== "") enqueue({ type: "track", event: String(event), userId: String(ctx.userId), ...(value != null ? { value: Number(value) } : {}), ts: Date.now() }); },
    flush,
    refresh,
    close: async () => { clearInterval(timer); clearInterval(etimer); ctl?.abort(); await flush(); closed = true; },
    get ruleset() { return rules; },
  };
}
