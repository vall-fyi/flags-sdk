// Relay (src/relay.js): serves a project's snapshot to the SDKs and forwards their events (bun test test/relay.test.ts).
import { expect, test } from "bun:test";
import { createRelay } from "../relay.js";
import { createFlags } from "../index.js";
import V from "../../testdata/vectors.json";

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
