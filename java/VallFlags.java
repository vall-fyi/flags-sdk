// vAll Flags SDK for Java: local evaluation from a cached ruleset, no dependencies (Java 17+, one file).
// Download: curl -o VallFlags.java https://flags.vall.fyi/sdk/java/VallFlags.java   (package fyi.vall.flags)
//
//   var flags = VallFlags.Client.builder(System.getenv("VALL_FLAGS_API_KEY"), "shop", "prod").build();
//   if (flags.bool("new-checkout", Map.of("userId", "u_42", "plan", "pro"), false)) { … }
//   flags.bool("new-checkout", Map.of("user", Map.of("key", "u_42"), "organization", Map.of("plan", "team")), false); // multi-context
//
// The ruleset is downloaded once, refreshed on push (server-sent events) and every 30 s (ETag). Checks never make a network
// call; context attributes never leave your process (experiments send userIds and values, summaries send counts). If Flags
// is unreachable the last ruleset keeps serving. Same evaluation as the JS, Go and Python SDKs (shared test vectors).
package fyi.vall.flags;

import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.*;
import java.util.concurrent.*;
import java.util.function.BiPredicate;
import java.util.logging.Logger;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

public final class VallFlags {
  public static final String VERSION = "0.5.3";
  private static final Logger LOG = Logger.getLogger("vall_flags");
  private VallFlags() {}

  /** Result of one flag: reason is missing, off, prerequisite, rule, split, on, rollout_in, rollout_out or holdout. rule/split are -1 when not set. */
  public record Result(Object value, String reason, int rule, int split, String prerequisite) {
    static Result of(Object v, String reason) { return new Result(v, reason, -1, -1, null); }
  }

  /** Stable bucket 0-99 for a flag key and an id (FNV-1a, 32 bit, over UTF-16 code units like JavaScript). */
  public static int bucket(String key, String id) {
    String s = key + ":" + id;
    int h = 0x811c9dc5;
    for (int i = 0; i < s.length(); i++) { h ^= s.charAt(i); h *= 0x01000193; }
    return (int) (Integer.toUnsignedLong(h) % 100);
  }

  /**
   * An attribute as the string conditions compare: strings as they are, booleans "true"/"false", numbers as JavaScript writes
   * them (18, 1.5, 1e-7). Anything else (lists, maps, null) isn't a scalar: null, and it never matches.
   */
  public static String str(Object v) {
    if (v instanceof String s) return s;
    if (v instanceof Boolean b) return b.toString();
    if ((v instanceof Long || v instanceof Integer || v instanceof Short || v instanceof Byte) && Math.abs(((Number) v).longValue()) < (1L << 53)) return v.toString();
    if (v instanceof Number n) { double d = n.doubleValue(); return Double.isFinite(d) ? jsNum(d) : null; }
    return null;
  }

  /** A double written as JavaScript writes numbers, from the shortest round-trip digits (Double.toString, JDK 19+). */
  static String jsNum(double x) {
    if (x == 0) return "0";
    String t = Double.toString(Math.abs(x)), m = t, sign = x < 0 ? "-" : "";
    int e = 0, ei = t.indexOf('E');
    if (ei >= 0) { m = t.substring(0, ei); e = Integer.parseInt(t.substring(ei + 1)); }
    int dot = m.indexOf('.');
    String i = dot < 0 ? m : m.substring(0, dot), all = i + (dot < 0 ? "" : m.substring(dot + 1)), d = all.replaceFirst("^0+", "");
    int n = i.length() + e - (all.length() - d.length()); // value = 0.d * 10^n
    d = d.replaceFirst("0+$", "");
    int k = d.length();
    if (k <= n && n <= 21) return sign + d + "0".repeat(n - k);
    if (n > 0 && n <= 21) return sign + d.substring(0, n) + "." + d.substring(n);
    if (n > -6 && n <= 0) return sign + "0." + "0".repeat(-n) + d;
    return sign + d.charAt(0) + (k > 1 ? "." + d.substring(1) : "") + "e" + (n - 1 < 0 ? "-" : "+") + Math.abs(n - 1);
  }

