// Evaluation self-check (bun test test/client.test.ts). test/vectors.json is shared with the Go and Python SDK tests.
import { expect, test } from "bun:test";
import { bucket, createFlags, evaluate, evaluateIn, normalize, OPS, staticFlags } from "../index.js";
import V from "../../testdata/vectors.json";

test("shared vectors: rules (AND), operators, types, rollout by attribute, splits, prerequisites, missing", () => {
  for (const c of V.cases) expect(evaluate((V.flags as any)[c.flag], c.ctx, V.flags as any)).toEqual(c.expect as any);
  for (const b of V.buckets) expect(bucket(b.key, b.id)).toBe(b.expect);
});

test("v1 single-condition rules still evaluate", () => {
  const f = { key: "k", on: true, value: true, default: false, rollout: 0, rules: [{ conditions: [{ attr: "plan", op: "in", values: ["pro"] }], serve: true }] };
  expect(evaluate(f, { plan: "pro" }).reason).toBe("rule");
});

test("rollout is stable and close to the percentage", () => {
  const f = { ...(V.flags as any)["new-checkout"], rules: [] };
  expect(bucket("a", "u1")).toBe(bucket("a", "u1"));
  let n = 0;
  for (let i = 0; i < 10000; i++) if (evaluate(f, { userId: `user-${i}` }).value) n++;
  expect(n).toBeGreaterThan(850);
  expect(n).toBeLessThan(1150);
  n = 0;
  for (let i = 0; i < V.rollout.n; i++) if (evaluate(f, { userId: `user-${i}` }).value) n++;
  expect(n).toBe(V.rollout.expect);
});

test("overlapping refreshes: the newest ruleset lands last", async () => {
  const real = globalThis.fetch;
  let n = 0;
  // 1st fetch (initial) fast; 2nd slow with an old ruleset; 3rd fast with the new one. Without one-at-a-time the old one wins.
  globalThis.fetch = (async () => {
    const i = ++n;
    if (i === 2) await Bun.sleep(80);
    return new Response(JSON.stringify({ flags: { x: { key: "x", on: true, rollout: 100, value: i === 2 ? "old" : i === 1 ? "init" : "new", default: "off", rules: [] } } }), { status: 200 });
  }) as any;
  try {
    const f = await createFlags({ key: "k", project: "p", env: "e", stream: false, refreshMs: 1e9 });
    await Promise.all([f.refresh(), f.refresh(), f.refresh()]);
    expect(n).toBe(3); // the 2nd and 3rd calls collapse into one more fetch after the running one
    expect(f.string("x", {}, "?")).toBe("new");
    f.close();
  } finally { globalThis.fetch = real; }
});

test("shared vectors: multi-context normalize, holdouts and nested contexts over a whole ruleset", () => {
  for (const c of V.contexts) expect(normalize(c.ctx as any)).toEqual(c.expect as any);
  for (const c of V.rulesets.cases) expect(evaluateIn(V.rulesets.ruleset as any, c.flag, c.ctx as any)).toEqual(c.expect as any);
});

test("snapshot, holdout events, exposures and evaluation summaries", async () => {
  const real = globalThis.fetch;
  const posts: any[] = [], urls: string[] = [];
  globalThis.fetch = (async (u: string, o: any) => {
    urls.push(u);
    if (o?.method === "POST") { posts.push(...JSON.parse(o.body).events); return new Response("{}", { status: 202 }); }
    return new Response(JSON.stringify({ project: "p", version: "v1", envs: { prod: V.rulesets.ruleset, dev: { flags: {} } } }), { status: 200, headers: { etag: '"v1"' } });
  }) as any;
  try {
    const f = await createFlags({ key: "k", project: "p", env: "prod", stream: false, refreshMs: 1e9, snapshot: true });
    expect(urls[0]).toBe("https://flags.vall.fyi/api/v1/snapshots/p");
    const held = V.rulesets.cases.find((c) => c.flag === "exp-copy" && c.expect.reason === "holdout")!;
    const inExp = V.rulesets.cases.find((c) => c.flag === "exp-copy" && c.expect.reason === "split")!;
    for (let i = 0; i < 3; i++) { f.string("exp-copy", held.ctx as any); f.string("exp-copy", inExp.ctx as any); }
    expect(f.string("exp-copy", held.ctx as any)).toBe("a");
    f.bool("org-plan", { organization: { plan: "team" } });
    f.track("signup", { user: { key: "u5" } });
    await f.flush();
    const by = (t: string) => posts.filter((p) => p.type === t);
    expect(by("holdout").map((p) => p.userId)).toEqual([(held.ctx as any).user.key]); // once per person
    expect(by("exposure").map((p) => [p.flag, p.userId, p.value])).toEqual([["exp-copy", (inExp.ctx as any).user.key, inExp.expect.value]]);
    expect(by("track")[0]).toMatchObject({ event: "signup", userId: "u5" });
    const sum = Object.fromEntries(by("summary").map((p) => [`${p.flag}=${JSON.stringify(p.value)}`, p.n]));
    expect(sum).toEqual({ 'exp-copy="a"': inExp.expect.value === "a" ? 7 : 4, ...(inExp.expect.value === "a" ? {} : { 'exp-copy="b"': 3 }), "org-plan=true": 1 });
    await f.close();
  } finally { globalThis.fetch = real; }
});

