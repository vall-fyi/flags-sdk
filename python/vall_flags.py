"""vAll Flags SDK for Python: local evaluation from a cached ruleset, standard library only (Python 3.8+).

Download: curl -o vall_flags.py https://flags.vall.fyi/sdk/flags.py

    import os, vall_flags
    flags = vall_flags.Flags(key=os.environ["VALL_FLAGS_API_KEY"], project="shop", env="prod")
    if flags.bool("new-checkout", {"userId": "u_42", "plan": "pro"}):
        ...

The ruleset is downloaded once, refreshed on push (server-sent events) and every 30 s (ETag). Checks never make a network
call; context attributes never leave your process. If Flags is unreachable the last ruleset keeps serving. Same evaluation
as the JS SDK (https://flags.vall.fyi/sdk.js) and the server.
"""
import json
import logging
import math
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

log = logging.getLogger("vall_flags")


def bucket(key, id):
    """Stable bucket 0-99 for a flag key and an id (FNV-1a, 32 bit, over UTF-16 code units like JavaScript)."""
    h = 0x811C9DC5
    data = (key + ":" + id).encode("utf-16-le")
    for i in range(0, len(data), 2):
        h ^= data[i] | (data[i + 1] << 8)
        h = (h * 0x01000193) & 0xFFFFFFFF
    return h % 100


def _jsnum(x):
    """A float written as JavaScript writes numbers: 18, 1.5, 1e-7, 1.5e+21 (from the shortest round-trip digits)."""
    if x == 0:
        return "0"
    m, _, e = repr(abs(x)).partition("e")
    i, _, f = m.partition(".")
    d = (i + f).lstrip("0")
    n = len(i) + int(e or 0) - (len(i + f) - len((i + f).lstrip("0")))  # digits d, value = 0.d * 10**n
    d = d.rstrip("0")
    k, sign = len(d), "-" if x < 0 else ""
    if k <= n <= 21:
        return sign + d + "0" * (n - k)
    if 0 < n <= 21:
        return sign + d[:n] + "." + d[n:]
    if -6 < n <= 0:
        return sign + "0." + "0" * -n + d
    return sign + d[0] + ("." + d[1:] if k > 1 else "") + "e" + ("-" if n - 1 < 0 else "+") + str(abs(n - 1))


def _str(v):
    """An attribute as the string conditions compare: strings as they are, booleans "true"/"false", numbers as JavaScript
    writes them (18, 1.5, 1e-7). Anything else (lists, dicts, None) isn't a scalar: None, and it never matches."""
    if isinstance(v, str):
        return v
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, int):
        return str(v) if abs(v) < 2**53 else _jsnum(float(v))
    if isinstance(v, float) and math.isfinite(v):
        return _jsnum(v)
    return None


# Numbers in gt/lt: ASCII decimal, optional sign, fraction and exponent, spaces around. No underscores, hex, inf or blank.
_NUM = re.compile(r"[ \t\n\r]*[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?[ \t\n\r]*")


def _num(s):
    return float(s.strip(" \t\n\r")) if isinstance(s, str) and _NUM.fullmatch(s) else None


def _gt(a, v):
    x, y = _num(a), _num(v[0]) if v else None
    return x is not None and y is not None and x > y


def _lt(a, v):
    x, y = _num(a), _num(v[0]) if v else None
    return x is not None and y is not None and x < y


_SEM = re.compile(r"^v?(\d{1,9})(?:\.(\d{1,9}))?(?:\.(\d{1,9}))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$", re.ASCII)
_TIME = re.compile(r"^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})?)?$", re.ASCII)
_RX = {}


def semver(s):
    """Semantic version "1.2.3", "v1.2", "1.2.3-beta.1" (build metadata ignored) -> (major, minor, patch, pre) or None."""
    m = _SEM.match(s.strip())
    if not m:
        return None
    return (int(m.group(1)), int(m.group(2) or 0), int(m.group(3) or 0), m.group(4).split(".") if m.group(4) else [])


def semver_cmp(a, b):
    """-1, 0 or 1 by semver precedence (a prerelease sorts before its release)."""
    for i in range(3):
        if a[i] != b[i]:
            return -1 if a[i] < b[i] else 1
    x, y = a[3], b[3]
    if not x or not y:
        return 0 if len(x) == len(y) else (-1 if x else 1)
    for p, q in zip(x, y):
        pd, qd = p.isascii() and p.isdigit(), q.isascii() and q.isdigit()
        if pd and qd:
            if int(p) != int(q):
                return -1 if int(p) < int(q) else 1
        elif pd != qd:
            return -1 if pd else 1
        elif p != q:
            return -1 if p < q else 1
    return 0 if len(x) == len(y) else (-1 if len(x) < len(y) else 1)