  /** Numbers in gt/lt: ASCII decimal, optional sign, fraction and exponent, spaces around. No hex, underscores, Infinity or blank. */
  static final Pattern NUM = Pattern.compile("[ \\t\\n\\r]*[+-]?(?:[0-9]+(?:\\.[0-9]*)?|\\.[0-9]+)(?:[eE][+-]?[0-9]+)?[ \\t\\n\\r]*");
  static Double num(String s) {
    return NUM.matcher(s).matches() ? Double.parseDouble(s.strip()) : null;
  }

  static final Pattern SEM = Pattern.compile("^v?(\\d{1,9})(?:\\.(\\d{1,9}))?(?:\\.(\\d{1,9}))?(?:-([0-9A-Za-z.-]+))?(?:\\+[0-9A-Za-z.-]+)?$");
  static final Pattern TIME = Pattern.compile("^(\\d{4})-(\\d{2})-(\\d{2})(?:[T ](\\d{2}):(\\d{2})(?::(\\d{2})(?:\\.(\\d{1,3}))?)?(Z|[+-]\\d{2}:\\d{2})?)?$");
  static final Pattern DIGITS = Pattern.compile("^\\d+$");

  record Version(long major, long minor, long patch, String[] pre) {}

  /** Semantic version "1.2.3", "v1.2", "1.2.3-beta.1" (build metadata ignored), or null. */
  static Version semver(String s) {
    Matcher m = SEM.matcher(s.trim());
    if (!m.matches()) return null;
    return new Version(Long.parseLong(m.group(1)), m.group(2) == null ? 0 : Long.parseLong(m.group(2)), m.group(3) == null ? 0 : Long.parseLong(m.group(3)),
        m.group(4) == null ? new String[0] : m.group(4).split("\\.", -1));
  }

  /** -1, 0 or 1 by semver precedence (a prerelease sorts before its release). */
  static int semverCmp(Version a, Version b) {
    long[] x0 = {a.major, a.minor, a.patch}, y0 = {b.major, b.minor, b.patch};
    for (int i = 0; i < 3; i++) if (x0[i] != y0[i]) return x0[i] < y0[i] ? -1 : 1;
    String[] x = a.pre, y = b.pre;
    if (x.length == 0 || y.length == 0) return x.length == y.length ? 0 : x.length > 0 ? -1 : 1;
    for (int i = 0; i < Math.min(x.length, y.length); i++) {
      boolean p = DIGITS.matcher(x[i]).matches(), q = DIGITS.matcher(y[i]).matches();
      if (p && q) { int c = new java.math.BigInteger(x[i]).compareTo(new java.math.BigInteger(y[i])); if (c != 0) return c; }
      else if (p != q) return p ? -1 : 1;
      else if (!x[i].equals(y[i])) return x[i].compareTo(y[i]) < 0 ? -1 : 1;
    }
    return x.length == y.length ? 0 : x.length < y.length ? -1 : 1;
  }

  static long days(long y, long m, long d) {
    if (m <= 2) y--;
    long era = Math.floorDiv(y, 400), yoe = y - era * 400, doy = (153 * ((m + 9) % 12) + 2) / 5 + d - 1;
    return era * 146097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719468;
  }

  static int monthDays(int y, int m) { return java.time.YearMonth.of(y, m).lengthOfMonth(); }

  /** A time (every field real: 2027-02-29 or +00:99 is null, never rolled over): epoch milliseconds (digits) or ISO "2026-12-24", "2026-12-24T09:00", "…:30.5Z", "…+01:00" (no zone = UTC) -> ms or null. */
  static Long when(String s) {
    s = s.trim();
    if (s.matches("^\\d{1,15}$")) return Long.parseLong(s);
    Matcher m = TIME.matcher(s);
    if (!m.matches()) return null;
    int y = Integer.parseInt(m.group(1)), mo = Integer.parseInt(m.group(2)), d = Integer.parseInt(m.group(3));
    int h = m.group(4) == null ? 0 : Integer.parseInt(m.group(4)), mi = m.group(5) == null ? 0 : Integer.parseInt(m.group(5)), se = m.group(6) == null ? 0 : Integer.parseInt(m.group(6));
    if (y < 1000 || mo < 1 || mo > 12 || d < 1 || d > monthDays(y, mo) || h > 23 || mi > 59 || se > 59) return null;
    long ms = m.group(7) == null ? 0 : Long.parseLong((m.group(7) + "00").substring(0, 3));
    String z = m.group(8);
    if (z != null && !z.equals("Z") && (Integer.parseInt(z.substring(1, 3)) > 18 || Integer.parseInt(z.substring(4)) > 59)) return null;
    long off = z == null || z.equals("Z") ? 0 : (Long.parseLong(z.substring(1, 3)) * 60 + Long.parseLong(z.substring(4))) * 60000 * (z.charAt(0) == '-' ? -1 : 1);
    return (days(y, mo, 1) + d - 1) * 86400000L + h * 3600000L + mi * 60000L + se * 1000L + ms - off;
  }

