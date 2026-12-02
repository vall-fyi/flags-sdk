// vAll Flags: local evaluation client (npm: @vall.fyi/flags). Served at https://flags.vall.fyi/sdk.js and as a package at
// https://flags.vall.fyi/sdk/vall-flags.tgz; no dependencies.
//
//   import { createFlags } from "@vall.fyi/flags";            // or "./flags.js" when you copied sdk.js
//   const flags = await createFlags({ key: process.env.VALL_FLAGS_KEY, project: "shop", env: "prod" });
//   if (flags.bool("new-checkout", { userId: user.id, plan: user.plan })) { … }
//   const days = flags.number("trial-days", { userId: user.id }, 14);
//
// It downloads the environment's ruleset once, then listens for changes (server-sent events, so a change is live within
// a second or two) and also polls every 30 s (ETag, unchanged = 304). Every check is evaluated in memory: a flag check
// never makes a network call, and context attributes never leave your process. If Flags is unreachable it keeps serving
// the last ruleset (and your fallbacks before the first one arrives). The key is a vk_live_ API key (a Flags SDK key or an
// Env token): keep it on the server. Same logic as the server's POST /api/v1/evaluate and the Go and Python SDKs.

/** Stable bucket 0–99 for a flag key + an id (FNV-1a, 32 bit, over UTF-16 code units). */
export function bucket(key, id) {
  let h = 0x811c9dc5;
  const s = key + ":" + id;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0) % 100;
}

/** Condition operators. `values` is a list of strings; the attribute is compared as a string; a missing one never matches. */
export const OPS = {
  in: (a, v) => v.includes(a),
  not_in: (a, v) => !v.includes(a),
  contains: (a, v) => v.some((x) => a.includes(x)),
  starts_with: (a, v) => v.some((x) => a.startsWith(x)),
  ends_with: (a, v) => v.some((x) => a.endsWith(x)),
  gt: (a, v) => a !== "" && !isNaN(+a) && +a > +v[0],
  lt: (a, v) => a !== "" && !isNaN(+a) && +a < +v[0],
};
const match = (c, ctx) => { const a = ctx[c.attr]; return a != null && !!OPS[c.op]?.(String(a), c.values); };

/**
 * Evaluate one flag of a ruleset: off → default; the first rule whose conditions all match → its value; else the rollout
 * percentage of ids (ctx[rolloutBy], default userId) → value, the rest → default.
 */
export function evaluate(f, ctx = {}) {
  if (!f) return { value: undefined, reason: "missing" };
  if (!f.on) return { value: f.default, reason: "off" };
  for (let i = 0; i < f.rules.length; i++) {
    const r = f.rules[i];
    if ((r.conditions ?? [r]).every((c) => match(c, ctx))) return { value: r.serve, reason: "rule", rule: i };
  }
  if (f.rollout >= 100) return { value: f.value, reason: "on" };
  const id = ctx[f.rolloutBy || "userId"];
  return id != null && id !== "" && bucket(f.key, String(id)) < f.rollout
    ? { value: f.value, reason: "rollout_in" } : { value: f.default, reason: "rollout_out" };
}

export async function createFlags({ key, project, env, url = "https://flags.vall.fyi", refreshMs = 30000, stream = true }) {
  let rules = { flags: {} }, etag = "", closed = false, ctl = null;
  const path = `${encodeURIComponent(project)}/${encodeURIComponent(env)}`, auth = { authorization: `Bearer ${key}` };
  async function refresh() {
    try {
      const r = await fetch(`${url}/api/v1/rulesets/${path}`, { headers: { ...auth, ...(etag ? { "if-none-match": etag } : {}) } });
      if (r.status === 200) { rules = await r.json(); etag = r.headers.get("etag") || ""; }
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
  await refresh();
  const timer = setInterval(refresh, refreshMs);
  timer.unref?.();
  if (stream) listen();
  const get = (k, ctx, fallback, type) => {
    const v = evaluate(rules.flags[k], ctx).value;
    return v === undefined || (type && typeof v !== type) ? fallback : v;
  };
  return {
    bool: (k, ctx = {}, fallback = false) => get(k, ctx, fallback, "boolean"),
    string: (k, ctx = {}, fallback = "") => get(k, ctx, fallback, "string"),
    number: (k, ctx = {}, fallback = 0) => get(k, ctx, fallback, "number"),
    json: (k, ctx = {}, fallback = null) => get(k, ctx, fallback),
    evaluate: (k, ctx = {}) => evaluate(rules.flags[k], ctx),
    refresh,
    close: () => { closed = true; clearInterval(timer); ctl?.abort(); },
    get ruleset() { return rules; },
  };
}
