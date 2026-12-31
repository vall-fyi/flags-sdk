// vAll Flags SDK for .NET: local evaluation from a cached ruleset, no dependencies beyond the BCL (.NET 6+, one file).
// Download: curl -o VallFlags.cs https://flags.vall.fyi/sdk/dotnet/VallFlags.cs   (namespace VallFlags)
//
//   using var flags = new VallFlags.Client(new() { Key = Environment.GetEnvironmentVariable("VALL_FLAGS_API_KEY")!, Project = "shop", Env = "prod" });
//   if (flags.Bool("new-checkout", new Dictionary<string, object?> { ["userId"] = "u_42", ["plan"] = "pro" })) { … }
//   flags.Bool("new-checkout", new Dictionary<string, object?> { ["user"] = new Dictionary<string, object?> { ["key"] = "u_42" } }); // multi-context
//
// The ruleset is downloaded once, refreshed on push (server-sent events) and every 30 s (ETag). Checks never make a network
// call; context attributes never leave your process (experiments send userIds and values, summaries send counts). If Flags
// is unreachable the last ruleset keeps serving. Same evaluation as the JS, Go and Python SDKs (shared test vectors).
#nullable enable
using System;
using System.Collections;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net.Http;
using System.Threading;
using System.Threading.Tasks;
using System.Collections.Concurrent;
using System.Globalization;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace VallFlags;

/// <summary>Reason: missing, off, prerequisite, rule, split, on, rollout_in, rollout_out or holdout. Rule/Split are -1 when not set.</summary>
public sealed record Result(object? Value, string Reason, int Rule = -1, int Split = -1, string? Prerequisite = null);

public static class Flags
{
    public const string Version = "0.5.4";
    static readonly CultureInfo Inv = CultureInfo.InvariantCulture;

    /// <summary>Stable bucket 0-99 for a flag key and an id (FNV-1a, 32 bit, over UTF-16 code units like JavaScript).</summary>
    public static int Bucket(string key, string id)
    {
        var s = key + ":" + id;
        uint h = 0x811c9dc5;
        unchecked { foreach (var c in s) { h ^= c; h *= 0x01000193; } }
        return (int)(h % 100);
    }

    /// <summary>An attribute as the string conditions compare: strings as they are, booleans "true"/"false", numbers as JavaScript
    /// writes them (18, 1.5, 1e-7). Anything else (lists, dictionaries, null) isn't a scalar: null, and it never matches.</summary>
    public static string? Str(object? v) => v switch
    {
        string s => s,
        bool b => b ? "true" : "false",
        long or int or short or byte when Math.Abs(Convert.ToDouble(v, Inv)) < 9007199254740992 => ((IFormattable)v).ToString(null, Inv),
        double d => double.IsFinite(d) ? JsNum(d) : null,
        float f => Str((double)f),
        long or int or ulong or uint or decimal => JsNum(Convert.ToDouble(v, Inv)),
        _ => null,
    };

    /// <summary>A double written as JavaScript writes numbers, from the shortest round-trip digits ("R").</summary>
    static string JsNum(double x)
    {
        if (x == 0) return "0";
        string t = Math.Abs(x).ToString("R", Inv), m = t, sign = x < 0 ? "-" : "";
        int e = 0, ei = t.IndexOf('E');
        if (ei >= 0) { m = t[..ei]; e = int.Parse(t[(ei + 1)..], NumberStyles.AllowLeadingSign, Inv); }
        int dot = m.IndexOf('.');
        string i = dot < 0 ? m : m[..dot], all = i + (dot < 0 ? "" : m[(dot + 1)..]), d = all.TrimStart('0');
        int n = i.Length + e - (all.Length - d.Length); // value = 0.d * 10^n
        d = d.TrimEnd('0');
        int k = d.Length;
        if (k <= n && n <= 21) return sign + d + new string('0', n - k);
        if (n > 0 && n <= 21) return sign + d[..n] + "." + d[n..];
        if (n > -6 && n <= 0) return sign + "0." + new string('0', -n) + d;
        return sign + d[0] + (k > 1 ? "." + d[1..] : "") + "e" + (n - 1 < 0 ? "-" : "+") + Math.Abs(n - 1);
    }

