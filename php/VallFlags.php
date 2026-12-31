<?php
// vAll Flags SDK for PHP: local evaluation from a cached ruleset, no dependencies (PHP 8.1+, json; mbstring or iconv).
// Download: curl -o VallFlags.php https://flags.vall.fyi/sdk/flags.php
//
//   require "VallFlags.php";
//   $flags = new VallFlags\Client(key: getenv("VALL_FLAGS_API_KEY"), project: "shop", env: "prod");
//   if ($flags->bool("new-checkout", ["userId" => "u_42", "plan" => "pro"])) { … }
//   $flags->bool("new-checkout", ["user" => ["key" => "u_42"], "organization" => ["plan" => "team"]]); // multi-context
//
// PHP serves one request at a time, so there is no background thread: the ruleset is cached in a file (sys_get_temp_dir(),
// or `cacheDir`) and refetched with its ETag when older than `refresh` seconds (default 30), shared by every request of
// the server. Checks never make a network call otherwise; context attributes never leave your process (experiments send
// userIds and values, summaries send counts, at the end of the request or on flush()). If Flags is unreachable the last
// ruleset keeps serving. Same evaluation as the JS, Go and Python SDKs (shared test vectors).
declare(strict_types=1);

namespace VallFlags;

const VERSION = "0.5.4";

/** Stable bucket 0-99 for a flag key and an id (FNV-1a, 32 bit, over UTF-16 code units like JavaScript). */
function bucket(string $key, string $id): int {
    $s = $key . ":" . $id;
    $u = function_exists("mb_convert_encoding") ? mb_convert_encoding($s, "UTF-16LE", "UTF-8") : iconv("UTF-8", "UTF-16LE", $s);
    $h = 0x811c9dc5;
    $n = strlen($u);
    for ($i = 0; $i + 1 < $n; $i += 2) {
        $h ^= ord($u[$i]) | (ord($u[$i + 1]) << 8);
        // 32-bit multiply without overflowing into floats: split the prime 0x01000193 = 2^24 + 0x193.
        $h = ((($h << 24) & 0xffffffff) + $h * 0x193) & 0xffffffff;
    }
    return $h % 100;
}

/**
 * An attribute as the string conditions compare: strings as they are, booleans "true"/"false", numbers as JavaScript writes
 * them (18, 1.5, 1e-7). Anything else (arrays, null) isn't a scalar: null, and it never matches.
 */
function str(mixed $v): ?string {
    if (is_string($v)) return $v;
    if (is_bool($v)) return $v ? "true" : "false";
    if (is_int($v)) return abs($v) < 2 ** 53 ? (string)$v : jsNum((float)$v);
    if (is_float($v)) return is_finite($v) ? jsNum($v) : null;
    return null;
}

/** A float written as JavaScript writes numbers, from the shortest round-trip digits (serialize_precision -1). */
function jsNum(float $x): string {
    if ($x == 0) return "0";
    $t = strtolower(var_export(abs($x), true));
    [$m, $e] = array_pad(explode("e", $t), 2, "0");
    [$i, $f] = array_pad(explode(".", $m), 2, "");
    $all = $i . $f;
    $d = ltrim($all, "0");
    $n = strlen($i) + (int)$e - (strlen($all) - strlen($d)); // value = 0.d * 10**n
    $d = rtrim($d, "0");
    $k = strlen($d);
    $sign = $x < 0 ? "-" : "";
    if ($k <= $n && $n <= 21) return $sign . $d . str_repeat("0", $n - $k);
    if ($n > 0 && $n <= 21) return $sign . substr($d, 0, $n) . "." . substr($d, $n);
    if ($n > -6 && $n <= 0) return $sign . "0." . str_repeat("0", -$n) . $d;
    return $sign . $d[0] . ($k > 1 ? "." . substr($d, 1) : "") . "e" . ($n - 1 < 0 ? "-" : "+") . abs($n - 1);
}

/** Numbers in gt/lt: ASCII decimal, optional sign, fraction and exponent, spaces around. No hex, underscores, INF or blank. */
function num(string $s): ?float {
    return preg_match('/^[ \t\n\r]*[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?[ \t\n\r]*$/D', $s) ? (float)trim($s, " \t\n\r") : null;
}

