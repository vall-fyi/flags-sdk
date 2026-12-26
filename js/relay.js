// vAll Flags relay: serve one project's flags from your own network (https://flags.vall.fyi/sdk/relay.js, Node 18+ or Bun,
// no dependencies). It keeps the project's snapshot (GET /api/v1/snapshots/<project>, every environment you may read) in
// memory, refreshed on push and every 10 s (ETag), and answers the SDKs the way flags.vall.fyi does:
//   GET /api/v1/rulesets/<project>/<env>, GET /api/v1/snapshots/<project>, GET /api/v1/stream/<project>/<env> (SSE),
//   POST /api/v1/events/<project>/<env> (forwarded), GET /healthz.
// SDKs point `url` at the relay (JS: createFlags({ url: "http://flags-relay:8030", … })). If flags.vall.fyi is unreachable
// the relay keeps serving the last snapshot. Clients must send the relay key (default: the same key the relay uses).
//
//   VALL_FLAGS_API_KEY=vk_live_… VALL_FLAGS_PROJECT=shop node relay.js          # PORT (8030), VALL_FLAGS_URL, RELAY_KEY
//   import { createRelay } from "./relay.js"; const relay = await createRelay({ key, project, port: 8030 });
import { createServer } from "node:http";

export async function createRelay({ key, project, url = "https://flags.vall.fyi", port = 8030, host = "0.0.0.0", clientKey = key, refreshMs = 10000, stream = true, timeoutMs = 10_000 }) {
  let snap = null, etag = "", closed = false, ctl = null, running = null;
  const subs = new Set(), auth = { authorization: `Bearer ${key}` }, P = encodeURIComponent(project);
  async function refresh() {
    if (running) return running;
    running = (async () => {
      try {
        const r = await fetch(`${url}/api/v1/snapshots/${P}`, { headers: { ...auth, ...(etag ? { "if-none-match": etag } : {}) }, signal: AbortSignal.timeout(timeoutMs) });
        if (r.status === 200) {
          const next = await r.json(), changed = !snap || next.version !== snap.version;
          snap = next; etag = r.headers.get("etag") || "";
          if (changed) for (const s of subs) s.write("event: changed\ndata: 1\n\n");
        } else if (r.status !== 304) console.warn(`flags relay: snapshot returned ${r.status}, keeping the last one`);
      } catch (e) { console.warn("flags relay: snapshot fetch failed, keeping the last one:", e?.message ?? e); }
      finally { running = null; }
    })();
    return running;
  }
  // Pushes: the stream of any one environment says "changed" for the whole project.
  async function listen() {
    while (!closed) {
      const env = snap && Object.keys(snap.envs)[0];
      if (env) try {
        ctl = new AbortController();
        const r = await fetch(`${url}/api/v1/stream/${P}/${encodeURIComponent(env)}`, { headers: { ...auth, accept: "text/event-stream" }, signal: ctl.signal });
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

  const send = (res, status, body, headers = {}) => { res.writeHead(status, { "content-type": "application/json", ...headers }); res.end(body == null ? undefined : JSON.stringify(body)); };
  const cached = (req, res, doc) => {
    const tag = `"${snap.version}"`;
    if ((req.headers["if-none-match"] || "").replace(/^W\//, "") === tag) return send(res, 304, null, { etag: tag });
    send(res, 200, doc, { etag: tag, "cache-control": "private, no-cache" });
  };
  // An odd address or a client that hangs up half-way ends that request, not the relay.
  const server = createServer((req, res) => { answer(req, res).catch(() => { if (res.headersSent) res.destroy(); else send(res, 400, { error: { code: "bad_request", message: "Unreadable request." } }); }); });
  async function answer(req, res) {
    const path = req.url.split("?")[0].replace(/^https?:\/\/[^/]*/i, ""); // some proxies send the whole address
    if (path === "/healthz") return send(res, snap ? 200 : 503, { ok: !!snap, version: snap?.version ?? null });
    if (clientKey && req.headers.authorization !== `Bearer ${clientKey}`) return send(res, 401, { error: { code: "unauthorized", message: "Send the relay key as a Bearer token." } });
    const m = /^\/api\/v1\/(rulesets|stream|events|snapshots)\/([^/]+)(?:\/([^/]+))?$/.exec(path);
    if (!m || decodeURIComponent(m[2]) !== project) return send(res, 404, { error: { code: "not_found", message: `This relay serves project ${project}.` } });
    const kind = m[1], env = m[3] && decodeURIComponent(m[3]);
    if (!snap) return send(res, 503, { error: { code: "unavailable", message: "No snapshot yet." } });
    if (kind === "snapshots" && !env && req.method === "GET") return cached(req, res, snap);
    if (!env || !snap.envs[env]) return send(res, 404, { error: { code: "not_found", message: "No such environment." } });
    if (kind === "rulesets" && req.method === "GET") return cached(req, res, snap.envs[env]);
    if (kind === "stream" && req.method === "GET") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      res.write("event: ready\ndata: 1\n\n");
      subs.add(res);
      const ping = setInterval(() => res.write("event: ping\ndata: 1\n\n"), 20000);
      req.on("close", () => { clearInterval(ping); subs.delete(res); });
      return;
    }
    if (kind === "events" && req.method === "POST") {
      const chunks = [];
      for await (const c of req) { chunks.push(c); if (chunks.reduce((n, x) => n + x.length, 0) > 1_000_000) return send(res, 413, null); }
      try {
        const r = await fetch(`${url}/api/v1/events/${P}/${encodeURIComponent(env)}`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: Buffer.concat(chunks), signal: AbortSignal.timeout(timeoutMs) });
        return send(res, r.status, await r.json().catch(() => null));
      } catch { return send(res, 502, { error: { code: "upstream", message: "Flags is unreachable; events not sent." } }); }
    }
    send(res, 405, null);
  }
  await new Promise((ok) => server.listen(port, host, ok));
  return {
    port: server.address().port,
    get snapshot() { return snap; },
    refresh,
    close: async () => { closed = true; clearInterval(timer); ctl?.abort(); for (const s of subs) s.end(); await new Promise((ok) => server.close(ok)); },
  };
}

if (typeof process !== "undefined" && process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const e = process.env;
  if (!e.VALL_FLAGS_API_KEY || !e.VALL_FLAGS_PROJECT) { console.error("Set VALL_FLAGS_API_KEY and VALL_FLAGS_PROJECT."); process.exit(1); }
  const r = await createRelay({ key: e.VALL_FLAGS_API_KEY, project: e.VALL_FLAGS_PROJECT, url: e.VALL_FLAGS_URL || undefined, port: +(e.PORT || 8030), clientKey: e.RELAY_KEY || e.VALL_FLAGS_API_KEY });
  console.log(`flags relay: project ${e.VALL_FLAGS_PROJECT} on :${r.port}`);
}