    /// <summary>Numbers in gt/lt: ASCII decimal, optional sign, fraction and exponent, spaces around. No hex, underscores, Infinity or blank.</summary>
    static readonly Regex NumRx = new(@"^[ \t\n\r]*[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?[ \t\n\r]*\z", RegexOptions.CultureInvariant);
    static double? Num(string s) => NumRx.IsMatch(s) ? double.Parse(s.Trim(' ', '\t', '\n', '\r'), NumberStyles.Float, Inv) : null;

    static readonly Regex Sem = new(@"^v?([0-9]{1,9})(?:\.([0-9]{1,9}))?(?:\.([0-9]{1,9}))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$", RegexOptions.CultureInvariant);
    static readonly Regex Time = new(@"^([0-9]{4})-([0-9]{2})-([0-9]{2})(?:[T ]([0-9]{2}):([0-9]{2})(?::([0-9]{2})(?:\.([0-9]{1,3}))?)?(Z|[+-][0-9]{2}:[0-9]{2})?)?$", RegexOptions.CultureInvariant);
    static readonly Regex Digits = new("^[0-9]+$");

    public sealed record SemVer(long Major, long Minor, long Patch, string[] Pre);

    /// <summary>Semantic version "1.2.3", "v1.2", "1.2.3-beta.1" (build metadata ignored), or null.</summary>
    public static SemVer? Semver(string s)
    {
        var m = Sem.Match(s.Trim());
        if (!m.Success) return null;
        long G(int i) => m.Groups[i].Success ? long.Parse(m.Groups[i].Value, Inv) : 0;
        return new SemVer(G(1), G(2), G(3), m.Groups[4].Success ? m.Groups[4].Value.Split('.') : Array.Empty<string>());
    }

    /// <summary>-1, 0 or 1 by semver precedence (a prerelease sorts before its release).</summary>
    public static int SemverCmp(SemVer a, SemVer b)
    {
        long[] x0 = { a.Major, a.Minor, a.Patch }, y0 = { b.Major, b.Minor, b.Patch };
        for (var i = 0; i < 3; i++) if (x0[i] != y0[i]) return x0[i] < y0[i] ? -1 : 1;
        var (x, y) = (a.Pre, b.Pre);
        if (x.Length == 0 || y.Length == 0) return x.Length == y.Length ? 0 : x.Length > 0 ? -1 : 1;
        for (var i = 0; i < Math.Min(x.Length, y.Length); i++)
        {
            bool p = Digits.IsMatch(x[i]), q = Digits.IsMatch(y[i]);
            if (p && q) { var c = System.Numerics.BigInteger.Parse(x[i], Inv).CompareTo(System.Numerics.BigInteger.Parse(y[i], Inv)); if (c != 0) return c; }
            else if (p != q) return p ? -1 : 1;
            else if (x[i] != y[i]) return string.CompareOrdinal(x[i], y[i]) < 0 ? -1 : 1;
        }
        return x.Length == y.Length ? 0 : x.Length < y.Length ? -1 : 1;
    }

    static long Days(long y, long m, long d)
    {
        if (m <= 2) y--;
        long era = (y >= 0 ? y : y - 399) / 400, yoe = y - era * 400, doy = (153 * ((m + 9) % 12) + 2) / 5 + d - 1;
        return era * 146097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719468;
    }

    /// <summary>A time (every field real: 2027-02-29 or +00:99 is null, never rolled over): epoch milliseconds (digits) or ISO "2026-12-24", "2026-12-24T09:00", "…:30.5Z", "…+01:00" (no zone = UTC) -> ms or null.</summary>
    public static long? When(string s)
    {
        s = s.Trim();
        if (s.Length is > 0 and <= 15 && s.All(c => c is >= '0' and <= '9')) return long.Parse(s, Inv);
        var m = Time.Match(s);
        if (!m.Success) return null;
        int G(int i) => m.Groups[i].Success ? int.Parse(m.Groups[i].Value, Inv) : 0;
        int y = G(1), mo = G(2), d = G(3), h = G(4), mi = G(5), se = G(6);
        if (y < 1000 || mo < 1 || mo > 12 || d < 1 || d > DateTime.DaysInMonth(y, mo) || h > 23 || mi > 59 || se > 59) return null;
        long ms = m.Groups[7].Success ? long.Parse((m.Groups[7].Value + "00")[..3], Inv) : 0;
        var z = m.Groups[8].Success ? m.Groups[8].Value : null;
        if (z is not null and not "Z" && (int.Parse(z.Substring(1, 2), Inv) > 18 || int.Parse(z.Substring(4), Inv) > 59)) return null;
        long off = z is null or "Z" ? 0 : (long.Parse(z.Substring(1, 2), Inv) * 60 + long.Parse(z.Substring(4), Inv)) * 60000 * (z[0] == '-' ? -1 : 1);
        return (Days(y, mo, 1) + d - 1) * 86400000L + h * 3600000L + mi * 60000L + se * 1000L + ms - off;
    }