def _month_days(y, m):
    return (29 if y % 4 == 0 and (y % 100 != 0 or y % 400 == 0) else 28) if m == 2 else 30 if m in (4, 6, 9, 11) else 31


def _days(y, m, d):
    """Days since 1970-01-01."""
    if m <= 2:
        y -= 1
    era = y // 400
    yoe = y - era * 400
    doy = (153 * ((m + 9) % 12) + 2) // 5 + d - 1
    return era * 146097 + yoe * 365 + yoe // 4 - yoe // 100 + doy - 719468


def when(s):
    """A time: epoch milliseconds (digits) or ISO "2026-12-24", "2026-12-24T09:00", "...:30.5Z", "...+01:00" (no zone = UTC) -> ms or None."""
    s = s.strip()
    if s.isascii() and s.isdigit() and len(s) <= 15:
        return int(s)
    m = _TIME.match(s)
    if not m:
        return None
    y, mo, d = int(m.group(1)), int(m.group(2)), int(m.group(3))
    h, mi, se = int(m.group(4) or 0), int(m.group(5) or 0), int(m.group(6) or 0)
    if y < 1000 or not 1 <= mo <= 12 or not 1 <= d <= _month_days(y, mo) or h > 23 or mi > 59 or se > 59:
        return None
    ms = int((m.group(7) + "00")[:3]) if m.group(7) else 0
    z, off = m.group(8), 0
    if z and z != "Z":
        if int(z[1:3]) > 18 or int(z[4:]) > 59:
            return None
        off = (int(z[1:3]) * 60 + int(z[4:])) * 60000 * (-1 if z[0] == "-" else 1)
    return (_days(y, mo, 1) + d - 1) * 86400000 + h * 3600000 + mi * 60000 + se * 1000 + ms - off


def _anchors(p):
    """$ outside a class -> \\Z: in JavaScript $ is only the end of the text, in Python it also matches before a final newline."""
    out, cls, i = [], False, 0
    while i < len(p):
        c = p[i]
        if c == "\\":
            out.append(p[i:i + 2])
            i += 2
            continue
        if c == "[":
            cls = True
        elif c == "]":
            cls = False
        out.append("\\Z" if c == "$" and not cls else c)
        i += 1
    return "".join(out)


def _rx(p):
    """Compiled once (None if invalid). The server refuses lookaround and backreferences, so JS, Go and Python agree."""
    if p not in _RX:
        if len(_RX) > 500:
            _RX.clear()
        try:
            _RX[p] = re.compile(_anchors(p), re.ASCII)
        except re.error:
            _RX[p] = None
    return _RX[p]


def _sv(a, v, f):
    x, y = semver(a), semver(v[0]) if v else None
    return x is not None and y is not None and f(semver_cmp(x, y))


def _tm(a, v, f):
    x, y = when(a), when(v[0]) if v else None
    return x is not None and y is not None and f(x - y)


OPS = {
    "in": lambda a, v: a in v,
    "has_any": lambda a, v: a in v,
    "not_in": lambda a, v: a not in v,
    "contains": lambda a, v: any(x in a for x in v),
    "starts_with": lambda a, v: any(a.startswith(x) for x in v),
    "ends_with": lambda a, v: any(a.endswith(x) for x in v),
    "gt": _gt,
    "lt": _lt,
    "matches": lambda a, v: any(_rx(x) is not None and _rx(x).search(a) is not None for x in v),
    "semver_eq": lambda a, v: semver(a) is not None and any(semver(y) is not None and semver_cmp(semver(a), semver(y)) == 0 for y in v),
    "semver_gt": lambda a, v: _sv(a, v, lambda d: d > 0),
    "semver_lt": lambda a, v: _sv(a, v, lambda d: d < 0),
    "before": lambda a, v: _tm(a, v, lambda d: d < 0),
    "after": lambda a, v: _tm(a, v, lambda d: d > 0),
}


