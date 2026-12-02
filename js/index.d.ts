// Types for @vall.fyi/flags (index.js is https://flags.vall.fyi/sdk.js).
export type Context = Record<string, string | number | boolean | null | undefined>;
export type Condition = { attr: string; op: "in" | "not_in" | "contains" | "starts_with" | "ends_with" | "gt" | "lt"; values: string[] };
export type Flag = { key: string; type: "boolean" | "string" | "number" | "json"; on: boolean; value: unknown; default: unknown; rollout: number; rolloutBy?: string;
  rules: { conditions: Condition[]; serve: unknown }[] };
export type Ruleset = { project: string; env: string; flags: Record<string, Flag> };
export type Result = { value: unknown; reason: "missing" | "off" | "rule" | "on" | "rollout_in" | "rollout_out"; rule?: number };
export function bucket(key: string, id: string): number;
export function evaluate(flag: Flag | undefined, ctx?: Context): Result;
export function createFlags(o: { key: string; project: string; env: string; url?: string; refreshMs?: number; stream?: boolean }): Promise<{
  bool(key: string, ctx?: Context, fallback?: boolean): boolean;
  string(key: string, ctx?: Context, fallback?: string): string;
  number(key: string, ctx?: Context, fallback?: number): number;
  json<T = unknown>(key: string, ctx?: Context, fallback?: T): T;
  evaluate(key: string, ctx?: Context): Result;
  refresh(): Promise<void>;
  close(): void;
  readonly ruleset: Ruleset;
}>;