    static readonly ConcurrentDictionary<string, Regex?> Rx = new();
    /// <summary>.NET's $ also matches before a final newline; in JavaScript it is only the end of the text: \z outside a class.</summary>
    static string Anchors(string p)
    {
        var o = new StringBuilder();
        var cls = false;
        for (var i = 0; i < p.Length; i++)
        {
            var c = p[i];
            if (c == '\\' && i + 1 < p.Length) { o.Append(c).Append(p[++i]); continue; }
            if (c == '[') cls = true;
            else if (c == ']') cls = false;
            if (c == '$' && !cls) o.Append(@"\z"); else o.Append(c);
        }
        return o.ToString();
    }

    /// <summary>Patterns are checked by the server (no lookaround or backreferences); ECMAScript mode keeps \d and \w ASCII as in JS.</summary>
    static Regex? Pattern(string p)
    {
        if (Rx.Count > 500) Rx.Clear();
        return Rx.GetOrAdd(Anchors(p), k => { try { return new Regex(k, RegexOptions.ECMAScript | RegexOptions.CultureInvariant); } catch (ArgumentException) { try { return new Regex(k, RegexOptions.CultureInvariant); } catch (ArgumentException) { return null; } } });
    }

    static bool Sv(string a, IList<string> v, Func<int, bool> f) { var x = Semver(a); var y = v.Count > 0 ? Semver(v[0]) : null; return x != null && y != null && f(SemverCmp(x, y)); }
    static bool Tm(string a, IList<string> v, Func<long, bool> f) { var x = When(a); var y = v.Count > 0 ? When(v[0]) : null; return x != null && y != null && f(x.Value - y.Value); }

    /// <summary>Condition operators: the attribute is compared as a string; a missing one never matches.</summary>
    public static readonly IReadOnlyDictionary<string, Func<string, IList<string>, bool>> Ops = new Dictionary<string, Func<string, IList<string>, bool>>
    {
        ["in"] = (a, v) => v.Contains(a),
        ["has_any"] = (a, v) => v.Contains(a),
        ["not_in"] = (a, v) => !v.Contains(a),
        ["contains"] = (a, v) => v.Any(x => a.Contains(x, StringComparison.Ordinal)),
        ["starts_with"] = (a, v) => v.Any(x => a.StartsWith(x, StringComparison.Ordinal)),
        ["ends_with"] = (a, v) => v.Any(x => a.EndsWith(x, StringComparison.Ordinal)),
        ["gt"] = (a, v) => Num(a) is double x && v.Count > 0 && Num(v[0]) is double y && x > y,
        ["lt"] = (a, v) => Num(a) is double x && v.Count > 0 && Num(v[0]) is double y && x < y,
        ["matches"] = (a, v) => v.Any(x => Pattern(x)?.IsMatch(a) == true),
        ["semver_eq"] = (a, v) => Semver(a) is SemVer x && v.Any(y => Semver(y) is SemVer z && SemverCmp(x, z) == 0),
        ["semver_gt"] = (a, v) => Sv(a, v, d => d > 0),
        ["semver_lt"] = (a, v) => Sv(a, v, d => d < 0),
        ["before"] = (a, v) => Tm(a, v, d => d < 0),
        ["after"] = (a, v) => Tm(a, v, d => d > 0),
    };

    static Dictionary<string, object?>? Map(object? o) => o as Dictionary<string, object?>;
    static List<object?> List(object? o) => o as List<object?> ?? new List<object?>();
    static int Int(object? o) => o switch { long l => (int)l, double d => (int)d, int i => i, _ => 0 };
    static string? Text(object? o) => o is string s && s.Length > 0 ? s : null;
    static object? Get(IDictionary<string, object?>? m, string k) => m != null && m.TryGetValue(k, out var v) ? v : null;
    internal static bool Present(object? id) => !string.IsNullOrEmpty(Str(id));