const SEM = '/^v?(\d{1,9})(?:\.(\d{1,9}))?(?:\.(\d{1,9}))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/D';
const TIME = '/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})?)?$/D';

/** Semantic version "1.2.3", "v1.2", "1.2.3-beta.1" (build metadata ignored) -> [major, minor, patch, pre] or null. */
function semver(string $s): ?array {
    if (!preg_match(SEM, trim($s), $m)) return null;
    return [(int)$m[1], (int)($m[2] ?? 0), (int)($m[3] ?? 0), isset($m[4]) && $m[4] !== "" ? explode(".", $m[4]) : []];
}

/** -1, 0 or 1 by semver precedence (a prerelease sorts before its release). */
function semverCmp(array $a, array $b): int {
    for ($i = 0; $i < 3; $i++) if ($a[$i] !== $b[$i]) return $a[$i] < $b[$i] ? -1 : 1;
    [$x, $y] = [$a[3], $b[3]];
    if (!$x || !$y) return count($x) === count($y) ? 0 : ($x ? -1 : 1);
    for ($i = 0; $i < min(count($x), count($y)); $i++) {
        $p = (bool)preg_match('/^\d+$/D', $x[$i]);
        $q = (bool)preg_match('/^\d+$/D', $y[$i]);
        if ($p && $q) { // whole numbers of any length: fewer digits first, then digit by digit
            [$u, $w] = [ltrim($x[$i], "0"), ltrim($y[$i], "0")];
            if ($u !== $w) return strlen($u) !== strlen($w) ? (strlen($u) < strlen($w) ? -1 : 1) : (strcmp($u, $w) < 0 ? -1 : 1);
        }
        elseif ($p !== $q) return $p ? -1 : 1;
        elseif ($x[$i] !== $y[$i]) return strcmp($x[$i], $y[$i]) < 0 ? -1 : 1;
    }
    return count($x) === count($y) ? 0 : (count($x) < count($y) ? -1 : 1);
}

function days(int $y, int $m, int $d): int {
    if ($m <= 2) $y--;
    $era = intdiv($y >= 0 ? $y : $y - 399, 400);
    $yoe = $y - $era * 400;
    $doy = intdiv(153 * (($m + 9) % 12) + 2, 5) + $d - 1;
    return $era * 146097 + $yoe * 365 + intdiv($yoe, 4) - intdiv($yoe, 100) + $doy - 719468;
}

/** A time (every field real: 2027-02-29 or +00:99 is null, never rolled over): epoch milliseconds (digits) or ISO "2026-12-24", "2026-12-24T09:00", "…:30.5Z", "…+01:00" (no zone = UTC) -> ms or null. */
function when(string $s): ?int {
    $s = trim($s);
    if (preg_match('/^\d{1,15}$/D', $s)) return (int)$s;
    if (!preg_match(TIME, $s, $m)) return null;
    $g = fn($i) => isset($m[$i]) && $m[$i] !== "" ? $m[$i] : null;
    [$y, $mo, $d] = [(int)$m[1], (int)$m[2], (int)$m[3]];
    [$h, $mi, $se] = [(int)($g(4) ?? 0), (int)($g(5) ?? 0), (int)($g(6) ?? 0)];
    if ($y < 1000 || $mo < 1 || $mo > 12 || !checkdate($mo, $d, $y) || $h > 23 || $mi > 59 || $se > 59) return null;
    $ms = $g(7) !== null ? (int)substr($g(7) . "00", 0, 3) : 0;
    $z = $g(8);
    if ($z !== null && $z !== "Z" && ((int)substr($z, 1, 2) > 18 || (int)substr($z, 4, 2) > 59)) return null;
    $off = $z !== null && $z !== "Z" ? ((int)substr($z, 1, 2) * 60 + (int)substr($z, 4, 2)) * 60000 * ($z[0] === "-" ? -1 : 1) : 0;
    return (days($y, $mo, 1) + $d - 1) * 86400000 + $h * 3600000 + $mi * 60000 + $se * 1000 + $ms - $off;
}

/**
 * Patterns are checked by the server (no lookaround or backreferences), so JS, Go, Python and PCRE agree. (*UTF) without
 * the u modifier keeps \w and \d ASCII as in JavaScript (u also turns on Unicode classes); D: $ is only the end of the text.
 */
