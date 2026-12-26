// Types for @vall.fyi/flags (index.js is https://flags.vall.fyi/sdk.js).
type Scalar = string | number | boolean | null | undefined;
/** Flat ({ userId, plan }) or multi-context ({ user: { key, plan }, organization: { key, plan } } → user.plan, organization.plan; user.key = userId). */
export type Context = { [attr: string]: Scalar | { [attr: string]: Scalar | { [attr: string]: Scalar } } };
export type Condition = { attr: string; op: "in" | "has_any" | "not_in" | "contains" | "starts_with" | "ends_with" | "gt" | "lt" | "matches" | "semver_eq" | "semver_gt" | "semver_lt" | "before" | "after"; values: string[] };
/** A weighted variation: whole percents; a split's weights add up to 100. */
export type Variation = { value: unknown; weight: number };
export type Flag = { key: string; type: "boolean" | "string" | "number" | "json"; on: boolean; value: unknown; default: unknown; rollout: number; rolloutBy?: string;
  split?: Variation[]; prereqs?: { flag: string; value: unknown }[];
  rules: { conditions: Condition[]; serve: unknown; split?: Variation[]; by?: string }[];
  /** A running experiment: the SDK reports exposures (userId + value). */ exp?: boolean;
  /** With a holdout running: the value held-out people get. */ control?: unknown };
/** holdout: a share of userIds kept out of every experiment in the environment (they get each flag's control). */
export type Ruleset = { project: string; env: string; holdout?: { id: string; percent: number }; flags: Record<string, Flag> };
/** GET /api/v1/snapshots/<project>: every environment's ruleset in one document (for a relay or an edge cache). */
export type Snapshot = { project: string; version: string; generatedAt: string; envs: Record<string, Ruleset> };
export type Result = { value: unknown; reason: "missing" | "off" | "prerequisite" | "rule" | "split" | "on" | "rollout_in" | "rollout_out" | "holdout"; rule?: number; split?: number; prerequisite?: string };
export function bucket(key: string, id: string): number;
export function evaluate(flag: Flag | undefined, ctx?: Context, flags?: Record<string, Flag>): Result;
export function exposed(r: Result): boolean;
/** Nested context → flat dotted attributes (user.key → userId). */
export function normalize(ctx: Context): Record<string, Scalar>;
/** Evaluate a flag of a whole ruleset: multi-context + holdout. */
export function evaluateIn(rs: Ruleset, key: string, ctx?: Context): Result;
export function fromSnapshot(doc: Snapshot | Ruleset, env: string): Ruleset;
type Checks = {
  bool(key: string, ctx?: Context, fallback?: boolean): boolean;
  string(key: string, ctx?: Context, fallback?: string): string;
  number(key: string, ctx?: Context, fallback?: number): number;
  json<T = unknown>(key: string, ctx?: Context, fallback?: T): T;
  evaluate(key: string, ctx?: Context): Result;
};
/** No connection (edge runtimes): evaluate a ruleset or snapshot you fetched or cached yourself. */
export function staticFlags(doc: Snapshot | Ruleset, env?: string): Checks & { readonly ruleset: Ruleset };
export function createFlags(o: { key: string; project: string; env: string; url?: string; refreshMs?: number; stream?: boolean;
  /** false: never send exposures, goals or summaries */ events?: boolean; /** false: don't send evaluation counts */ summaries?: boolean;
  /** read the project snapshot (from a relay or edge cache at `url`) */ snapshot?: boolean;
  /** a request without an answer is given up after this long (10000) */ timeoutMs?: number }): Promise<{
  bool(key: string, ctx?: Context, fallback?: boolean): boolean;
  string(key: string, ctx?: Context, fallback?: string): string;
  number(key: string, ctx?: Context, fallback?: number): number;
  json<T = unknown>(key: string, ctx?: Context, fallback?: T): T;
  evaluate(key: string, ctx?: Context): Result;
  /** A goal reached by ctx.userId, for experiments (sent in batches). */
  track(event: string, ctx: Context, value?: number): void;
  flush(): Promise<void>;
  refresh(): Promise<void>;
  close(): Promise<void>;
  readonly ruleset: Ruleset;
}>;