    static bool Match(Dictionary<string, object?> c, IDictionary<string, object?> ctx)
    {
        var x = Get(ctx, (string)c["attr"]!);
        if (!Ops.TryGetValue((string)c["op"]!, out var op)) return false;
        var vs = List(Get(c, "values")).Select(v => v as string ?? Str(v) ?? "").ToList();
        // has_any: a list attribute (roles, tags) with one item among the values
        if ((string)c["op"]! == "has_any" && x is IEnumerable e and not string and not IDictionary) return e.Cast<object?>().Any(i => Str(i) is string a && vs.Contains(a));
        var s = Str(x);
        return s != null && op(s, vs);
    }

    static int Pick(List<object?> split, string key, IDictionary<string, object?> ctx, string? by)
    {
        var id = Get(ctx, by ?? "userId");
        if (!Present(id)) return 0;
        int b = Bucket(key, Str(id)!), n = 0;
        for (var i = 0; i < split.Count; i++) if (b < (n += Int(Get(Map(split[i]), "weight")))) return i;
        return split.Count - 1;
    }

    /// <summary>Prerequisite values compare like JavaScript's ===: true is not 1; 1 and 1.0 are the same number.</summary>
    static bool ScalarEq(object? a, object? b)
    {
        if (a is bool || b is bool) return Equals(a, b);
        if (a is long or double && b is long or double) return Convert.ToDouble(a, Inv) == Convert.ToDouble(b, Inv);
        return a is string && Equals(a, b);
    }

    /// <summary>Evaluate one flag of a ruleset (flags = the ruleset's flags, for prerequisites).</summary>
    /// <param name="held">The context is in the environment's holdout: it applies to this flag and every prerequisite, so a flag in a
    /// running experiment that would count the person serves its control value.</param>
    public static Result Evaluate(Dictionary<string, object?>? f, IDictionary<string, object?>? ctx = null, Dictionary<string, object?>? flags = null, int depth = 0, bool held = false)
    {
        var r = EvaluateRaw(f, ctx, flags, depth, held);
        return held && f != null && Get(f, "exp") is true && f.ContainsKey("control") && Exposed(r) ? new(f["control"], "holdout") : r;
    }

    static Result EvaluateRaw(Dictionary<string, object?>? f, IDictionary<string, object?>? ctx, Dictionary<string, object?>? flags, int depth, bool held)
    {
        if (f == null) return new(null, "missing");
        if (Get(f, "on") is not true) return new(Get(f, "default"), "off");
        ctx ??= new Dictionary<string, object?>();
        flags ??= new Dictionary<string, object?>();
        foreach (var po in List(Get(f, "prereqs")))
        {
            var p = Map(po)!;
            var r = depth < 10 ? Evaluate(Map(Get(flags, (string)p["flag"]!)), ctx, flags, depth + 1, held) : new Result(null, "missing");
            if (r.Reason is "missing" or "off" or "prerequisite" || !ScalarEq(r.Value, Get(p, "value"))) return new(Get(f, "default"), "prerequisite", Prerequisite: (string)p["flag"]!);
        }
        var key = (string)f["key"]!;
        var by = Text(Get(f, "rolloutBy"));
        var rules = List(Get(f, "rules"));
        for (var i = 0; i < rules.Count; i++)
        {
            var r = Map(rules[i])!;
            if (!List(Get(r, "conditions")).All(c => Match(Map(c)!, ctx))) continue;
            var rs = List(Get(r, "split"));
            if (rs.Count > 0) { var j = Pick(rs, key, ctx, Text(Get(r, "by")) ?? by); return new(Get(Map(rs[j]), "value"), "rule", i, j); }
            return new(Get(r, "serve"), "rule", i);
        }
        var split = List(Get(f, "split"));
        if (split.Count > 0) { var j = Pick(split, key, ctx, by); return new(Get(Map(split[j]), "value"), "split", Split: j); }
        var rollout = Int(Get(f, "rollout"));
        if (rollout >= 100) return new(Get(f, "value"), "on");
        var id = Get(ctx, by ?? "userId");
        return Present(id) && Bucket(key, Str(id)!) < rollout ? new(Get(f, "value"), "rollout_in") : new(Get(f, "default"), "rollout_out");
    }

    /// <summary>Experiments count people in a split or a rollout (fixed rules and targets don't).</summary>
    public static bool Exposed(Result r) => r.Split >= 0 || r.Reason is "rollout_in" or "rollout_out";