  private static final Map<String, Optional<Pattern>> RX = new ConcurrentHashMap<>();
  /** Java's $ also matches before a final line break; in JavaScript it is only the end of the text: \\z outside a class. */
  static String anchors(String p) {
    StringBuilder out = new StringBuilder();
    boolean cls = false;
    for (int i = 0; i < p.length(); i++) {
      char c = p.charAt(i);
      if (c == '\\' && i + 1 < p.length()) { out.append(c).append(p.charAt(++i)); continue; }
      if (c == '[') cls = true;
      else if (c == ']') cls = false;
      if (c == '$' && !cls) out.append("\\z"); else out.append(c);
    }
    return out.toString();
  }
  /** Patterns are checked by the server (no lookaround or backreferences), so every SDK agrees. */
  static Pattern rx(String p) {
    if (RX.size() > 500) RX.clear();
    return RX.computeIfAbsent(p, k -> { try { return Optional.of(Pattern.compile(anchors(k))); } catch (RuntimeException e) { return Optional.empty(); } }).orElse(null);
  }

  static boolean sv(String a, List<String> v, java.util.function.IntPredicate f) {
    Version x = semver(a), y = v.isEmpty() ? null : semver(v.get(0));
    return x != null && y != null && f.test(semverCmp(x, y));
  }
  static boolean tm(String a, List<String> v, java.util.function.LongPredicate f) {
    Long x = when(a), y = v.isEmpty() ? null : when(v.get(0));
    return x != null && y != null && f.test(x - y);
  }

  /** Condition operators: the attribute is compared as a string; a missing one never matches. */
  public static final Map<String, BiPredicate<String, List<String>>> OPS = Map.ofEntries(
      Map.entry("in", (a, v) -> v.contains(a)),
      Map.entry("has_any", (a, v) -> v.contains(a)),
      Map.entry("not_in", (a, v) -> !v.contains(a)),
      Map.entry("contains", (a, v) -> v.stream().anyMatch(a::contains)),
      Map.entry("starts_with", (a, v) -> v.stream().anyMatch(a::startsWith)),
      Map.entry("ends_with", (a, v) -> v.stream().anyMatch(a::endsWith)),
      Map.entry("gt", (a, v) -> { Double x = num(a), y = v.isEmpty() ? null : num(v.get(0)); return x != null && y != null && x > y; }),
      Map.entry("lt", (a, v) -> { Double x = num(a), y = v.isEmpty() ? null : num(v.get(0)); return x != null && y != null && x < y; }),
      Map.entry("matches", (a, v) -> v.stream().anyMatch(x -> { Pattern p = rx(x); return p != null && p.matcher(a).find(); })),
      Map.entry("semver_eq", (a, v) -> { Version x = semver(a); return x != null && v.stream().anyMatch(y -> { Version z = semver(y); return z != null && semverCmp(x, z) == 0; }); }),
      Map.entry("semver_gt", (a, v) -> sv(a, v, d -> d > 0)),
      Map.entry("semver_lt", (a, v) -> sv(a, v, d -> d < 0)),
      Map.entry("before", (a, v) -> tm(a, v, d -> d < 0)),
      Map.entry("after", (a, v) -> tm(a, v, d -> d > 0)));

