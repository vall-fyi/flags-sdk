// Relay (src/relay.js): serves a project's snapshot to the SDKs and forwards their events (bun test test/relay.test.ts).
import { expect, test, setDefaultTimeout } from "bun:test";
import { createRelay } from "../relay.js";
import { createFlags } from "../index.js";
import V from "../../testdata/vectors.json";
setDefaultTimeout(30_000); // a busy machine is slow, not wrong

test("relay serves rulesets with ETags, pushes changes, forwards events, needs the key", async () => {
  let version = "1", events: any[] = [];
  const rs = () => ({ ...V.rulesets.ruleset, flags: { ...V.rulesets.ruleset.flags, v: { key: "v", type: "string", on: true, value: version, default: "0", rollout: 100, rules: [] } } });
  const up = Bun.serve({ port: 0, async fetch(req) {
    if (req.headers.get("authorization") !== "Bearer up-key") return new Response("no", { status: 401 });
    const u = new URL(req.url);
    if (u.pathname === "/api/v1/snapshots/shop") return Response.json({ project: "shop", version, envs: { prod: rs(), dev: { flags: {} } } }, { headers: { etag: `"${version}"` } });
    if (u.pathname === "/api/v1/events/shop/prod") { events.push(...(await req.json()).events); return Response.json({ accepted: 1 }, { status: 202 }); }
    return new Response("nope", { status: 404 });
  } });
  const relay = await createRelay({ key: "up-key", project: "shop", url: `http://127.0.0.1:${up.port}`, port: 0, host: "127.0.0.1", stream: false, refreshMs: 1e9 });
  const R = `http://127.0.0.1:${relay.port}`;
  try {
    expect((await fetch(`${R}/api/v1/rulesets/shop/prod`)).status).toBe(401);
    const a = await fetch(`${R}/api/v1/rulesets/shop/prod`, { headers: { authorization: "Bearer up-key" } });
    expect(a.status).toBe(200);
    expect((await a.json()).flags.v.value).toBe("1");
    expect((await fetch(`${R}/api/v1/rulesets/shop/prod`, { headers: { authorization: "Bearer up-key", "if-none-match": a.headers.get("etag")! } })).status).toBe(304);
    expect((await fetch(`${R}/api/v1/rulesets/shop/nope`, { headers: { authorization: "Bearer up-key" } })).status).toBe(404);
    expect((await fetch(`${R}/healthz`)).status).toBe(200);

    const f = await createFlags({ key: "up-key", project: "shop", env: "prod", url: R, refreshMs: 1e9 });
    expect(f.string("v", {})).toBe("1");
    expect(f.bool("org-plan", { organization: { plan: "team" } })).toBe(true);
    await Bun.sleep(50); // the SDK's stream connects to the relay
    version = "2";
    await relay.refresh(); // the relay sees a new version → "changed" to its streams → the SDK refetches
    for (let i = 0; i < 50 && f.string("v", {}) !== "2"; i++) await Bun.sleep(20);
    expect(f.string("v", {})).toBe("2");
    await f.close();
    expect(events.some((e) => e.type === "summary" && e.flag === "v")).toBe(true);
  } finally { await relay.close(); up.stop(true); }
});

test("an odd address or a client that hangs up ends that request, not the relay", async () => {
  // Its own process: what used to happen is that it ended.
  const { connect } = await import("node:net");
  const up = Bun.serve({ port: 0, fetch: () => Response.json({ version: 1, envs: { prod: { flags: {} } } }) });
  const p = Bun.spawn(["node", "--input-type=module", "-e", `import { createRelay } from ${JSON.stringify(new URL("../relay.js", import.meta.url).href)};
    const r = await createRelay({ key: "k", project: "p", url: "http://127.0.0.1:${up.port}", port: 0, host: "127.0.0.1", stream: false }); console.log(r.port);`], { stdout: "pipe", stderr: "ignore" });
  try {
    const port = +new TextDecoder().decode((await p.stdout.getReader().read()).value);
    const raw = (s: string) => new Promise<string>((done) => {
      const c = connect(port, "127.0.0.1", () => c.write(s)); let got = "";
      c.on("data", (d) => { got = String(d).split("\r\n")[0]!; c.destroy(); }); c.on("error", () => {}); c.on("close", () => done(got)); setTimeout(() => c.destroy(), 300);
    });
    expect(await raw("GET // HTTP/1.1\r\nHost: x\r\n\r\n")).toContain(" 401 ");
    expect(await raw(`GET http://x/healthz HTTP/1.1\r\nHost: x\r\n\r\n`)).toMatch(/ (200|503) /); // the whole address, as some proxies send it
    expect(await raw("GET /api/v1/rulesets/%zz/prod HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer k\r\n\r\n")).toContain(" 400 ");
    await raw('POST /api/v1/events/p/prod HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer k\r\nContent-Length: 500\r\n\r\n{"ev');
    await Bun.sleep(100);
    expect((await fetch(`http://127.0.0.1:${port}/healthz`)).status).toBe(200);
  } finally { p.kill(); up.stop(true); }
});

test("a server that never answers holds nobody up: the start goes on, and the next refresh gets through", async () => {
  let hang = true;
  const up = Bun.serve({ port: 0, fetch: () => hang ? new Promise<Response>(() => {}) : Response.json({ version: 1, envs: { prod: V.rulesets.ruleset }, flags: V.rulesets.ruleset.flags }) });
  const url = `http://127.0.0.1:${up.port}`, late = Bun.sleep(3000).then(() => { throw new Error("still waiting"); });
  try {
    const f: any = await Promise.race([createFlags({ key: "k", project: "p", env: "prod", url, stream: false, events: false, refreshMs: 1e9, timeoutMs: 100 } as any), late]);
    expect(f.bool("org-plan", {}, true)).toBe(true); // the fallback
    const relay: any = await Promise.race([createRelay({ key: "k", project: "p", url, port: 0, host: "127.0.0.1", stream: false, refreshMs: 1e9, timeoutMs: 100 } as any), late]);
    hang = false;
    await f.refresh(); await relay.refresh();
    expect(f.bool("org-plan", { organization: { plan: "team" } })).toBe(true);
    expect(relay.snapshot?.version).toBe(1);
    await relay.close(); await f.close();
  } finally { late.catch(() => {}); up.stop(true); }
});
