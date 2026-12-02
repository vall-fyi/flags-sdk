// Package flags is the vAll Flags SDK for Go: local evaluation from a cached ruleset, standard library only.
// Download: curl -o flags.go https://flags.vall.fyi/sdk/flags.go
// Or as a module: go get github.com/vall-fyi/flags-sdk/go (source: https://github.com/vall-fyi/flags-sdk)
//
//	client, err := flags.New(flags.Options{Key: os.Getenv("VALL_FLAGS_KEY"), Project: "shop", Env: "prod"})
//	defer client.Close()
//	if client.Bool("new-checkout", map[string]any{"userId": "u_42", "plan": "pro"}, false) { … }
//
// The ruleset is downloaded once, refreshed on push (server-sent events) and every 30 s (ETag). Checks never make a
// network call; context attributes never leave your process. If Flags is unreachable the last ruleset keeps serving.
// Same evaluation as the JS SDK (https://flags.vall.fyi/sdk.js) and the server.
package flags

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf16"
)

type Condition struct {
	Attr   string   `json:"attr"`
	Op     string   `json:"op"`
	Values []string `json:"values"`
}
type Rule struct {
	Conditions []Condition `json:"conditions"`
	Serve      any         `json:"serve"`
}
type Flag struct {
	Key       string `json:"key"`
	Type      string `json:"type"`
	On        bool   `json:"on"`
	Value     any    `json:"value"`
	Default   any    `json:"default"`
	Rollout   int    `json:"rollout"`
	RolloutBy string `json:"rolloutBy"`
	Rules     []Rule `json:"rules"`
}
type Ruleset struct {
	Project string           `json:"project"`
	Env     string           `json:"env"`
	Flags   map[string]*Flag `json:"flags"`
}

// Result of evaluating one flag. Reason: missing, off, rule, on, rollout_in, rollout_out. Rule is -1 unless Reason is "rule".
type Result struct {
	Value  any
	Reason string
	Rule   int
}

// Bucket is a stable bucket 0–99 for a flag key and an id (FNV-1a, 32 bit, over UTF-16 code units like JavaScript).
func Bucket(key, id string) int {
	h := uint32(0x811c9dc5)
	for _, u := range utf16.Encode([]rune(key + ":" + id)) {
		h ^= uint32(u)
		h *= 0x01000193
	}
	return int(h % 100)
}

// str renders an attribute like JavaScript's String(): 18 → "18", 1.5 → "1.5", true → "true".
func str(v any) string {
	switch x := v.(type) {
	case string:
		return x
	case float64:
		if x == math.Trunc(x) && math.Abs(x) < 1e21 {
			return strconv.FormatFloat(x, 'f', -1, 64)
		}
		return strconv.FormatFloat(x, 'g', -1, 64)
	case float32:
		return str(float64(x))
	default:
		return fmt.Sprint(x)
	}
}

func num(s string) (float64, bool) {
	s = strings.TrimSpace(s)
	if s == "" {
		return 0, false
	}
	f, err := strconv.ParseFloat(s, 64)
	return f, err == nil
}

func match(c Condition, ctx map[string]any) bool {
	raw, ok := ctx[c.Attr]
	if !ok || raw == nil {
		return false
	}
	a := str(raw)
	some := func(f func(string) bool) bool {
		for _, v := range c.Values {
			if f(v) {
				return true
			}
		}
		return false
	}
	switch c.Op {
	case "in":
		return some(func(v string) bool { return a == v })
	case "not_in":
		return !some(func(v string) bool { return a == v })
	case "contains":
		return some(func(v string) bool { return strings.Contains(a, v) })
	case "starts_with":
		return some(func(v string) bool { return strings.HasPrefix(a, v) })
	case "ends_with":
		return some(func(v string) bool { return strings.HasSuffix(a, v) })
	case "gt", "lt":
		x, ok1 := num(a)
		if !ok1 || len(c.Values) == 0 {
			return false
		}
		y, ok2 := num(c.Values[0])
		if !ok2 {
			return false
		}
		if c.Op == "gt" {
			return x > y
		}
		return x < y
	}
	return false
}

// Evaluate one flag: off → default; the first rule whose conditions all match → its value; else the rollout percentage
// of ids (ctx[RolloutBy], default userId) → value, the rest → default.
func Evaluate(f *Flag, ctx map[string]any) Result {
	if f == nil {
		return Result{nil, "missing", -1}
	}
	if !f.On {
		return Result{f.Default, "off", -1}
	}
	for i, r := range f.Rules {
		all := true
		for _, c := range r.Conditions {
			if !match(c, ctx) {
				all = false
				break
			}
		}
		if all {
			return Result{r.Serve, "rule", i}
		}
	}
	if f.Rollout >= 100 {
		return Result{f.Value, "on", -1}
	}
	by := f.RolloutBy
	if by == "" {
		by = "userId"
	}
	if id, ok := ctx[by]; ok && id != nil && str(id) != "" && Bucket(f.Key, str(id)) < f.Rollout {
		return Result{f.Value, "rollout_in", -1}
	}
	return Result{f.Default, "rollout_out", -1}
}