def _match(c, ctx):
    x, op = ctx.get(c["attr"]), OPS.get(c["op"])
    if c["op"] == "has_any" and isinstance(x, (list, tuple)):  # a list attribute (roles, tags): one item among the values
        return any(a is not None and a in c["values"] for a in map(_str, x))
    a = _str(x)
    return a is not None and op is not None and bool(op(a, c["values"]))


def _pick(split, key, ctx, by):
    """Weighted split [{value, weight}] (whole percents, sum 100) -> index by the bucket of ctx[by]; a missing id gets the first."""
    id = ctx.get(by or "userId")
    if not _str(id):
        return 0
    b, n = bucket(key, _str(id)), 0
    for i, v in enumerate(split):
        n += v["weight"]
        if b < n:
            return i
    return len(split) - 1


def _scalar(a, b):
    """Prerequisite values compare like JavaScript's ===: true is not 1."""
    if isinstance(a, bool) or isinstance(b, bool):
        return isinstance(a, bool) and isinstance(b, bool) and a == b
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        return a == b
    return isinstance(a, str) and isinstance(b, str) and a == b


def evaluate(f, ctx=None, flags=None, _depth=0, held=False):
    """Evaluate one flag (see _evaluate). held: the context is in the environment's holdout (see evaluate_in); it applies to
    this flag and to every prerequisite: a flag in a running experiment that would count the person serves its control."""
    r = _evaluate(f, ctx, flags, _depth, held)
    if held and f and f.get("exp") and "control" in f and exposed(r):
        return {"value": f["control"], "reason": "holdout"}
    return r


def _evaluate(f, ctx, flags, _depth, held):
    """Evaluate one flag of a ruleset (flags = the ruleset's flags, for prerequisites): off -> default; a prerequisite flag
    that is off or doesn't serve the required value -> default; the first rule whose conditions all match -> its value (or
    one of its split's values); else the flag's split, or the rollout percentage of ids (ctx[rolloutBy], default userId) ->
    value, the rest -> default. Returns {"value", "reason"[, "rule"][, "split"][, "prerequisite"]}."""
    ctx, flags = ctx or {}, flags or {}
    if not f:
        return {"value": None, "reason": "missing"}
    if not f["on"]:
        return {"value": f["default"], "reason": "off"}
    for p in f.get("prereqs") or []:
        r = evaluate(flags.get(p["flag"]), ctx, flags, _depth + 1, held) if _depth < 10 else {"reason": "missing"}
        if r["reason"] in ("missing", "off", "prerequisite") or not _scalar(r.get("value"), p["value"]):
            return {"value": f["default"], "reason": "prerequisite", "prerequisite": p["flag"]}
    for i, r in enumerate(f["rules"]):
        if all(_match(c, ctx) for c in r["conditions"]):
            if r.get("split"):
                j = _pick(r["split"], f["key"], ctx, r.get("by") or f.get("rolloutBy"))
                return {"value": r["split"][j]["value"], "reason": "rule", "rule": i, "split": j}
            return {"value": r["serve"], "reason": "rule", "rule": i}
    if f.get("split"):
        j = _pick(f["split"], f["key"], ctx, f.get("rolloutBy"))
        return {"value": f["split"][j]["value"], "reason": "split", "split": j}
    if f["rollout"] >= 100:
        return {"value": f["value"], "reason": "on"}
    id = ctx.get(f.get("rolloutBy") or "userId")
    if _str(id) and bucket(f["key"], _str(id)) < f["rollout"]:
        return {"value": f["value"], "reason": "rollout_in"}
    return {"value": f["default"], "reason": "rollout_out"}


def exposed(r):
    """Experiments count people in a split or a rollout (fixed rules and targets don't)."""
    return r.get("split") is not None or r["reason"] in ("rollout_in", "rollout_out")


def normalize(ctx):
    """Multi-context: nested dicts become dotted attributes, two levels deep ({"user": {"key", "plan"}, "organization":
    {"plan"}} -> user.key, user.plan, organization.plan); user.key (or a single {"kind": "user", "key"} context) becomes
    userId. A flat context passes through unchanged. On a clash a plain value wins over a nested one, then sorted keys."""
    if not isinstance(ctx, dict):
        return {}
    out = {}

    def walk(o, pre, depth):
        ks = sorted(o)
        for k in ks:
            v = o[k]
            if not isinstance(v, dict) and not (pre and k == "kind") and (pre + k) not in out:
                out[pre + k] = v
        if depth < 2:
            for k in ks:
                if isinstance(o[k], dict):
                    walk(o[k], pre + k + ".", depth + 1)
    walk(ctx, "", 0)
    if out.get("userId") is None:
        if out.get("user.key") is not None:
            out["userId"] = out["user.key"]
        elif ctx.get("kind") == "user" and ctx.get("key") is not None:
            out["userId"] = ctx["key"]
    return out


