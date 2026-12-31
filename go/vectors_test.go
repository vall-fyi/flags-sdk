// Go SDK against the shared vectors (run by test/e2e.ts in a golang container: flags.go + this file + vectors.json).
package flags

import (
	"encoding/json"
	"fmt"
	"math"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"sync"
	"testing"
)

type vcase struct {
	Flag   string         `json:"flag"`
	Ctx    map[string]any `json:"ctx"`
	Expect map[string]any `json:"expect"`
}

func same(r Result, want map[string]any) bool {
	rule, split := -1, -1
	if x, ok := want["rule"].(float64); ok {
		rule = int(x)
	}
	if x, ok := want["split"].(float64); ok {
		split = int(x)
	}
	pre, _ := want["prerequisite"].(string)
	return reflect.DeepEqual(r.Value, want["value"]) && r.Reason == want["reason"] && r.Rule == rule && r.Split == split && r.Prerequisite == pre
}

type vectors struct {
	Contexts []struct {
		Ctx    map[string]any `json:"ctx"`
		Expect map[string]any `json:"expect"`
	} `json:"contexts"`
	Rulesets struct {
		Ruleset Ruleset `json:"ruleset"`
		Cases   []vcase `json:"cases"`
	} `json:"rulesets"`
}

func load(t *testing.T) vectors {
	raw, err := os.ReadFile("../testdata/vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var v vectors
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	return v
}

func TestMultiContextAndHoldout(t *testing.T) {
	v := load(t)
	for _, c := range v.Contexts {
		if got := Normalize(c.Ctx); !reflect.DeepEqual(got, c.Expect) {
			t.Errorf("normalize %v: got %v, want %v", c.Ctx, got, c.Expect)
		}
	}
	for _, c := range v.Rulesets.Cases {
		if r := EvaluateIn(&v.Rulesets.Ruleset, c.Flag, c.Ctx); !same(r, c.Expect) {
			t.Errorf("%s %v: got %+v, want %v", c.Flag, c.Ctx, r, c.Expect)
		}
	}
}

func TestClientSnapshotEvents(t *testing.T) {
	v := load(t)
	var mu sync.Mutex
	var posts []map[string]any
	var gets []string
	up := false
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		if r.Method == "POST" {
			var b struct{ Events []map[string]any }
			raw, _ := io.ReadAll(r.Body)
			_ = json.Unmarshal(raw, &b)
			if !up { // a restart: the events must arrive all the same, once
				up = true
				w.WriteHeader(503)
				return
			}
			posts = append(posts, b.Events...)
			w.WriteHeader(202)
			return
		}
		gets = append(gets, r.URL.Path)
		_ = json.NewEncoder(w).Encode(map[string]any{"project": "p", "version": "1", "envs": map[string]any{"prod": v.Rulesets.Ruleset}})
	}))
	defer srv.Close()
	c, err := New(Options{Key: "k", Project: "p", Env: "prod", URL: srv.URL, NoStream: true, Snapshot: true})
	if err != nil {
		t.Fatal(err)
	}
	var held, inExp vcase
	for _, x := range v.Rulesets.Cases {
		if x.Flag == "exp-copy" && x.Expect["reason"] == "holdout" && held.Flag == "" {
			held = x
		}
		if x.Flag == "exp-copy" && x.Expect["reason"] == "split" && inExp.Flag == "" {
			inExp = x
		}
	}
	for i := 0; i < 3; i++ {
		c.String("exp-copy", held.Ctx, "")
		c.String("exp-copy", inExp.Ctx, "")
	}
	c.Bool("org-plan", map[string]any{"organization": map[string]any{"plan": "team"}}, false)
	c.Track("signup", map[string]any{"user": map[string]any{"key": "u5"}})
	c.Flush()
	c.Close()
	mu.Lock()
	defer mu.Unlock()
	if len(gets) == 0 || gets[0] != "/api/v1/snapshots/p" {
		t.Errorf("snapshot not read: %v", gets)
	}
	by := map[string][]map[string]any{}
	for _, p := range posts {
		by[p["type"].(string)] = append(by[p["type"].(string)], p)
	}
	hk := held.Ctx["user"].(map[string]any)["key"]
	if len(by["holdout"]) != 1 || by["holdout"][0]["userId"] != hk {
		t.Errorf("holdout events: %v", by["holdout"])
	}
	if len(by["exposure"]) != 1 || by["exposure"][0]["userId"] != inExp.Ctx["user"].(map[string]any)["key"] {
		t.Errorf("exposures: %v", by["exposure"])
	}
	if len(by["track"]) != 1 || by["track"][0]["userId"] != "u5" {
		t.Errorf("track: %v", by["track"])
	}
	n, org := 0.0, false
	for _, s := range by["summary"] {
		if s["flag"] == "exp-copy" {
			n += s["n"].(float64)
		}
		if s["flag"] == "org-plan" && s["value"] == true && s["n"] == 1.0 {
			org = true
		}
	}
	if n != 6 || !org {
		t.Errorf("summaries: %v", by["summary"])
	}
}

