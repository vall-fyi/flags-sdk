# Python SDK against the shared vectors: python3 -I python/test_vall_flags.py
import importlib.util, json, os, sys
here = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("vall_flags", os.path.join(here, "vall_flags.py"))
vf = importlib.util.module_from_spec(spec); spec.loader.exec_module(vf)
V = json.load(open(os.path.join(here, "..", "testdata", "vectors.json")))
bad = 0
for c in V["cases"]:
    got = vf.evaluate(V["flags"].get(c["flag"]), c["ctx"])
    want = dict(c["expect"]); want.setdefault("value", None)
    if got != want: bad += 1; print("FAIL", c["flag"], c["ctx"], got, "!=", want)
for b in V["buckets"]:
    if vf.bucket(b["key"], b["id"]) != b["expect"]: bad += 1; print("FAIL bucket", b)
f = dict(V["flags"]["new-checkout"], rules=[])
n = sum(1 for i in range(V["rollout"]["n"]) if vf.evaluate(f, {"userId": "user-%d" % i})["value"])
if n != V["rollout"]["expect"]: bad += 1; print("FAIL rollout", n)
print("python sdk: %d cases, %s" % (len(V["cases"]) + len(V["buckets"]) + 1, "FAILED %d" % bad if bad else "ok"))
sys.exit(1 if bad else 0)