    /// <summary>Multi-context: nested dictionaries become dotted attributes, two levels deep (user.key, organization.plan);
    /// user.key (or a single {kind: "user", key} context) becomes userId. On a clash a plain value wins over a nested one, then
    /// keys in sorted (ordinal) order.</summary>
    public static Dictionary<string, object?> Normalize(IDictionary<string, object?>? ctx)
    {
        var out_ = new Dictionary<string, object?>();
        if (ctx == null) return out_;
        void Walk(IDictionary<string, object?> o, string pre, int depth)
        {
            var ks = o.Keys.OrderBy(k => k, StringComparer.Ordinal).ToList();
            foreach (var k in ks) if (o[k] is not IDictionary<string, object?> && !(pre != "" && k == "kind") && !out_.ContainsKey(pre + k)) out_[pre + k] = o[k];
            if (depth < 2) foreach (var k in ks) if (o[k] is IDictionary<string, object?> m) Walk(m, pre + k + ".", depth + 1);
        }
        Walk(ctx, "", 0);
        if (Get(out_, "userId") == null)
        {
            if (Get(out_, "user.key") != null) out_["userId"] = out_["user.key"];
            else if (Get(ctx, "kind") is "user" && Get(ctx, "key") != null) out_["userId"] = ctx["key"];
        }
        return out_;
    }

    /// <summary>Is this (normalized) context in the environment's holdout? By userId, in its own bucket.</summary>
    public static bool HeldOut(Dictionary<string, object?>? h, IDictionary<string, object?> ctx) =>
        h != null && Present(Get(ctx, "userId")) && Bucket("holdout:" + Str(Get(h, "id")), Str(ctx["userId"])!) < Int(Get(h, "percent"));

    /// <summary>Evaluate a flag of a whole ruleset ({holdout?, flags}) for a flat or nested context: normalize, evaluate, holdout.</summary>
    public static Result EvaluateIn(Dictionary<string, object?>? rs, string key, IDictionary<string, object?>? ctx)
    {
        var n = Normalize(ctx);
        var flags = Map(Get(rs, "flags")) ?? new Dictionary<string, object?>();
        return Evaluate(Map(Get(flags, key)), n, flags, 0, HeldOut(Map(Get(rs, "holdout")), n));
    }

    /// <summary>A ruleset from a project snapshot (GET /api/v1/snapshots/&lt;project&gt;: {envs: {env: ruleset}}), or the ruleset itself.</summary>
    public static Dictionary<string, object?> FromSnapshot(object? doc, string env)
    {
        var d = Map(doc);
        if (Map(Get(d, "envs")) is { } envs) return Map(Get(envs, env)) ?? new() { ["flags"] = new Dictionary<string, object?>() };
        return d ?? new() { ["flags"] = new Dictionary<string, object?>() };
    }

    /// <summary>JSON → Dictionary&lt;string, object?&gt; / List&lt;object?&gt; / string / long / double / bool / null.</summary>
    public static object? ParseJson(string s) { using var d = JsonDocument.Parse(s); return FromElement(d.RootElement); }
    static object? FromElement(JsonElement e) => e.ValueKind switch
    {
        JsonValueKind.Object => e.EnumerateObject().Aggregate(new Dictionary<string, object?>(), (m, p) => { m[p.Name] = FromElement(p.Value); return m; }),
        JsonValueKind.Array => e.EnumerateArray().Select(FromElement).ToList(),
        JsonValueKind.String => e.GetString(),
        JsonValueKind.Number => e.TryGetInt64(out var l) ? (object)l : e.GetDouble(),
        JsonValueKind.True => true,
        JsonValueKind.False => false,
        _ => null,
    };
    public static string ToJson(object? v) => JsonSerializer.Serialize(v);
}

/// <summary>Client options. Snapshot reads the project snapshot (point Url at a relay or an edge cache); Summaries (default on)
/// sends how often each flag served each value (counts only) every 5 s.</summary>
public sealed class Options
{
    public required string Key { get; init; }
    public required string Project { get; init; }
    public required string Env { get; init; }
    public string Url { get; init; } = "https://flags.vall.fyi";
    public TimeSpan Refresh { get; init; } = TimeSpan.FromSeconds(30);
    public bool Stream { get; init; } = true;
    public bool Events { get; init; } = true;
    public bool Summaries { get; init; } = true;
    public bool Snapshot { get; init; }
    public HttpClient? Http { get; init; }
}