  @SuppressWarnings("unchecked") static Map<String, Object> map(Object o) { return o instanceof Map ? (Map<String, Object>) o : null; }
  @SuppressWarnings("unchecked") static List<Object> list(Object o) { return o instanceof List ? (List<Object>) o : List.of(); }
  static int integer(Object o) { return o instanceof Number n ? n.intValue() : 0; }
  static String text(Object o) { return o instanceof String s && !s.isEmpty() ? s : null; }
  static boolean present(Object id) { String s = str(id); return s != null && !s.isEmpty(); }

  static boolean match(Map<String, Object> c, Map<String, Object> ctx) {
    Object x = ctx.get((String) c.get("attr"));
    var op = OPS.get((String) c.get("op"));
    if (op == null) return false;
    List<String> vs = new ArrayList<>();
    for (Object v : list(c.get("values"))) vs.add(String.valueOf(v));
    if ("has_any".equals(c.get("op")) && (x instanceof Collection<?> || x instanceof Object[])) { // a list attribute (roles, tags)
      for (Object e : x instanceof Object[] arr ? Arrays.asList(arr) : (Collection<?>) x) { String a = str(e); if (a != null && vs.contains(a)) return true; }
      return false;
    }
    String a = str(x);
    return a != null && op.test(a, vs);
  }

  /** Weighted split [{value, weight}] (whole percents, sum 100) -> index by the bucket of ctx[by]; a missing id gets the first. */
  static int pick(List<Object> split, String key, Map<String, Object> ctx, String by) {
    Object id = ctx.get(by == null ? "userId" : by);
    if (!present(id)) return 0;
    int b = bucket(key, str(id)), n = 0;
    for (int i = 0; i < split.size(); i++) if (b < (n += integer(map(split.get(i)).get("weight")))) return i;
    return split.size() - 1;
  }

  /** Prerequisite values compare like JavaScript's ===: true is not 1; 1 and 1.0 are the same number. */
  static boolean scalarEq(Object a, Object b) {
    if (a instanceof Boolean || b instanceof Boolean) return Objects.equals(a, b);
    if (a instanceof Number x && b instanceof Number y) return x.doubleValue() == y.doubleValue();
    return a instanceof String && a.equals(b);
  }

  /** Evaluate one flag of a ruleset (flags = the ruleset's flags, for prerequisites). */
  public static Result evaluate(Map<String, Object> f, Map<String, Object> ctx, Map<String, Object> flags) { return evaluate(f, ctx, flags, 0, false); }

  /** held: the context is in the environment's holdout; it applies to this flag and every prerequisite (control value). */
  static Result evaluate(Map<String, Object> f, Map<String, Object> ctx, Map<String, Object> flags, int depth, boolean held) {
    Result r = evaluateRaw(f, ctx, flags, depth, held);
    if (held && f != null && Boolean.TRUE.equals(f.get("exp")) && f.containsKey("control") && exposed(r)) return Result.of(f.get("control"), "holdout");
    return r;
  }

  static Result evaluateRaw(Map<String, Object> f, Map<String, Object> ctx, Map<String, Object> flags, int depth, boolean held) {
    if (f == null) return Result.of(null, "missing");
    if (!Boolean.TRUE.equals(f.get("on"))) return Result.of(f.get("default"), "off");
    if (ctx == null) ctx = Map.of();
    if (flags == null) flags = Map.of();
    for (Object po : list(f.get("prereqs"))) {
      Map<String, Object> p = map(po);
      Result r = depth < 10 ? evaluate(map(flags.get((String) p.get("flag"))), ctx, flags, depth + 1, held) : Result.of(null, "missing");
      if (r.reason.equals("missing") || r.reason.equals("off") || r.reason.equals("prerequisite") || !scalarEq(r.value, p.get("value")))
        return new Result(f.get("default"), "prerequisite", -1, -1, (String) p.get("flag"));
    }
    String key = (String) f.get("key"), by = text(f.get("rolloutBy"));
    List<Object> rules = list(f.get("rules"));
    rule:
    for (int i = 0; i < rules.size(); i++) {
      Map<String, Object> r = map(rules.get(i));
      for (Object c : list(r.get("conditions"))) if (!match(map(c), ctx)) continue rule;
      List<Object> split = list(r.get("split"));
      if (!split.isEmpty()) { String rb = text(r.get("by")); int j = pick(split, key, ctx, rb != null ? rb : by); return new Result(map(split.get(j)).get("value"), "rule", i, j, null); }
      return new Result(r.get("serve"), "rule", i, -1, null);
    }
    List<Object> split = list(f.get("split"));
    if (!split.isEmpty()) { int j = pick(split, key, ctx, by); return new Result(map(split.get(j)).get("value"), "split", -1, j, null); }
    int rollout = integer(f.get("rollout"));
    if (rollout >= 100) return Result.of(f.get("value"), "on");
    Object id = ctx.get(by == null ? "userId" : by);
    return present(id) && bucket(key, str(id)) < rollout ? Result.of(f.get("value"), "rollout_in") : Result.of(f.get("default"), "rollout_out");
  }