function rxMatch(string $p, string $a): bool {
    static $cache = [];
    if (!array_key_exists($p, $cache)) {
        if (count($cache) > 500) $cache = [];
        $d = "\x01(*UTF)" . str_replace("\x01", "", $p) . "\x01D";
        $cache[$p] = @preg_match($d, "") === false ? null : $d;
    }
    return $cache[$p] !== null && preg_match($cache[$p], $a) === 1;
}

function op(string $op, string $a, array $v): ?bool {
    switch ($op) {
        case "in": return in_array($a, $v, true);
        case "has_any": return in_array($a, $v, true);
        case "not_in": return !in_array($a, $v, true);
        case "contains": foreach ($v as $x) if (str_contains($a, $x)) return true; return false;
        case "starts_with": foreach ($v as $x) if (str_starts_with($a, $x)) return true; return false;
        case "ends_with": foreach ($v as $x) if (str_ends_with($a, $x)) return true; return false;
        case "gt": case "lt": $x = num($a); $y = $v ? num($v[0]) : null; return $x !== null && $y !== null && ($op === "gt" ? $x > $y : $x < $y);
        case "matches": foreach ($v as $x) if (rxMatch($x, $a)) return true; return false;
        case "semver_eq": $x = semver($a); if (!$x) return false; foreach ($v as $y) { $z = semver($y); if ($z && semverCmp($x, $z) === 0) return true; } return false;
        case "semver_gt": case "semver_lt": $x = semver($a); $y = $v ? semver($v[0]) : null; return $x && $y && ($op === "semver_gt" ? semverCmp($x, $y) > 0 : semverCmp($x, $y) < 0);
        case "before": case "after": $x = when($a); $y = $v ? when($v[0]) : null; return $x !== null && $y !== null && ($op === "before" ? $x < $y : $x > $y);
    }
    return null;
}

function present(mixed $id): bool { $s = str($id); return $s !== null && $s !== ""; }

/** Weighted split [{value, weight}] (whole percents, sum 100) -> index by the bucket of ctx[by]; a missing id gets the first. */
function pick(array $split, string $key, array $ctx, ?string $by): int {
    $id = $ctx[$by ?: "userId"] ?? null;
    if (!present($id)) return 0;
    $b = bucket($key, str($id));
    $n = 0;
    foreach ($split as $i => $v) if ($b < ($n += $v["weight"])) return $i;
    return count($split) - 1;
}

/** Prerequisite values compare like JavaScript's ===: true is not 1; 1 and 1.0 are the same number. */
function scalarEq(mixed $a, mixed $b): bool {
    if (is_bool($a) || is_bool($b)) return $a === $b;
    if ((is_int($a) || is_float($a)) && (is_int($b) || is_float($b))) return $a == $b;
    return is_string($a) && is_string($b) && $a === $b;
}

/**
 * Evaluate one flag of a ruleset ($flags = the ruleset's flags, for prerequisites). Returns ["value", "reason"[, "rule"][, "split"]
 * [, "prerequisite"]]; reason: missing, off, prerequisite, rule, split, on, rollout_in, rollout_out.
 */
function evaluate(?array $f, array $ctx = [], array $flags = [], int $depth = 0, bool $held = false): array {
    // $held: the context is in the environment's holdout (see evaluateIn); it applies to this flag and every prerequisite,
    // so a flag in a running experiment that would count the person serves its control value.
    $r = evaluateRaw($f, $ctx, $flags, $depth, $held);
    if ($held && $f && !empty($f["exp"]) && array_key_exists("control", $f) && exposed($r)) return ["value" => $f["control"], "reason" => "holdout"];
    return $r;
}

