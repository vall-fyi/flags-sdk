"""vAll Flags SDK for Python: local evaluation from a cached ruleset, standard library only (Python 3.8+).

Download: curl -o vall_flags.py https://flags.vall.fyi/sdk/flags.py

    import os, vall_flags
    flags = vall_flags.Flags(key=os.environ["VALL_FLAGS_KEY"], project="shop", env="prod")
    if flags.bool("new-checkout", {"userId": "u_42", "plan": "pro"}):
        ...

The ruleset is downloaded once, refreshed on push (server-sent events) and every 30 s (ETag). Checks never make a network
call; context attributes never leave your process. If Flags is unreachable the last ruleset keeps serving. Same evaluation
as the JS SDK (https://flags.vall.fyi/sdk.js) and the server.
"""
import json
import logging
import math
import threading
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


def _str(v):
    """Like JavaScript's String(): True -> "true", 18.0 -> "18"."""
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, float) and v.is_integer() and abs(v) < 1e21:
        return str(int(v))
    return str(v)


def _num(s):
    s = s.strip()
    if not s:
        return None
    try:
        f = float(s)
    except ValueError:
        return None
    return None if math.isnan(f) else f


def _gt(a, v):
    x, y = _num(a), _num(v[0]) if v else None
    return x is not None and y is not None and x > y


def _lt(a, v):
    x, y = _num(a), _num(v[0]) if v else None
    return x is not None and y is not None and x < y


OPS = {
    "in": lambda a, v: a in v,
    "not_in": lambda a, v: a not in v,
    "contains": lambda a, v: any(x in a for x in v),
    "starts_with": lambda a, v: any(a.startswith(x) for x in v),
    "ends_with": lambda a, v: any(a.endswith(x) for x in v),
    "gt": _gt,
    "lt": _lt,
}


def _match(c, ctx):
    a = ctx.get(c["attr"])
    op = OPS.get(c["op"])
    return a is not None and op is not None and bool(op(_str(a), c["values"]))


def evaluate(f, ctx=None):
    """Evaluate one flag: off -> default; the first rule whose conditions all match -> its value; else the rollout
    percentage of ids (ctx[rolloutBy], default userId) -> value, the rest -> default. Returns {"value", "reason"[, "rule"]}."""
    ctx = ctx or {}
    if not f:
        return {"value": None, "reason": "missing"}
    if not f["on"]:
        return {"value": f["default"], "reason": "off"}
    for i, r in enumerate(f["rules"]):
        if all(_match(c, ctx) for c in r.get("conditions", [r])):
            return {"value": r["serve"], "reason": "rule", "rule": i}
    if f["rollout"] >= 100:
        return {"value": f["value"], "reason": "on"}
    id = ctx.get(f.get("rolloutBy") or "userId")
    if id is not None and _str(id) != "" and bucket(f["key"], _str(id)) < f["rollout"]:
        return {"value": f["value"], "reason": "rollout_in"}
    return {"value": f["default"], "reason": "rollout_out"}


class Flags:
    def __init__(self, key, project, env, url="https://flags.vall.fyi", refresh=30.0, stream=True):
        self._key, self._url, self._refresh_every = key, url.rstrip("/"), refresh
        self._path = urllib.parse.quote(project, safe="") + "/" + urllib.parse.quote(env, safe="")
        self._rules, self._etag, self._lock = {"flags": {}}, "", threading.Lock()
        self._stop = threading.Event()
        self._stream = None
        self.refresh()
        threading.Thread(target=self._poll, daemon=True).start()
        if stream:
            threading.Thread(target=self._listen, daemon=True).start()

    def _req(self, kind, headers=None):
        return urllib.request.Request("%s/api/v1/%s/%s" % (self._url, kind, self._path),
                                      headers={"Authorization": "Bearer " + self._key, "User-Agent": "vall-flags-python/0.2", **(headers or {})})

    def refresh(self):
        """Fetch the ruleset now (304 when unchanged). Failures keep the last ruleset."""
        try:
            with urllib.request.urlopen(self._req("rulesets", {"If-None-Match": self._etag} if self._etag else {}), timeout=10) as r:
                rules, etag = json.load(r), r.headers.get("ETag", "")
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

    def close(self):
        self._stop.set()
        try:
            if self._stream:
                self._stream.close()
        except Exception:
            pass

    @property
    def ruleset(self):
        return self._rules

    def evaluate(self, key, ctx=None):
        with self._lock:
            f = self._rules["flags"].get(key)
        return evaluate(f, ctx)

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