public sealed class Client : IDisposable
{
    readonly Options o;
    readonly string url, path, projectPath;
    readonly HttpClient http;
    readonly CancellationTokenSource stop = new();
    readonly SemaphoreSlim fetch = new(1, 1);
    readonly object qlock = new();
    readonly Timer poll, sender;
    volatile Dictionary<string, object?> rules = new() { ["flags"] = new Dictionary<string, object?>() };
    string etag = "";
    List<Dictionary<string, object?>> queue = new();
    volatile bool retry;
    readonly HashSet<string> seen = new();
    Dictionary<(string, string), int> counts = new();

    public Client(Options options)
    {
        o = options;
        url = o.Url.TrimEnd('/');
        projectPath = Uri.EscapeDataString(o.Project);
        path = projectPath + "/" + Uri.EscapeDataString(o.Env);
        http = o.Http ?? new HttpClient { Timeout = Timeout.InfiniteTimeSpan };
        http.DefaultRequestHeaders.UserAgent.ParseAdd("vall-flags-dotnet/" + Flags.Version);
        RefreshAsync().GetAwaiter().GetResult();
        poll = new Timer(_ => _ = RefreshAsync(), null, o.Refresh, o.Refresh);
        sender = new Timer(_ => Flush(), null, TimeSpan.FromSeconds(5), TimeSpan.FromSeconds(5));
        if (o.Stream) _ = Task.Run(Listen);
    }

    public Dictionary<string, object?> Ruleset => rules;

    HttpRequestMessage Req(HttpMethod m, string u)
    {
        var r = new HttpRequestMessage(m, u);
        r.Headers.Authorization = new AuthenticationHeaderValue("Bearer", o.Key);
        return r;
    }

    /// <summary>Fetch the ruleset now (304 when unchanged). Failures keep the last ruleset.</summary>
    public async Task RefreshAsync()
    {
        await fetch.WaitAsync();
        try
        {
            using var req = Req(HttpMethod.Get, url + "/api/v1/" + (o.Snapshot ? "snapshots/" + projectPath : "rulesets/" + path));
            if (etag != "") req.Headers.TryAddWithoutValidation("If-None-Match", etag);
            using var cts = CancellationTokenSource.CreateLinkedTokenSource(stop.Token);
            cts.CancelAfter(TimeSpan.FromSeconds(10));
            using var res = await http.SendAsync(req, cts.Token);
            if ((int)res.StatusCode == 200) { rules = Flags.FromSnapshot(Flags.ParseJson(await res.Content.ReadAsStringAsync(cts.Token)), o.Env); etag = res.Headers.ETag?.ToString() ?? ""; }
            else if ((int)res.StatusCode != 304) Console.Error.WriteLine($"flags: ruleset fetch returned {(int)res.StatusCode}, keeping the last one");
        }
        catch (Exception e) when (!stop.IsCancellationRequested) { Console.Error.WriteLine("flags: ruleset fetch failed, keeping the last one: " + e.Message); }
        catch { }
        finally { fetch.Release(); }
    }