function evaluateRaw(?array $f, array $ctx, array $flags, int $depth, bool $held): array {
    if (!$f) return ["value" => null, "reason" => "missing"];
    if (!$f["on"]) return ["value" => $f["default"] ?? null, "reason" => "off"];
    foreach ($f["prereqs"] ?? [] as $p) {
        $r = $depth < 10 ? evaluate($flags[$p["flag"]] ?? null, $ctx, $flags, $depth + 1, $held) : ["reason" => "missing"];
        if (in_array($r["reason"], ["missing", "off", "prerequisite"], true) || !scalarEq($r["value"] ?? null, $p["value"]))
            return ["value" => $f["default"] ?? null, "reason" => "prerequisite", "prerequisite" => $p["flag"]];
    }
    foreach ($f["rules"] ?? [] as $i => $r) {
        foreach ($r["conditions"] as $c) {
            $x = $ctx[$c["attr"]] ?? null;
            if ($c["op"] === "has_any" && is_array($x) && array_is_list($x)) { // a list attribute (roles, tags): one item among the values
                foreach ($x as $e) { $a = str($e); if ($a !== null && in_array($a, $c["values"] ?? [], true)) continue 2; }
                continue 2;
            }
            $a = str($x);
            if ($a === null || !op($c["op"], $a, $c["values"] ?? [])) continue 2;
        }
        if (!empty($r["split"])) {
            $j = pick($r["split"], $f["key"], $ctx, ($r["by"] ?? "") ?: ($f["rolloutBy"] ?? null));
            return ["value" => $r["split"][$j]["value"], "reason" => "rule", "rule" => $i, "split" => $j];
        }
        return ["value" => $r["serve"] ?? null, "reason" => "rule", "rule" => $i];
    }
    if (!empty($f["split"])) {
        $j = pick($f["split"], $f["key"], $ctx, $f["rolloutBy"] ?? null);
        return ["value" => $f["split"][$j]["value"], "reason" => "split", "split" => $j];
    }
    if ($f["rollout"] >= 100) return ["value" => $f["value"] ?? null, "reason" => "on"];
    $id = $ctx[($f["rolloutBy"] ?? "") ?: "userId"] ?? null;
    return present($id) && bucket($f["key"], str($id)) < $f["rollout"]
        ? ["value" => $f["value"] ?? null, "reason" => "rollout_in"] : ["value" => $f["default"] ?? null, "reason" => "rollout_out"];
}

/** Experiments count people in a split or a rollout (fixed rules and targets don't). */
function exposed(array $r): bool { return array_key_exists("split", $r) || $r["reason"] === "rollout_in" || $r["reason"] === "rollout_out"; }

function isMap(mixed $v): bool { return is_array($v) && ($v === [] ? false : !array_is_list($v)); }

/**
 * Multi-context: nested arrays become dotted attributes, two levels deep (["user" => ["key", "plan"]] -> user.key, user.plan);
 * user.key (or a single ["kind" => "user", "key"] context) becomes userId. On a clash a plain value wins over a nested one,
 * then keys in sorted order.
 */
function normalize(mixed $ctx): array {
    if (!isMap($ctx)) return [];
    $out = [];
    $walk = function (array $o, string $pre, int $depth) use (&$walk, &$out) {
        $ks = array_map("strval", array_keys($o));
        sort($ks, SORT_STRING);
        foreach ($ks as $k) if (!isMap($o[$k]) && !($pre !== "" && $k === "kind") && !array_key_exists($pre . $k, $out)) $out[$pre . $k] = $o[$k];
        if ($depth < 2) foreach ($ks as $k) if (isMap($o[$k])) $walk($o[$k], $pre . $k . ".", $depth + 1);
    };
    $walk($ctx, "", 0);
    if (($out["userId"] ?? null) === null) {
        if (($out["user.key"] ?? null) !== null) $out["userId"] = $out["user.key"];
        elseif (($ctx["kind"] ?? null) === "user" && ($ctx["key"] ?? null) !== null) $out["userId"] = $ctx["key"];
    }
    return $out;
}

/** Is this (normalized) context in the environment's holdout? By userId, in its own bucket (independent of every flag). */
function heldOut(?array $h, array $ctx): bool {
    return $h !== null && present($ctx["userId"] ?? null) && bucket("holdout:" . $h["id"], str($ctx["userId"])) < $h["percent"];
}

/**
 * Evaluate a flag of a whole ruleset (["holdout"?, "flags"]) for a flat or nested context: normalize, evaluate, and keep a
 * held-out person out of experiments (a flag in a running experiment that would count them gets its control value).
 */
function evaluateIn(array $rs, string $key, array $ctx = []): array {
    $n = normalize($ctx);
    $flags = $rs["flags"] ?? [];
    return evaluate($flags[$key] ?? null, $n, $flags, 0, heldOut($rs["holdout"] ?? null, $n));
}