test("staticFlags evaluates a snapshot without any network", () => {
  const s = staticFlags({ project: "p", version: "1", generatedAt: "", envs: { prod: V.rulesets.ruleset as any } }, "prod");
  expect(s.bool("org-plan", { organization: { key: "o9", plan: "team" } })).toBe(true);
  expect(s.string("nope", {}, "fb")).toBe("fb");
  expect(staticFlags(V.rulesets.ruleset as any).evaluate("missing").reason).toBe("missing");
});
test("gt/lt: a long run of digits doesn't hold the app, and the number grammar is the same as before", () => {
  const t = performance.now(); expect(OPS.gt("0".repeat(200_000) + "x", ["5"])).toBe(false); expect(performance.now() - t).toBeLessThan(200);
  const old = /^[ \t\n\r]*[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?[ \t\n\r]*$/, of = "01.e+- x";
  for (let i = 0; i < 50_000; i++) {
    const s = Array.from({ length: 1 + Math.floor(Math.random() * 7) }, () => of[Math.floor(Math.random() * of.length)]).join("");
    if (OPS.gt(s, ["-1e999"]) || OPS.lt(s, ["1e999"])) { if (!old.test(s)) throw new Error(JSON.stringify(s)); } else if (old.test(s)) throw new Error(JSON.stringify(s));
  }
});

test("events wait while Flags is away and arrive once; a refused key doesn't try forever", async () => {
  const real = globalThis.fetch, got: any[] = [];
  let status = 503, tries = 0;
  globalThis.fetch = (async (_: string, o: any) => {
    if (o?.method !== "POST") return Response.json({ flags: { x: { key: "x", on: true, rollout: 100, value: true, default: false, rules: [] } } });
    tries++;
    if (!status) throw new Error("unreachable");
    if (status === 202) got.push(...JSON.parse(o.body).events);
    return new Response("{}", { status });
  }) as any;
  try {
    const f = await createFlags({ key: "k", project: "p", env: "e", stream: false, refreshMs: 1e9 });
    for (let i = 0; i < 700; i++) { f.bool("x"); f.track("signup", { userId: `u${i}` }); }
    await f.flush(); const before = tries;
    for (let i = 700; i < 1200; i++) { f.bool("x"); f.track("signup", { userId: `u${i}` }); }
    await Bun.sleep(5); expect(tries).toBe(before); // away: not one try per event
    status = 0; await f.flush(); expect(got).toEqual([]);
    status = 202; await f.flush();
    const goals = got.filter((e) => e.type === "track").map((e) => e.userId);
    expect(goals).toEqual(Array.from({ length: 1200 }, (_, i) => `u${i}`));
    expect(got.filter((e) => e.type === "summary").reduce((n, e) => n + e.n, 0)).toBe(1200);
    status = 401; f.track("signup", { userId: "gone" }); await f.flush();
    status = 202; await f.flush(); expect(got.some((e) => e.userId === "gone")).toBe(false);
    for (let i = 0; i < 1300; i++) f.track("late", { userId: `l${i}` });
    await f.close(); expect(got.filter((e) => e.event === "late").length).toBe(1300); // all of them, not the first 500
  } finally { globalThis.fetch = real; }
});