    async Task Listen()
    {
        while (!stop.IsCancellationRequested)
        {
            try
            {
                using var req = Req(HttpMethod.Get, url + "/api/v1/stream/" + path);
                req.Headers.Accept.ParseAdd("text/event-stream");
                using var res = await http.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, stop.Token);
                if (res.IsSuccessStatusCode)
                {
                    using var rd = new StreamReader(await res.Content.ReadAsStreamAsync(stop.Token));
                    for (string? l; (l = await rd.ReadLineAsync(stop.Token)) != null;) if (l.Replace(" ", "") == "event:changed") _ = RefreshAsync();
                }
            }
            catch { /* closed or unreachable: retry */ }
            try { await Task.Delay(5000, stop.Token); } catch { return; }
        }
    }

    void Enqueue(Dictionary<string, object?> ev)
    {
        if (!o.Events) return;
        int n;
        lock (qlock) { if (queue.Count < 10000) queue.Add(ev); n = queue.Count; }
        if (n >= 100 && !retry) ThreadPool.QueueUserWorkItem(_ => Flush());
    }
    bool Once(string k) { lock (qlock) { if (seen.Count > 50000) seen.Clear(); return seen.Add(k); } }
    static long Now() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    /// <summary>Evaluate one flag for a flat or nested context (multi-context, holdout); reports experiment events and counts.</summary>
    public Result Evaluate(string key, IDictionary<string, object?>? ctx = null)
    {
        var rs = rules;
        var n = Flags.Normalize(ctx);
        var r = Flags.EvaluateIn(rs, key, n);
        var f = (rs.TryGetValue("flags", out var fs) ? fs as Dictionary<string, object?> : null) is { } m && m.TryGetValue(key, out var x) ? x as Dictionary<string, object?> : null;
        n.TryGetValue("userId", out var id);
        if (f != null && o.Events && o.Summaries)
        {
            var c = (key, Flags.ToJson(r.Value));
            lock (qlock) if (counts.Count < 5000 || counts.ContainsKey(c)) counts[c] = counts.GetValueOrDefault(c) + 1;
        }
        if (r.Reason == "holdout") { if (Once("\0holdout\0" + Flags.Str(id))) Enqueue(new() { ["type"] = "holdout", ["userId"] = Flags.Str(id), ["ts"] = Now() }); }
        else if (f != null && f.TryGetValue("exp", out var e) && e is true && Flags.Present(id) && Flags.Exposed(r) && Once(key + "\0" + Flags.Str(id) + "\0" + Flags.ToJson(r.Value)))
            Enqueue(new() { ["type"] = "exposure", ["flag"] = key, ["value"] = r.Value, ["userId"] = Flags.Str(id), ["ts"] = Now() });
        return r;
    }
    public bool Bool(string key, IDictionary<string, object?>? ctx = null, bool fallback = false) => Evaluate(key, ctx).Value is bool b ? b : fallback;
    public string String(string key, IDictionary<string, object?>? ctx = null, string fallback = "") => Evaluate(key, ctx).Value is string s ? s : fallback;
    public double Number(string key, IDictionary<string, object?>? ctx = null, double fallback = 0) => Evaluate(key, ctx).Value switch { long l => l, double d => d, _ => fallback };
    /// <summary>The value as parsed JSON (Dictionary, List, string, long, double, bool), or fallback.</summary>
    public object? Json(string key, IDictionary<string, object?>? ctx = null, object? fallback = null) { var r = Evaluate(key, ctx); return r.Reason == "missing" || r.Value == null ? fallback : r.Value; }

    /// <summary>A goal reached by the context's userId (e.g. "signup"), for experiments; value is optional (e.g. revenue).</summary>
    public void Track(string ev, IDictionary<string, object?>? ctx, double? value = null)
    {
        Flags.Normalize(ctx).TryGetValue("userId", out var id);
        if (!Flags.Present(id)) return;
        var e = new Dictionary<string, object?> { ["type"] = "track", ["event"] = ev, ["userId"] = Flags.Str(id), ["ts"] = Now() };
        if (value is double x && double.IsFinite(x)) e["value"] = x; // JSON has no NaN: it would hold up every event behind it
        Enqueue(e);
    }

    /// <summary>Send queued events now (also every 5 s and on Dispose). Only userIds, values and counts leave the process. While
    /// Flags is away or busy they wait and are tried again, up to 10,000.</summary>
    public void Flush()
    {
        while (true)
        {
            List<Dictionary<string, object?>> batch;
            lock (qlock)
            {
                if (!retry)
                {
                    foreach (var ((flag, value), n) in counts) queue.Add(new() { ["type"] = "summary", ["flag"] = flag, ["value"] = Flags.ParseJson(value), ["n"] = n });
                    counts = new();
                }
                if (queue.Count == 0) return;
                batch = queue.Take(500).ToList();
                queue = queue.Skip(batch.Count).ToList();
            }
            var status = 0;
            try
            {
                using var req = Req(HttpMethod.Post, url + "/api/v1/events/" + path);
                req.Content = new StringContent(Flags.ToJson(new Dictionary<string, object?> { ["events"] = batch }), Encoding.UTF8, "application/json");
                using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(10));
                using var res = http.Send(req, cts.Token);
                status = (int)res.StatusCode;
                if (status >= 400) Console.Error.WriteLine("flags: events returned " + status);
            }
            catch (Exception e) { Console.Error.WriteLine("flags: events not sent: " + e.Message); }
            lock (qlock)
            {
                retry = status == 0 || status == 429 || status >= 500;
                if (retry) { batch.AddRange(queue); queue = batch; return; }
            }
        }
    }

    public void Dispose()
    {
        Flush();
        stop.Cancel();
        poll.Dispose();
        sender.Dispose();
    }
}