/** A ruleset from a project snapshot (GET /api/v1/snapshots/<project>: ["envs" => [env => ruleset]]), or the ruleset itself. */
function fromSnapshot(?array $doc, string $env): array {
    if (is_array($doc["envs"] ?? null)) return $doc["envs"][$env] ?? ["flags" => []];
    return $doc ?? ["flags" => []];
}

/**
 * The client. `snapshot: true` reads the project snapshot (point `url` at a relay or an edge cache); `summaries` (default
 * on) sends how often each flag served each value (counts only) with the other events at the end of the request.
 */
final class Client {
    private array $rules = ["flags" => []];
    private array $queue = [];
    private bool $retry = false;
    private array $seen = [];
    private array $counts = [];
    private string $project;
    private string $path;

    public function __construct(
        private string $key, string $project, private string $env, private string $url = "https://flags.vall.fyi",
        private int $refresh = 30, private bool $events = true, private bool $summaries = true, private bool $snapshot = false,
        private ?string $cacheDir = null,
    ) {
        $this->url = rtrim($url, "/");
        $this->project = rawurlencode($project);
        $this->path = $this->project . "/" . rawurlencode($env);
        $this->load();
        register_shutdown_function(fn() => $this->flush());
    }

    private function cacheFile(): string {
        return rtrim($this->cacheDir ?? sys_get_temp_dir(), "/") . "/vall-flags-" . substr(hash("sha256", $this->key . "|" . $this->url . "|" . $this->path . "|" . (int)$this->snapshot), 0, 24) . ".json";
    }

    /** @return array{0:int,1:array<string,string>,2:string} status, lower-case headers, body */
    private function http(string $method, string $url, array $headers, ?string $body = null): array {
        $h = ["Authorization: Bearer " . $this->key, "User-Agent: vall-flags-php/" . VERSION, ...$headers];
        $ctx = stream_context_create(["http" => ["method" => $method, "header" => implode("\r\n", $h), "content" => $body ?? "", "timeout" => 10, "ignore_errors" => true]]);
        $res = @file_get_contents($url, false, $ctx);
        $lines = function_exists("http_get_last_response_headers") ? (http_get_last_response_headers() ?? []) : ($http_response_header ?? []);
        if ($res === false && !$lines) throw new \RuntimeException("unreachable");
        $status = 0;
        $out = [];
        foreach ($lines as $l) {
            if (preg_match('#^HTTP/\S+\s+(\d+)#', $l, $m)) { $status = (int)$m[1]; $out = []; }
            elseif (str_contains($l, ":")) { [$k, $v] = explode(":", $l, 2); $out[strtolower(trim($k))] = trim($v); }
        }
        return [$status, $out, $res === false ? "" : $res];
    }

    /** The cached ruleset when fresh, else refetch (ETag). Failures keep the last ruleset. */
    private function load(): void {
        $file = $this->cacheFile();
        $c = is_file($file) ? json_decode((string)@file_get_contents($file), true) : null;
        if (is_array($c) && isset($c["rules"])) {
            $this->rules = $c["rules"];
            if (time() - ($c["at"] ?? 0) < $this->refresh) return;
        }
        $this->refreshNow($c["etag"] ?? "");
    }

    /** Fetch the ruleset now (304 when unchanged) and share it through the cache file. */
    public function refreshNow(string $etag = ""): void {
        try {
            $src = $this->url . "/api/v1/" . ($this->snapshot ? "snapshots/" . $this->project : "rulesets/" . $this->path);
            [$status, $h, $body] = $this->http("GET", $src, $etag !== "" ? ["If-None-Match: " . $etag] : []);
            if ($status === 200) { $this->rules = fromSnapshot(json_decode($body, true, 512, JSON_THROW_ON_ERROR), $this->env); $etag = $h["etag"] ?? ""; }
            elseif ($status !== 304) error_log("flags: ruleset fetch returned $status, keeping the last one");
        } catch (\Throwable $e) {
            error_log("flags: ruleset fetch failed, keeping the last one: " . $e->getMessage());
        }
        // also after a failure: the next try is in `refresh` seconds, not in every request (each would wait up to 10 s for it)
        $tmp = $this->cacheFile() . "." . getmypid();
        if (@file_put_contents($tmp, json_encode(["rules" => $this->rules, "etag" => $etag, "at" => time()])) !== false) @rename($tmp, $this->cacheFile());
    }

