# Python SDK against the shared vectors: python3 -I test/sdk_test.py
import importlib.util, json, os, sys
here = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("vall_flags", os.path.join(here, "vall_flags.py"))
vf = importlib.util.module_from_spec(spec); spec.loader.exec_module(vf)
V = json.load(open(os.path.join(here, "..", "testdata", "vectors.json")))
bad = 0
for c in V["cases"]:
    got = vf.evaluate(V["flags"].get(c["flag"]), c["ctx"], V["flags"])
    want = dict(c["expect"]); want.setdefault("value", None)
    if got != want: bad += 1; print("FAIL", c["flag"], c["ctx"], got, "!=", want)
for b in V["buckets"]:
    if vf.bucket(b["key"], b["id"]) != b["expect"]: bad += 1; print("FAIL bucket", b)
f = dict(V["flags"]["new-checkout"], rules=[])
n = sum(1 for i in range(V["rollout"]["n"]) if vf.evaluate(f, {"userId": "user-%d" % i})["value"])
if n != V["rollout"]["expect"]: bad += 1; print("FAIL rollout", n)
for c in V["contexts"]:
    if vf.normalize(c["ctx"]) != c["expect"]: bad += 1; print("FAIL normalize", c["ctx"], vf.normalize(c["ctx"]))
RS = V["rulesets"]
for c in RS["cases"]:
    got = vf.evaluate_in(RS["ruleset"], c["flag"], c["ctx"])
    want = dict(c["expect"]); want.setdefault("value", None)
    if got != want: bad += 1; print("FAIL ruleset", c["flag"], c["ctx"], got, "!=", want)

# The client against a local server: snapshot, holdout events (once), exposures and summaries.
import http.server, threading
posts, gets, up = [], [], False
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_GET(self):
        gets.append(self.path)
        body = json.dumps({"project": "p", "version": "1", "envs": {"prod": RS["ruleset"]}}).encode()
        self.send_response(200); self.send_header("ETag", '"1"'); self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
    def do_POST(self):
        global up
        events = json.loads(self.rfile.read(int(self.headers["Content-Length"])))["events"]
        if up: posts.extend(events)
        self.send_response(202 if up else 503); up = True  # the first meets a restart: its events must arrive all the same, once
        self.send_header("Content-Length", "0"); self.end_headers()
srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
threading.Thread(target=srv.serve_forever, daemon=True).start()
cl = vf.Flags("k", "p", "prod", url="http://127.0.0.1:%d" % srv.server_address[1], stream=False, refresh=1e9, snapshot=True)
held = next(c for c in RS["cases"] if c["flag"] == "exp-copy" and c["expect"]["reason"] == "holdout")
inexp = next(c for c in RS["cases"] if c["flag"] == "exp-copy" and c["expect"]["reason"] == "split")
for _ in range(3):
    cl.string("exp-copy", held["ctx"]); cl.string("exp-copy", inexp["ctx"])
cl.bool("org-plan", {"organization": {"plan": "team"}})
cl.track("signup", {"user": {"key": "u5"}}, float("nan"))
cl.flush(); cl.close(); srv.shutdown()
by = lambda t: [p for p in posts if p["type"] == t]
checks = [
    (gets[:1] == ["/api/v1/snapshots/p"], "reads the snapshot"),
    ([p["userId"] for p in by("holdout")] == [held["ctx"]["user"]["key"]], "holdout event once"),
    ([(p["flag"], p["userId"]) for p in by("exposure")] == [("exp-copy", inexp["ctx"]["user"]["key"])], "one exposure"),
    (len(by("track")) == 1 and by("track")[0]["userId"] == "u5" and "value" not in by("track")[0], "track with a nested context; NaN is no value"),
    (sum(p["n"] for p in by("summary") if p["flag"] == "exp-copy") == 6 and any(p["flag"] == "org-plan" and p["value"] is True and p["n"] == 1 for p in by("summary")), "summaries"),
]
for good, what in checks:
    if not good: bad += 1; print("FAIL client:", what, posts)

print("python sdk: %d cases, %s" % (len(V["cases"]) + len(V["buckets"]) + len(V["contexts"]) + len(RS["cases"]) + 6, "FAILED %d" % bad if bad else "ok"))
sys.exit(1 if bad else 0)
