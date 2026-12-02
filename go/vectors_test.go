// Go SDK against the shared vectors (cd go && go test ./...).
package flags

import (
	"encoding/json"
	"fmt"
	"os"
	"reflect"
	"testing"
)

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
		r := Evaluate(v.Flags[c.Flag], c.Ctx)
		rule := -1
		if x, ok := c.Expect["rule"].(float64); ok {
			rule = int(x)
		}
		if !reflect.DeepEqual(r.Value, c.Expect["value"]) || r.Reason != c.Expect["reason"] || r.Rule != rule {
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
		if Evaluate(&f, map[string]any{"userId": fmt.Sprintf("user-%d", i)}).Value == true {
			n++
		}
	}
	if n != v.Rollout.Expect {
		t.Errorf("rollout %d != %d", n, v.Rollout.Expect)
	}
}