    public function ruleset(): array { return $this->rules; }

    private function once(string $k): bool {
        if (isset($this->seen[$k])) return false;
        $this->seen[$k] = true;
        return true;
    }

    private function enqueue(array $ev): void {
        if ($this->events && count($this->queue) < 10000) $this->queue[] = $ev;
    }

    /** Evaluate one flag for a flat or nested context (multi-context, holdout); queues experiment events and counts. */
    public function evaluate(string $key, array $ctx = []): array {
        $n = normalize($ctx);
        $r = evaluateIn($this->rules, $key, $n);
        $f = $this->rules["flags"][$key] ?? null;
        $id = $n["userId"] ?? null;
        if ($f && $this->events && $this->summaries) {
            $c = $key . "\0" . json_encode($r["value"]);
            if (count($this->counts) < 5000 || isset($this->counts[$c])) $this->counts[$c] = ($this->counts[$c] ?? 0) + 1;
        }
        $now = (int)(microtime(true) * 1000);
        if ($r["reason"] === "holdout") {
            if ($this->once("\0holdout\0" . str($id))) $this->enqueue(["type" => "holdout", "userId" => str($id), "ts" => $now]);
        } elseif ($f && !empty($f["exp"]) && present($id) && exposed($r) && $this->once($key . "\0" . str($id) . "\0" . json_encode($r["value"]))) {
            $this->enqueue(["type" => "exposure", "flag" => $key, "value" => $r["value"], "userId" => str($id), "ts" => $now]);
        }
        return $r;
    }

    private function typed(string $key, array $ctx, mixed $fallback, callable $ok): mixed {
        $r = $this->evaluate($key, $ctx);
        return $r["reason"] === "missing" || $r["value"] === null || !$ok($r["value"]) ? $fallback : $r["value"];
    }
    public function bool(string $key, array $ctx = [], bool $fallback = false): bool { return $this->typed($key, $ctx, $fallback, "is_bool"); }
    public function string(string $key, array $ctx = [], string $fallback = ""): string { return $this->typed($key, $ctx, $fallback, "is_string"); }
    public function number(string $key, array $ctx = [], int|float $fallback = 0): int|float { return $this->typed($key, $ctx, $fallback, fn($v) => is_int($v) || is_float($v)); }
    public function json(string $key, array $ctx = [], mixed $fallback = null): mixed { return $this->typed($key, $ctx, $fallback, fn($v) => true); }

    /** A goal reached by the context's userId (e.g. "signup"), for experiments; value is optional (e.g. revenue). */
    public function track(string $event, array $ctx = [], int|float|null $value = null): void {
        $id = normalize($ctx)["userId"] ?? null;
        if (!present($id)) return;
        $ev = ["type" => "track", "event" => $event, "userId" => str($id), "ts" => (int)(microtime(true) * 1000)];
        if ($value !== null && is_finite((float)$value)) $ev["value"] = (float)$value;
        $this->enqueue($ev);
    }

    /** Send queued events now (also at the end of the request). Only userIds, values and counts leave the process. While Flags is
     *  away or busy they wait for the next flush() of this process (a worker), up to 10,000. */
    public function flush(): void {
        while (true) {
            if (!$this->retry) {
                foreach ($this->counts as $c => $n) {
                    [$flag, $value] = explode("\0", $c, 2);
                    $this->queue[] = ["type" => "summary", "flag" => $flag, "value" => json_decode($value, true), "n" => $n];
                }
                $this->counts = [];
            }
            $batch = array_splice($this->queue, 0, 500);
            if (!$batch) return;
            try {
                [$status] = $this->http("POST", $this->url . "/api/v1/events/" . $this->path, ["Content-Type: application/json"], json_encode(["events" => $batch], JSON_INVALID_UTF8_SUBSTITUTE));
                if ($status >= 400) error_log("flags: events returned $status");
            } catch (\Throwable $e) {
                $status = 0;
                error_log("flags: events not sent: " . $e->getMessage());
            }
            $this->retry = $status === 0 || $status === 429 || $status >= 500;
            if ($this->retry) { $this->queue = [...$batch, ...$this->queue]; return; }
        }
    }
}