  /** Experiments count people in a split or a rollout (fixed rules and targets don't). */
  public static boolean exposed(Result r) { return r.split >= 0 || r.reason.equals("rollout_in") || r.reason.equals("rollout_out"); }

  /**
   * Multi-context: nested maps become dotted attributes, two levels deep ({user: {key, plan}} -> user.key, user.plan);
   * user.key (or a single {kind: "user", key} context) becomes userId. On a clash a plain value wins over a nested one, then
   * keys in sorted order.
   */
  public static Map<String, Object> normalize(Map<String, ?> ctx) {
    Map<String, Object> out = new LinkedHashMap<>();
    if (ctx == null) return out;
    walk(ctx, "", 0, out);
    if (out.get("userId") == null) {
      if (out.get("user.key") != null) out.put("userId", out.get("user.key"));
      else if ("user".equals(ctx.get("kind")) && ctx.get("key") != null) out.put("userId", ctx.get("key"));
    }
    return out;
  }
  private static void walk(Map<String, ?> o, String pre, int depth, Map<String, Object> out) {
    List<String> ks = new ArrayList<>(o.keySet());
    Collections.sort(ks);
    for (String k : ks) { Object v = o.get(k); if (!(v instanceof Map) && !(!pre.isEmpty() && k.equals("kind")) && !out.containsKey(pre + k)) out.put(pre + k, v); }
    if (depth < 2) for (String k : ks) if (o.get(k) instanceof Map<?, ?> m) { @SuppressWarnings("unchecked") Map<String, ?> mm = (Map<String, ?>) m; walk(mm, pre + k + ".", depth + 1, out); }
  }

  /** Is this (normalized) context in the environment's holdout? By userId, in its own bucket (independent of every flag). */
  public static boolean heldOut(Map<String, Object> h, Map<String, Object> ctx) {
    Object id = ctx.get("userId");
    return h != null && present(id) && bucket("holdout:" + h.get("id"), str(id)) < integer(h.get("percent"));
  }

  /** Evaluate a flag of a whole ruleset ({holdout?, flags}) for a flat or nested context: normalize, evaluate, holdout. */
  public static Result evaluateIn(Map<String, Object> rs, String key, Map<String, ?> ctx) {
    Map<String, Object> n = normalize(ctx), flags = rs == null ? null : map(rs.get("flags"));
    if (flags == null) flags = Map.of();
    return evaluate(map(flags.get(key)), n, flags, 0, heldOut(rs == null ? null : map(rs.get("holdout")), n));
  }

  /** A ruleset from a project snapshot (GET /api/v1/snapshots/<project>: {envs: {env: ruleset}}), or the ruleset itself. */
  public static Map<String, Object> fromSnapshot(Object doc, String env) {
    Map<String, Object> d = map(doc), envs = d == null ? null : map(d.get("envs"));
    if (envs != null) { Map<String, Object> e = map(envs.get(env)); return e != null ? e : new LinkedHashMap<>(Map.of("flags", Map.of())); }
    return d != null ? d : new LinkedHashMap<>(Map.of("flags", Map.of()));
  }