func TestVectors(t *testing.T) {
	raw, err := os.ReadFile("../testdata/vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var v struct {
		Flags map[string]*Flag `json:"flags"`
		Cases []struct {
			Flag   string         `json:"flag"`
			Ctx    map[string]any `json:"ctx"`
			Expect map[string]any `json:"expect"`
		} `json:"cases"`
		Buckets []struct {
			Key, ID string
			Expect  int
		} `json:"buckets"`
		Rollout struct{ N, Expect int } `json:"rollout"`
	}
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	for _, c := range v.Cases {
		r := Evaluate(v.Flags[c.Flag], c.Ctx, v.Flags)
		rule, split := -1, -1
		if x, ok := c.Expect["rule"].(float64); ok {
			rule = int(x)
		}
		if x, ok := c.Expect["split"].(float64); ok {
			split = int(x)
		}
		pre, _ := c.Expect["prerequisite"].(string)
		if !reflect.DeepEqual(r.Value, c.Expect["value"]) || r.Reason != c.Expect["reason"] || r.Rule != rule || r.Split != split || r.Prerequisite != pre {
			t.Errorf("%s %v: got %+v, want %v", c.Flag, c.Ctx, r, c.Expect)
		}
	}
	for _, b := range v.Buckets {
		if got := Bucket(b.Key, b.ID); got != b.Expect {
			t.Errorf("bucket %q: %d != %d", b.ID, got, b.Expect)
		}
	}
	f := *v.Flags["new-checkout"]
	f.Rules = nil
	n := 0
	for i := 0; i < v.Rollout.N; i++ {
		if Evaluate(&f, map[string]any{"userId": fmt.Sprintf("user-%d", i)}, nil).Value == true {
			n++
		}
	}
	if n != v.Rollout.Expect {
		t.Errorf("rollout %d != %d", n, v.Rollout.Expect)
	}
}

type plan string

// A user id is often a uint64 or an int32 in Go, and a plan its own type: they count like an int and a string.
func TestAttributeKinds(t *testing.T) {
	for _, v := range []any{uint64(42), uint(42), int32(42), int8(42), json.Number("42")} {
		if s, ok := scalarStr(v); !ok || s != "42" {
			t.Errorf("%T: %q %v", v, s, ok)
		}
	}
	if s, ok := scalarStr(plan("pro")); !ok || s != "pro" {
		t.Errorf("plan: %q %v", s, ok)
	}
	if _, ok := scalarStr([]string{"a"}); ok {
		t.Error("a slice is not a scalar")
	}
}

// JSON has no NaN: one such value would lose every event sent with it.
func TestTrackNaN(t *testing.T) {
	c := &Client{}
	c.Track("signup", map[string]any{"userId": "u1"}, math.NaN())
	if _, err := json.Marshal(c.queue); err != nil || len(c.queue) != 1 {
		t.Errorf("%d queued, %v", len(c.queue), err)
	}
}