def held_out(h, ctx):
    """Is this (normalized) context in the environment's holdout? By userId, in its own bucket (independent of every flag)."""
    uid = ctx.get("userId")
    return bool(h) and bool(_str(uid)) and bucket("holdout:" + h["id"], _str(uid)) < h["percent"]


def evaluate_in(rs, key, ctx=None):
    """Evaluate a flag of a whole ruleset ({"holdout"?, "flags"}) for a flat or nested context: normalize, evaluate, and keep
    a held-out person out of experiments (a flag in a running experiment that would count them gets its control value)."""
    ctx, flags = normalize(ctx or {}), (rs or {}).get("flags") or {}
    return evaluate(flags.get(key), ctx, flags, 0, held_out((rs or {}).get("holdout"), ctx))


def from_snapshot(doc, env):
    """A ruleset from a project snapshot (GET /api/v1/snapshots/<project>: {"envs": {env: ruleset}}), or the ruleset itself."""
    if isinstance(doc, dict) and isinstance(doc.get("envs"), dict):
        return doc["envs"].get(env) or {"flags": {}}
    return doc or {"flags": {}}


class Flags:
    """snapshot=True reads the project snapshot (GET /api/v1/snapshots/<project>) and serves env from it: point url at a relay
    or an edge cache. summaries (default on) sends how often each flag served each value (counts only) every 5 s."""

    def __init__(self, key, project, env, url="https://flags.vall.fyi", refresh=30.0, stream=True, events=True, summaries=True, snapshot=False):
        self._key, self._url, self._refresh_every = key, url.rstrip("/"), refresh
        self._env, self._snapshot, self._summaries, self._counts = env, snapshot, summaries, {}
        self._project = urllib.parse.quote(project, safe="")
        self._path = self._project + "/" + urllib.parse.quote(env, safe="")
        self._rules, self._etag, self._lock = {"flags": {}}, "", threading.Lock()
        self._fetch = threading.Lock()  # one refresh at a time: a poll and a push can overlap; an older response must not land last
        self._stop = threading.Event()
        self._stream = None
        # Experiments: exposures of flags marked "exp" (once per userId and value) and track() goals, sent every 5 s or at 100.
        self._events, self._queue, self._retry, self._seen, self._qlock = events, [], False, set(), threading.Lock()
        self.refresh()
        threading.Thread(target=self._poll, daemon=True).start()
        threading.Thread(target=self._send_loop, daemon=True).start()
        if stream:
            threading.Thread(target=self._listen, daemon=True).start()

    def _req(self, kind, headers=None):
        path = self._project if kind == "snapshots" else self._path
        return urllib.request.Request("%s/api/v1/%s/%s" % (self._url, kind, path),
                                      headers={"Authorization": "Bearer " + self._key, "User-Agent": "vall-flags-python/0.5", **(headers or {})})

    def refresh(self):
        """Fetch the ruleset now (304 when unchanged). Failures keep the last ruleset."""
        with self._fetch:
            self._refresh()

    def _refresh(self):
        try:
            kind = "snapshots" if self._snapshot else "rulesets"
            with urllib.request.urlopen(self._req(kind, {"If-None-Match": self._etag} if self._etag else {}), timeout=10) as r:
                rules, etag = from_snapshot(json.load(r), self._env), r.headers.get("ETag", "")
            with self._lock:
                self._rules, self._etag = rules, etag
        except urllib.error.HTTPError as e:
            if e.code != 304:
                log.warning("flags: ruleset fetch returned %s, keeping the last one", e.code)
        except Exception as e:  # unreachable: keep serving
            log.warning("flags: ruleset fetch failed, keeping the last one: %s", e)

    def _poll(self):
        while not self._stop.wait(self._refresh_every):
            self.refresh()

    def _listen(self):
        while not self._stop.is_set():
            try:
                with urllib.request.urlopen(self._req("stream", {"Accept": "text/event-stream"})) as r:
                    self._stream = r
                    for line in r:
                        if self._stop.is_set():
                            return
                        if line.decode("utf-8", "replace").strip().replace(" ", "") == "event:changed":
                            self.refresh()
            except Exception:
                pass
            self._stop.wait(5)

    def _send_loop(self):
        while not self._stop.wait(5):
            self.flush()

    def _enqueue(self, ev):
        if not self._events:
            return
        with self._qlock:
            if len(self._queue) < 10000:
                self._queue.append(ev)
            n = len(self._queue)
        if n >= 100 and not self._retry:
            threading.Thread(target=self.flush, daemon=True).start()

    def track(self, event, ctx=None, value=None):
        """A goal reached by ctx["userId"] (e.g. "signup"), for experiments; value is optional (e.g. revenue)."""
        uid = normalize(ctx or {}).get("userId")
        if not _str(uid):
            return
        ev = {"type": "track", "event": str(event), "userId": _str(uid), "ts": int(time.time() * 1000)}
        if value is not None and math.isfinite(float(value)):  # JSON has no NaN: the whole batch would be lost
            ev["value"] = float(value)
        self._enqueue(ev)

    def flush(self):
        """Send queued exposures and goals now (only userIds and values leave the process). While Flags is away or busy they
        wait and are tried again every 5 s, up to 10,000."""
        while True:
            with self._qlock:
                if not self._retry:
                    for (flag, value), n in self._counts.items():
                        self._queue.append({"type": "summary", "flag": flag, "value": json.loads(value), "n": n})
                    self._counts = {}
                batch, self._queue = self._queue[:500], self._queue[500:]
            if not batch:
                return
            req = urllib.request.Request("%s/api/v1/events/%s" % (self._url, self._path), data=json.dumps({"events": batch}).encode(), method="POST",
                                         headers={"Authorization": "Bearer " + self._key, "Content-Type": "application/json", "User-Agent": "vall-flags-python/0.5"})
            retry = False
            try:
                urllib.request.urlopen(req, timeout=10).close()
            except Exception as e:
                code = getattr(e, "code", 0)
                retry = code == 0 or code == 429 or code >= 500
                log.warning("flags: events not sent%s: %s", ", trying again" if retry else "", e)
            with self._qlock:
                self._retry = retry
                if retry:
                    self._queue = batch + self._queue
                    return

    def close(self):
        self.flush()
        self._stop.set()
        try:
            if self._stream:
                self._stream.close()
        except Exception:
            pass

    @property
    def ruleset(self):
        return self._rules

    def _once(self, k):
        with self._qlock:
            if k in self._seen:
                return False
            if len(self._seen) > 50000:
                self._seen.clear()
            self._seen.add(k)
            return True

    def evaluate(self, key, ctx=None):
        with self._lock:
            rs = self._rules  # replaced whole on refresh
        ctx = normalize(ctx or {})
        r = evaluate_in(rs, key, ctx)
        f, uid = rs["flags"].get(key), ctx.get("userId")
        if f and self._summaries and self._events:
            c = (key, json.dumps(r.get("value"), separators=(",", ":")))
            with self._qlock:
                if len(self._counts) < 5000 or c in self._counts:
                    self._counts[c] = self._counts.get(c, 0) + 1
        if r["reason"] == "holdout":
            if self._once("\0holdout\0" + _str(uid)):
                self._enqueue({"type": "holdout", "userId": _str(uid), "ts": int(time.time() * 1000)})
        elif f and f.get("exp") and _str(uid) and exposed(r):
            if self._once("%s\0%s\0%s" % (key, _str(uid), json.dumps(r["value"], separators=(",", ":")))):
                self._enqueue({"type": "exposure", "flag": key, "value": r["value"], "userId": _str(uid), "ts": int(time.time() * 1000)})
        return r

    def _get(self, key, ctx, fallback, types):
        r = self.evaluate(key, ctx)
        v = r["value"]
        if r["reason"] == "missing" or (types and (not isinstance(v, types) or (bool not in types and isinstance(v, bool)))):
            return fallback
        return v

    def bool(self, key, ctx=None, fallback=False):
        return self._get(key, ctx, fallback, (bool,))

    def string(self, key, ctx=None, fallback=""):
        return self._get(key, ctx, fallback, (str,))

    def number(self, key, ctx=None, fallback=0):
        return self._get(key, ctx, fallback, (int, float))

    def json(self, key, ctx=None, fallback=None):
        return self._get(key, ctx, fallback, None)