  // ---- JSON (a small reader/writer so the SDK has no dependencies): objects → LinkedHashMap, arrays → ArrayList,
  // integers → Long, other numbers → Double ----
  public static Object parseJson(String s) { Json j = new Json(s); j.ws(); Object v = j.value(); j.ws(); if (j.i != s.length()) throw j.err(); return v; }
  private static final class Json {
    final String s; int i;
    Json(String s) { this.s = s; }
    IllegalArgumentException err() { return new IllegalArgumentException("bad JSON at " + i); }
    void ws() { while (i < s.length() && " \t\r\n".indexOf(s.charAt(i)) >= 0) i++; }
    Object value() {
      if (i >= s.length()) throw err();
      char c = s.charAt(i);
      if (c == '{') { i++; Map<String, Object> m = new LinkedHashMap<>(); ws(); if (s.charAt(i) == '}') { i++; return m; }
        for (;;) { ws(); String k = string(); ws(); if (s.charAt(i++) != ':') throw err(); ws(); m.put(k, value()); ws(); char d = s.charAt(i++); if (d == '}') return m; if (d != ',') throw err(); } }
      if (c == '[') { i++; List<Object> l = new ArrayList<>(); ws(); if (s.charAt(i) == ']') { i++; return l; }
        for (;;) { ws(); l.add(value()); ws(); char d = s.charAt(i++); if (d == ']') return l; if (d != ',') throw err(); } }
      if (c == '"') return string();
      if (s.startsWith("true", i)) { i += 4; return true; }
      if (s.startsWith("false", i)) { i += 5; return false; }
      if (s.startsWith("null", i)) { i += 4; return null; }
      int st = i;
      while (i < s.length() && "+-0123456789.eE".indexOf(s.charAt(i)) >= 0) i++;
      String n = s.substring(st, i);
      if (n.isEmpty()) throw err();
      if (n.matches("-?\\d{1,18}")) return Long.parseLong(n);
      return Double.parseDouble(n);
    }
    String string() {
      if (s.charAt(i++) != '"') throw err();
      StringBuilder b = new StringBuilder();
      for (;;) {
        char c = s.charAt(i++);
        if (c == '"') return b.toString();
        if (c != '\\') { b.append(c); continue; }
        char e = s.charAt(i++);
        switch (e) {
          case 'n' -> b.append('\n'); case 't' -> b.append('\t'); case 'r' -> b.append('\r'); case 'b' -> b.append('\b'); case 'f' -> b.append('\f');
          case 'u' -> { b.append((char) Integer.parseInt(s.substring(i, i + 4), 16)); i += 4; }
          default -> b.append(e);
        }
      }
    }
  }
  public static String toJson(Object v) { StringBuilder b = new StringBuilder(); write(b, v); return b.toString(); }
  private static void write(StringBuilder b, Object v) {
    if (v == null) b.append("null");
    else if (v instanceof String s) {
      b.append('"');
      for (char c : s.toCharArray()) {
        if (c == '"' || c == '\\') b.append('\\').append(c);
        else if (c < 0x20) b.append(String.format("\\u%04x", (int) c));
        else b.append(c);
      }
      b.append('"');
    } else if (v instanceof Double || v instanceof Float) b.append(str(((Number) v).doubleValue()));
    else if (v instanceof Number || v instanceof Boolean) b.append(v);
    else if (v instanceof Map<?, ?> m) { b.append('{'); boolean first = true; for (var e : m.entrySet()) { if (!first) b.append(','); first = false; write(b, String.valueOf(e.getKey())); b.append(':'); write(b, e.getValue()); } b.append('}'); }
    else if (v instanceof Collection<?> l) { b.append('['); boolean first = true; for (Object x : l) { if (!first) b.append(','); first = false; write(b, x); } b.append(']'); }
    else write(b, v.toString());
  }

  /**
   * The client: keeps the ruleset fresh in the background. snapshot(true) reads the project snapshot (point url at a relay or
   * an edge cache); summaries (default on) sends how often each flag served each value (counts only) every 5 s.
   */
  public static final class Client implements AutoCloseable {
    public static final class Builder {
      private final String key, project, env;
      private String url = "https://flags.vall.fyi";
      private Duration refresh = Duration.ofSeconds(30);
      private boolean stream = true, events = true, summaries = true, snapshot = false;
      Builder(String key, String project, String env) { this.key = key; this.project = project; this.env = env; }
      public Builder url(String u) { url = u.replaceAll("/+$", ""); return this; }
      public Builder refresh(Duration d) { refresh = d; return this; }
      public Builder stream(boolean b) { stream = b; return this; }
      public Builder events(boolean b) { events = b; return this; }
      public Builder summaries(boolean b) { summaries = b; return this; }
      public Builder snapshot(boolean b) { snapshot = b; return this; }
      public Client build() { return new Client(this); }
    }
    public static Builder builder(String key, String project, String env) { return new Builder(key, project, env); }