type Options struct {
	Key, Project, Env string
	URL               string        // default https://flags.vall.fyi
	Refresh           time.Duration // poll interval, default 30 s
	NoStream          bool          // don't listen for pushes
	HTTPClient        *http.Client
}

type Client struct {
	o      Options
	mu     sync.RWMutex
	rs     Ruleset
	etag   string
	stop   chan struct{}
	once   sync.Once
	stream *http.Response
}

// New downloads the ruleset and keeps it fresh in the background. A failed first download is returned as an error, but
// the client still works (fallbacks until a ruleset arrives).
func New(o Options) (*Client, error) {
	if o.URL == "" {
		o.URL = "https://flags.vall.fyi"
	}
	if o.Refresh == 0 {
		o.Refresh = 30 * time.Second
	}
	if o.HTTPClient == nil {
		o.HTTPClient = &http.Client{Timeout: 10 * time.Second}
	}
	c := &Client{o: o, rs: Ruleset{Flags: map[string]*Flag{}}, stop: make(chan struct{})}
	err := c.Refresh()
	go func() {
		t := time.NewTicker(o.Refresh)
		defer t.Stop()
		for {
			select {
			case <-c.stop:
				return
			case <-t.C:
				if err := c.Refresh(); err != nil {
					log.Printf("flags: refresh failed, keeping the last ruleset: %v", err)
				}
			}
		}
	}()
	if !o.NoStream {
		go c.listen()
	}
	return c, err
}

func (c *Client) path(kind string) string {
	return fmt.Sprintf("%s/api/v1/%s/%s/%s", c.o.URL, kind, url.PathEscape(c.o.Project), url.PathEscape(c.o.Env))
}

// Refresh fetches the ruleset now (304 when unchanged).
func (c *Client) Refresh() error {
	req, _ := http.NewRequest("GET", c.path("rulesets"), nil)
	req.Header.Set("Authorization", "Bearer "+c.o.Key)
	c.mu.RLock()
	if c.etag != "" {
		req.Header.Set("If-None-Match", c.etag)
	}
	c.mu.RUnlock()
	res, err := c.o.HTTPClient.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode == 304 {
		return nil
	}
	if res.StatusCode != 200 {
		return fmt.Errorf("ruleset fetch returned %d", res.StatusCode)
	}
	var rs Ruleset
	if err := json.NewDecoder(res.Body).Decode(&rs); err != nil {
		return err
	}
	c.mu.Lock()
	c.rs, c.etag = rs, res.Header.Get("ETag")
	c.mu.Unlock()
	return nil
}

// listen reads server-sent events; "changed" → Refresh. Reconnects after 5 s.
func (c *Client) listen() {
	for {
		select {
		case <-c.stop:
			return
		default:
		}
		req, _ := http.NewRequest("GET", c.path("stream"), nil)
		req.Header.Set("Authorization", "Bearer "+c.o.Key)
		req.Header.Set("Accept", "text/event-stream")
		res, err := (&http.Client{}).Do(req) // no timeout: long-lived
		if err == nil && res.StatusCode == 200 {
			c.mu.Lock()
			c.stream = res
			c.mu.Unlock()
			sc := bufio.NewScanner(res.Body)
			for sc.Scan() {
				if l := sc.Text(); strings.HasPrefix(l, "event:") && strings.TrimSpace(l[6:]) == "changed" {
					go c.Refresh()
				}
			}
			res.Body.Close()
		} else if err == nil {
			res.Body.Close()
			err = errors.New(res.Status)
		}
		select {
		case <-c.stop:
			return
		case <-time.After(5 * time.Second):
		}
	}
}

// Close stops refreshing and the stream.
func (c *Client) Close() {
	c.once.Do(func() {
		close(c.stop)
		c.mu.Lock()
		if c.stream != nil {
			c.stream.Body.Close()
		}
		c.mu.Unlock()
	})
}

// Evaluate one flag of the current ruleset.
func (c *Client) Evaluate(key string, ctx map[string]any) Result {
	c.mu.RLock()
	f := c.rs.Flags[key]
	c.mu.RUnlock()
	return Evaluate(f, ctx)
}

func (c *Client) Bool(key string, ctx map[string]any, fallback bool) bool {
	if v, ok := c.Evaluate(key, ctx).Value.(bool); ok {
		return v
	}
	return fallback
}
func (c *Client) String(key string, ctx map[string]any, fallback string) string {
	if v, ok := c.Evaluate(key, ctx).Value.(string); ok {
		return v
	}
	return fallback
}
func (c *Client) Number(key string, ctx map[string]any, fallback float64) float64 {
	if v, ok := c.Evaluate(key, ctx).Value.(float64); ok {
		return v
	}
	return fallback
}

// JSON returns the value as decoded by encoding/json (map[string]any, []any, float64, string, bool), or fallback.
func (c *Client) JSON(key string, ctx map[string]any, fallback any) any {
	r := c.Evaluate(key, ctx)
	if r.Reason == "missing" {
		return fallback
	}
	return r.Value
}
