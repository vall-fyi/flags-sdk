// Evaluation self-check (cd js && bun test). ../testdata/vectors.json is shared with the Go and Python SDK tests.
import { expect, test } from "bun:test";
import { bucket, evaluate } from "../index.js";
import V from "../../testdata/vectors.json";

test("shared vectors: rules (AND), operators, types, rollout by attribute, missing", () => {
  for (const c of V.cases) expect(evaluate((V.flags as any)[c.flag], c.ctx)).toEqual(c.expect as any);
  for (const b of V.buckets) expect(bucket(b.key, b.id)).toBe(b.expect);
});

test("v1 single-condition rules still evaluate", () => {
  const f = { key: "k", on: true, value: true, default: false, rollout: 0, rules: [{ attr: "plan", op: "in", values: ["pro"], serve: true }] };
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