    private final Builder o;
    private final String path, projectPath;
    private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(10)).build();
    private final ScheduledExecutorService timers = Executors.newScheduledThreadPool(2, r -> { Thread t = new Thread(r, "vall-flags"); t.setDaemon(true); return t; });
    private volatile Map<String, Object> rules = new LinkedHashMap<>(Map.of("flags", Map.of()));
    private volatile String etag = "";
    private volatile boolean closed = false;
    private final Object fetchLock = new Object(), qlock = new Object();
    private List<Map<String, Object>> queue = new ArrayList<>();
    private volatile boolean retry;
    private final Set<String> seen = new HashSet<>();
    private Map<String, Integer> counts = new LinkedHashMap<>();
    private Thread listener;

    private Client(Builder o) {
      this.o = o;
      projectPath = enc(o.project);
      path = projectPath + "/" + enc(o.env);
      refresh();
      timers.scheduleWithFixedDelay(this::refresh, o.refresh.toMillis(), o.refresh.toMillis(), TimeUnit.MILLISECONDS);
      timers.scheduleWithFixedDelay(this::flush, 5, 5, TimeUnit.SECONDS);
      if (o.stream) { listener = new Thread(this::listen, "vall-flags-stream"); listener.setDaemon(true); listener.start(); }
    }
    private static String enc(String s) { return URLEncoder.encode(s, StandardCharsets.UTF_8).replace("+", "%20"); }
    private HttpRequest.Builder req(String url) {
      return HttpRequest.newBuilder(URI.create(url)).header("Authorization", "Bearer " + o.key).header("User-Agent", "vall-flags-java/" + VERSION);
    }

    public Map<String, Object> ruleset() { return rules; }

    /** Fetch the ruleset now (304 when unchanged). Failures keep the last ruleset. */
    public void refresh() {
      synchronized (fetchLock) {
        try {
          String src = o.url + "/api/v1/" + (o.snapshot ? "snapshots/" + projectPath : "rulesets/" + path);
          var b = req(src).timeout(Duration.ofSeconds(10)).GET();
          if (!etag.isEmpty()) b.header("If-None-Match", etag);
          HttpResponse<String> r = http.send(b.build(), HttpResponse.BodyHandlers.ofString());
          if (r.statusCode() == 200) { rules = fromSnapshot(parseJson(r.body()), o.env); etag = r.headers().firstValue("etag").orElse(""); }
          else if (r.statusCode() != 304) LOG.warning("flags: ruleset fetch returned " + r.statusCode() + ", keeping the last one");
        } catch (Exception e) {
          if (e instanceof InterruptedException) Thread.currentThread().interrupt();
          LOG.warning("flags: ruleset fetch failed, keeping the last one: " + e);
        }
      }
    }

    private void listen() {
      while (!closed) {
        try {
          HttpResponse<java.util.stream.Stream<String>> r = http.send(req(o.url + "/api/v1/stream/" + path).header("Accept", "text/event-stream").GET().build(), HttpResponse.BodyHandlers.ofLines());
          if (r.statusCode() == 200) r.body().takeWhile(l -> !closed).forEach(l -> { if (l.replace(" ", "").equals("event:changed")) timers.execute(this::refresh); });
        } catch (InterruptedException e) { return; } catch (Exception ignored) { /* unreachable: retry */ }
        try { Thread.sleep(5000); } catch (InterruptedException e) { return; }
      }
    }

    private void enqueue(Map<String, Object> ev) {
      if (!o.events) return;
      int n;
      synchronized (qlock) { if (queue.size() < 10000) queue.add(ev); n = queue.size(); }
      if (n >= 100 && !retry) timers.execute(this::flush);
    }
    private boolean once(String k) {
      synchronized (qlock) { if (seen.size() > 50000) seen.clear(); return seen.add(k); }
    }
    private static Map<String, Object> ev(Object... kv) { Map<String, Object> m = new LinkedHashMap<>(); for (int i = 0; i < kv.length; i += 2) m.put((String) kv[i], kv[i + 1]); return m; }

    /** Evaluate one flag for a flat or nested context (multi-context, holdout); reports experiment events and counts. */
    public Result evaluate(String key, Map<String, ?> ctx) {
      Map<String, Object> rs = rules, n = normalize(ctx), flags = map(rs.get("flags"));
      Result r = evaluateIn(rs, key, n);
      Map<String, Object> f = flags == null ? null : map(flags.get(key));
      Object id = n.get("userId");
      if (f != null && o.events && o.summaries) {
        String c = key + "\u0000" + toJson(r.value);
        synchronized (qlock) { if (counts.size() < 5000 || counts.containsKey(c)) counts.merge(c, 1, Integer::sum); }
      }
      long now = System.currentTimeMillis();
      if (r.reason.equals("holdout")) { if (once("\u0000holdout\u0000" + str(id))) enqueue(ev("type", "holdout", "userId", str(id), "ts", now)); }
      else if (f != null && Boolean.TRUE.equals(f.get("exp")) && present(id) && exposed(r) && once(key + "\u0000" + str(id) + "\u0000" + toJson(r.value)))
        enqueue(ev("type", "exposure", "flag", key, "value", r.value, "userId", str(id), "ts", now));
      return r;
    }
    public boolean bool(String key, Map<String, ?> ctx, boolean fallback) { return evaluate(key, ctx).value instanceof Boolean b ? b : fallback; }
    public String string(String key, Map<String, ?> ctx, String fallback) { return evaluate(key, ctx).value instanceof String s ? s : fallback; }
    public double number(String key, Map<String, ?> ctx, double fallback) { return evaluate(key, ctx).value instanceof Number x ? x.doubleValue() : fallback; }
    /** The value as parsed JSON (Map, List, String, Long, Double, Boolean), or fallback. */
    public Object json(String key, Map<String, ?> ctx, Object fallback) { Result r = evaluate(key, ctx); return r.reason.equals("missing") || r.value == null ? fallback : r.value; }

    /** A goal reached by the context's userId (e.g. "signup"), for experiments; value may be null (e.g. revenue). */
    public void track(String event, Map<String, ?> ctx, Double value) {
      Object id = normalize(ctx).get("userId");
      if (!present(id)) return;
      Map<String, Object> e = ev("type", "track", "event", event, "userId", str(id), "ts", System.currentTimeMillis());
      if (value != null) e.put("value", value);
      enqueue(e);
    }

    /** Send queued events now (also every 5 s and on close). Only userIds, values and counts leave the process. While Flags is
     *  away or busy they wait and are tried again, up to 10,000. */
    public void flush() {
      while (true) {
        List<Map<String, Object>> batch;
        synchronized (qlock) {
          if (!retry) {
            for (var e : counts.entrySet()) { String[] kv = e.getKey().split("\u0000", 2); queue.add(ev("type", "summary", "flag", kv[0], "value", parseJson(kv[1]), "n", e.getValue())); }
            counts = new LinkedHashMap<>();
          }
          if (queue.isEmpty()) return;
          batch = new ArrayList<>(queue.subList(0, Math.min(500, queue.size())));
          queue = new ArrayList<>(queue.subList(batch.size(), queue.size()));
        }
        int status = 0;
        try {
          status = http.send(req(o.url + "/api/v1/events/" + path).timeout(Duration.ofSeconds(10)).header("Content-Type", "application/json")
              .POST(HttpRequest.BodyPublishers.ofString(toJson(Map.of("events", batch)))).build(), HttpResponse.BodyHandlers.discarding()).statusCode();
          if (status >= 400) LOG.warning("flags: events returned " + status);
        } catch (Exception e) {
          if (e instanceof InterruptedException) Thread.currentThread().interrupt();
          LOG.warning("flags: events not sent: " + e);
        }
        synchronized (qlock) {
          retry = status == 0 || status == 429 || status >= 500;
          if (retry) { batch.addAll(queue); queue = batch; return; }
        }
      }
    }

    @Override public void close() {
      flush();
      closed = true;
      timers.shutdownNow();
      if (listener != null) listener.interrupt();
    }
  }
}
