// Package flags is the vAll Flags SDK for Go: local evaluation from a cached ruleset, standard library only.
// Download: curl -o flags.go https://flags.vall.fyi/sdk/flags.go
// Or as a module: go get github.com/vall-fyi/flags-sdk/go (source: https://github.com/vall-fyi/flags-sdk)
//
//	client, err := flags.New(flags.Options{Key: os.Getenv("VALL_FLAGS_API_KEY"), Project: "shop", Env: "prod"})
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
	"reflect"
	"regexp"
	"sort"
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

// Variation is one value of a weighted split (whole percents; a split's weights add up to 100).
type Variation struct {
	Value  any `json:"value"`
	Weight int `json:"weight"`
}
type Rule struct {
	Conditions []Condition `json:"conditions"`
	Serve      any         `json:"serve"`
	Split      []Variation `json:"split,omitempty"`
	By         string      `json:"by,omitempty"`
}

// Prereq: the flag is served only when flag Flag is on and serves Value (same context).
type Prereq struct {
	Flag  string `json:"flag"`
	Value any    `json:"value"`
}
type Flag struct {
	Key       string      `json:"key"`
	Type      string      `json:"type"`
	On        bool        `json:"on"`
	Value     any         `json:"value"`
	Default   any         `json:"default"`
	Rollout   int         `json:"rollout"`
	RolloutBy string      `json:"rolloutBy"`
	Rules     []Rule      `json:"rules"`
	Split     []Variation `json:"split,omitempty"`
	Prereqs   []Prereq    `json:"prereqs,omitempty"`
	Exp       bool        `json:"exp,omitempty"` // a running experiment: the client reports exposures (userId + value)
	// Control is the value people in the environment's holdout get while an experiment runs (raw JSON; absent = none).
	Control json.RawMessage `json:"control,omitempty"`
}

// Holdout: a share (Percent) of userIds kept out of every experiment in the environment; they get each flag's Control.
type Holdout struct {
	ID      string `json:"id"`
	Percent int    `json:"percent"`
}
type Ruleset struct {
	Project string           `json:"project"`
	Env     string           `json:"env"`
	Holdout *Holdout         `json:"holdout,omitempty"`
	Flags   map[string]*Flag `json:"flags"`
}

// Snapshot is GET /api/v1/snapshots/<project>: every environment's ruleset in one document (for a relay or an edge cache).
type Snapshot struct {
	Project     string              `json:"project"`
	Version     string              `json:"version"`
	GeneratedAt string              `json:"generatedAt"`
	Envs        map[string]*Ruleset `json:"envs"`
}

// FromSnapshot returns env's ruleset from a snapshot (an empty ruleset when it has no such environment).
func FromSnapshot(s *Snapshot, env string) Ruleset {
	if s != nil && s.Envs[env] != nil {
		rs := *s.Envs[env]
		if rs.Flags == nil {
			rs.Flags = map[string]*Flag{}
		}
		return rs
	}
	return Ruleset{Flags: map[string]*Flag{}}
}

// Normalize turns a multi-context into flat attributes: nested maps become dotted names, two levels deep
// ({"user": {"key", "plan"}, "organization": {"plan"}} → user.key, user.plan, organization.plan); user.key (or a single
// {"kind": "user", "key"} context) becomes userId. A flat context comes back unchanged. On a clash a plain value wins over
// one from a nested map, then keys in sorted order (as in the JS and Python SDKs).
func Normalize(ctx map[string]any) map[string]any {
	out := map[string]any{}
	if ctx == nil {
		return out
	}
	var walk func(o map[string]any, pre string, depth int)
	walk = func(o map[string]any, pre string, depth int) {
		ks := make([]string, 0, len(o))
		for k := range o {
			ks = append(ks, k)
		}
		sort.Strings(ks)
		for _, k := range ks {
			if _, nested := o[k].(map[string]any); nested || (pre != "" && k == "kind") {
				continue
			}
			if _, has := out[pre+k]; !has {
				out[pre+k] = o[k]
			}
		}
		if depth < 2 {
			for _, k := range ks {
				if m, nested := o[k].(map[string]any); nested {
					walk(m, pre+k+".", depth+1)
				}
			}
		}
	}
	walk(ctx, "", 0)
	if out["userId"] == nil {
		if out["user.key"] != nil {
			out["userId"] = out["user.key"]
		} else if ctx["kind"] == "user" && ctx["key"] != nil {
			out["userId"] = ctx["key"]
		}
	}
	return out
}

// HeldOut: is this (normalized) context in the holdout? By userId, in its own bucket (independent of every flag).
func HeldOut(h *Holdout, ctx map[string]any) bool {
	id, ok := ctx["userId"]
	return h != nil && ok && id != nil && str(id) != "" && Bucket("holdout:"+h.ID, str(id)) < h.Percent
}

// EvaluateIn evaluates a flag of a whole ruleset for a flat or nested context: Normalize, Evaluate, and keep a held-out
// person out of experiments (a flag in a running experiment that would count them gets its Control value instead).
// Prerequisites see the Control value too.
func EvaluateIn(rs *Ruleset, key string, ctx map[string]any) Result {
	n := Normalize(ctx)
	return eval(rs.Flags[key], n, rs.Flags, 0, HeldOut(rs.Holdout, n))
}

// Result of evaluating one flag. Reason: missing, off, prerequisite, rule, split, on, rollout_in, rollout_out, holdout. Rule is -1
// unless Reason is "rule"; Split is the index of the split's variation served, else -1; Prerequisite names the failed one.
type Result struct {
	Value        any
	Reason       string
	Rule         int
	Split        int
	Prerequisite string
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

// scalarStr renders an attribute as conditions compare it: strings as they are, booleans "true"/"false", numbers as JavaScript
// writes them (18, 1.5, 1e-7, 1.5e+21). Anything else (slices, maps, nil) isn't a scalar: ok is false and it never matches.
// items: a slice or array attribute's items ([]any from JSON, []string, []int…); anything else is a list of one.
func items(v any) []any {
	if v == nil {
		return nil
	}
	rv := reflect.ValueOf(v)
	if k := rv.Kind(); k != reflect.Slice && k != reflect.Array {
		return []any{v}
	}
	out := make([]any, rv.Len())
	for i := range out {
		out[i] = rv.Index(i).Interface()
	}
	return out
}

func scalarStr(v any) (string, bool) {
	switch x := v.(type) {
	case string:
		return x, true
	case bool:
		return strconv.FormatBool(x), true
	case float64:
		return jsNum(x)
	case float32:
		return jsNum(float64(x))
	case int:
		return jsNum(float64(x))
	case int64:
		return jsNum(float64(x))
	case json.Number:
		f, err := x.Float64()
		if err != nil {
			return "", false
		}
		return jsNum(f)
	}
	switch rv := reflect.ValueOf(v); rv.Kind() { // other sizes and your own types: uint64, int32, type Plan string
	case reflect.String:
		return rv.String(), true
	case reflect.Bool:
		return strconv.FormatBool(rv.Bool()), true
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
		return jsNum(float64(rv.Int()))
	case reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64:
		return jsNum(float64(rv.Uint()))
	case reflect.Float32, reflect.Float64:
		return jsNum(rv.Float())
	}
	return "", false
}

// str is scalarStr without ok ("" for a non-scalar: no id).
func str(v any) string {
	s, _ := scalarStr(v)
	return s
}

// jsNum writes a float like JavaScript's Number#toString, from the shortest round-trip digits.
func jsNum(x float64) (string, bool) {
	if math.IsInf(x, 0) || math.IsNaN(x) {
		return "", false
	}
	if x == 0 {
		return "0", true
	}
	sign := ""
	if x < 0 {
		sign, x = "-", -x
	}
	e := strconv.FormatFloat(x, 'e', -1, 64) // d.ddde±xx
	i := strings.IndexByte(e, 'e')
	d := strings.Replace(e[:i], ".", "", 1)
	exp, _ := strconv.Atoi(e[i+1:])
	n, k := exp+1, len(d) // value = 0.d × 10^n
	switch {
	case k <= n && n <= 21:
		return sign + d + strings.Repeat("0", n-k), true
	case 0 < n && n <= 21:
		return sign + d[:n] + "." + d[n:], true
	case -6 < n && n <= 0:
		return sign + "0." + strings.Repeat("0", -n) + d, true
	}
	m := d[:1]
	if k > 1 {
		m += "." + d[1:]
	}
	es := "+"
	if n-1 < 0 {
		es = "-"
	}
	return sign + m + "e" + es + strconv.Itoa(abs(n-1)), true
}

func abs(n int) int {
	if n < 0 {
		return -n
	}
	return n
}

// numRe: numbers in gt/lt are ASCII decimal with an optional sign, fraction and exponent, spaces around (no hex, underscores, Inf).
var numRe = regexp.MustCompile(`^[ \t\n\r]*[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?[ \t\n\r]*$`)

func num(s string) (float64, bool) {
	if !numRe.MatchString(s) {
		return 0, false
	}
	f, _ := strconv.ParseFloat(strings.Trim(s, " \t\n\r"), 64) // out of range → ±Inf, as in JS
	return f, true
}

func match(c Condition, ctx map[string]any) bool {
	if c.Op == "has_any" { // the attribute is a list (roles, tags) with one item among the values; a single value is a list of one
		for _, e := range items(ctx[c.Attr]) {
			if a, ok := scalarStr(e); ok {
				for _, v := range c.Values {
					if a == v {
						return true
					}
				}
			}
		}
		return false
	}
	a, ok := scalarStr(ctx[c.Attr])
	if !ok {
		return false
	}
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
	case "matches":
		return some(func(v string) bool { r := rx(v); return r != nil && r.MatchString(a) })
	case "semver_eq":
		x := Semver(a)
		return x != nil && some(func(v string) bool { y := Semver(v); return y != nil && SemverCmp(x, y) == 0 })
	case "semver_gt", "semver_lt":
		if len(c.Values) == 0 {
			return false
		}
		x, y := Semver(a), Semver(c.Values[0])
		if x == nil || y == nil {
			return false
		}
		if c.Op == "semver_gt" {
			return SemverCmp(x, y) > 0
		}
		return SemverCmp(x, y) < 0
	case "before", "after":
		if len(c.Values) == 0 {
			return false
		}
		x, ok1 := When(a)
		y, ok2 := When(c.Values[0])
		if !ok1 || !ok2 {
			return false
		}
		if c.Op == "before" {
			return x < y
		}
		return x > y
	}
	return false
}

var (
	rxMu    sync.Mutex
	rxCache = map[string]*regexp.Regexp{}
	semRe   = regexp.MustCompile(`^v?(\d{1,9})(?:\.(\d{1,9}))?(?:\.(\d{1,9}))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$`)
	timeRe  = regexp.MustCompile(`^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})?)?$`)
	digits  = regexp.MustCompile(`^\d+$`)
	msRe    = regexp.MustCompile(`^\d{1,15}$`)
)

// rx compiles a pattern once (nil if invalid). The server refuses lookaround and backreferences, so JS, Go and Python agree.
func rx(p string) *regexp.Regexp {
	rxMu.Lock()
	defer rxMu.Unlock()
	if r, ok := rxCache[p]; ok {
		return r
	}
	r, err := regexp.Compile(p)
	if err != nil {
		r = nil
	}
	if len(rxCache) > 500 {
		rxCache = map[string]*regexp.Regexp{}
	}
	rxCache[p] = r
	return r
}

// Version is a parsed semantic version: major, minor, patch and prerelease identifiers.
type Version struct {
	N   [3]int
	Pre []string
}

// Semver parses "1.2.3", "v1.2", "1.2.3-beta.1" (build metadata ignored); nil if it isn't one.
func Semver(s string) *Version {
	m := semRe.FindStringSubmatch(strings.TrimSpace(s))
	if m == nil {
		return nil
	}
	v := &Version{}
	for i := 0; i < 3; i++ {
		if m[i+1] != "" {
			v.N[i], _ = strconv.Atoi(m[i+1])
		}
	}
	if m[4] != "" {
		v.Pre = strings.Split(m[4], ".")
	}
	return v
}

// SemverCmp: -1, 0 or 1 by semver precedence (a prerelease sorts before its release).
func SemverCmp(a, b *Version) int {
	for i := 0; i < 3; i++ {
		if a.N[i] != b.N[i] {
			if a.N[i] < b.N[i] {
				return -1
			}
			return 1
		}
	}
	x, y := a.Pre, b.Pre
	if len(x) == 0 || len(y) == 0 {
		if len(x) == len(y) {
			return 0
		}
		if len(x) > 0 {
			return -1
		}
		return 1
	}
	for i := 0; i < len(x) && i < len(y); i++ {
		p, q := digits.MatchString(x[i]), digits.MatchString(y[i])
		if p && q {
			// whole numbers of any length (no float rounding): fewer digits first, then digit by digit
			u, w := strings.TrimLeft(x[i], "0"), strings.TrimLeft(y[i], "0")
			if len(u) != len(w) {
				if len(u) < len(w) {
					return -1
				}
				return 1
			}
			if u != w {
				if u < w {
					return -1
				}
				return 1
			}
		} else if p != q {
			if p {
				return -1
			}
			return 1
		} else if x[i] != y[i] {
			if x[i] < y[i] {
				return -1
			}
			return 1
		}
	}
	if len(x) == len(y) {
		return 0
	}
	if len(x) < len(y) {
		return -1
	}
	return 1
}

func monthDays(y, m int) int {
	switch m {
	case 2:
		if y%4 == 0 && (y%100 != 0 || y%400 == 0) {
			return 29
		}
		return 28
	case 4, 6, 9, 11:
		return 30
	}
	return 31
}

// daysFromCivil: days since 1970-01-01 of a proleptic Gregorian date.
func daysFromCivil(y, m, d int) int64 {
	if m <= 2 {
		y--
	}
	era := y / 400
	if y < 0 && y%400 != 0 {
		era--
	}
	yoe := y - era*400
	mp := (m + 9) % 12
	doy := (153*mp+2)/5 + d - 1
	doe := yoe*365 + yoe/4 - yoe/100 + doy
	return int64(era)*146097 + int64(doe) - 719468
}

// When parses a time: epoch milliseconds (digits) or ISO "2026-12-24", "2026-12-24T09:00", "…:30.5Z", "…+01:00" (no zone = UTC).
// Every field must be real: 2027-02-29, 24:00 or an offset past ±18:59 is not a time (never rolled over).
func When(s string) (int64, bool) {
	s = strings.TrimSpace(s)
	if msRe.MatchString(s) {
		n, err := strconv.ParseInt(s, 10, 64)
		return n, err == nil
	}
	m := timeRe.FindStringSubmatch(s)
	if m == nil {
		return 0, false
	}
	n := func(x string) int { v, _ := strconv.Atoi(x); return v }
	y, mo, d, h, mi, se := n(m[1]), n(m[2]), n(m[3]), n(m[4]), n(m[5]), n(m[6])
	if y < 1000 || mo < 1 || mo > 12 || d < 1 || d > monthDays(y, mo) || h > 23 || mi > 59 || se > 59 {
		return 0, false
	}
	ms := 0
	if m[7] != "" {
		ms = n((m[7] + "00")[:3])
	}
	off := int64(0)
	if m[8] != "" && m[8] != "Z" {
		if n(m[8][1:3]) > 18 || n(m[8][4:]) > 59 {
			return 0, false
		}
		off = int64(n(m[8][1:3])*60+n(m[8][4:])) * 60000
		if m[8][0] == '-' {
			off = -off
		}
	}
	return (daysFromCivil(y, mo, 1)+int64(d-1))*86400000 + int64(h)*3600000 + int64(mi)*60000 + int64(se)*1000 + int64(ms) - off, true
}

func pick(split []Variation, key string, ctx map[string]any, by string) int {
	if by == "" {
		by = "userId"
	}
	id, ok := ctx[by]
	if !ok || id == nil || str(id) == "" {
		return 0
	}
	b, n := Bucket(key, str(id)), 0
	for i, v := range split {
		n += v.Weight
		if b < n {
			return i
		}
	}
	return len(split) - 1
}

// scalar compares prerequisite values (booleans, strings, numbers).
func scalar(a, b any) bool {
	switch x := a.(type) {
	case bool, string, float64:
		return a == b
	case int:
		return float64(x) == b
	}
	return false
}

// Evaluate one flag of a ruleset (flags = the ruleset's flags, for prerequisites): off → default; a prerequisite flag that is
// off or doesn't serve the required value → default; the first rule whose conditions all match → its value (or one of its
// split's values); else the flag's split, or the rollout percentage of ids (ctx[RolloutBy], default userId) → value, the
// rest → default.
func Evaluate(f *Flag, ctx map[string]any, flags map[string]*Flag) Result {
	return eval(f, ctx, flags, 0, false)
}

// eval with held (the context is in the environment's holdout): it applies to this flag and every prerequisite, so a flag in a
// running experiment that would count the person serves its Control value instead.
func eval(f *Flag, ctx map[string]any, flags map[string]*Flag, depth int, held bool) Result {
	r := evalRaw(f, ctx, flags, depth, held)
	if held && f != nil && f.Exp && len(f.Control) > 0 && Exposed(r) {
		var v any
		_ = json.Unmarshal(f.Control, &v)
		return Result{v, "holdout", -1, -1, ""}
	}
	return r
}

func evalRaw(f *Flag, ctx map[string]any, flags map[string]*Flag, depth int, held bool) Result {
	if f == nil {
		return Result{nil, "missing", -1, -1, ""}
	}
	if !f.On {
		return Result{f.Default, "off", -1, -1, ""}
	}
	for _, p := range f.Prereqs {
		r := Result{Reason: "missing"}
		if depth < 10 {
			r = eval(flags[p.Flag], ctx, flags, depth+1, held)
		}
		if r.Reason == "missing" || r.Reason == "off" || r.Reason == "prerequisite" || !scalar(r.Value, p.Value) {
			return Result{f.Default, "prerequisite", -1, -1, p.Flag}
		}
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
			if len(r.Split) > 0 {
				by := r.By
				if by == "" {
					by = f.RolloutBy
				}
				j := pick(r.Split, f.Key, ctx, by)
				return Result{r.Split[j].Value, "rule", i, j, ""}
			}
			return Result{r.Serve, "rule", i, -1, ""}
		}
	}
	if len(f.Split) > 0 {
		j := pick(f.Split, f.Key, ctx, f.RolloutBy)
		return Result{f.Split[j].Value, "split", -1, j, ""}
	}
	if f.Rollout >= 100 {
		return Result{f.Value, "on", -1, -1, ""}
	}
	by := f.RolloutBy
	if by == "" {
		by = "userId"
	}
	if id, ok := ctx[by]; ok && id != nil && str(id) != "" && Bucket(f.Key, str(id)) < f.Rollout {
		return Result{f.Value, "rollout_in", -1, -1, ""}
	}
	return Result{f.Default, "rollout_out", -1, -1, ""}
}

type Options struct {
	Key, Project, Env string
	URL               string        // default https://flags.vall.fyi
	Refresh           time.Duration // poll interval, default 30 s
	NoStream          bool          // don't listen for pushes
	NoEvents          bool          // never send experiment exposures, goals or evaluation summaries
	NoSummaries       bool          // don't send how often each flag served each value (counts only)
	Snapshot          bool          // read the project snapshot (from a relay or edge cache at URL) and serve Env from it
	HTTPClient        *http.Client
}

// Event is an experiment exposure or a goal, sent in batches to /api/v1/events.
type Event struct {
	Type   string `json:"type"` // exposure | track | holdout | summary
	Flag   string `json:"flag,omitempty"`
	Event  string `json:"event,omitempty"`
	Value  any    `json:"value"`
	UserID string `json:"userId,omitempty"`
	N      int    `json:"n,omitempty"`
	TS     int64  `json:"ts,omitempty"`
}

type sumKey struct{ flag, value string }

type Client struct {
	o      Options
	mu     sync.RWMutex
	fetch  sync.Mutex // one Refresh at a time: a poll and a push can overlap, and an older response must not land last
	rs     Ruleset
	etag   string
	stop   chan struct{}
	once   sync.Once
	stream *http.Response
	evMu   sync.Mutex
	queue  []Event
	retry  bool
	seen   map[string]struct{}
	counts map[sumKey]int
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
	c := &Client{o: o, rs: Ruleset{Flags: map[string]*Flag{}}, stop: make(chan struct{}), seen: map[string]struct{}{}, counts: map[sumKey]int{}}
	err := c.Refresh()
	go func() {
		t := time.NewTicker(o.Refresh)
		e := time.NewTicker(5 * time.Second)
		defer t.Stop()
		defer e.Stop()
		for {
			select {
			case <-c.stop:
				return
			case <-t.C:
				if err := c.Refresh(); err != nil {
					log.Printf("flags: refresh failed, keeping the last ruleset: %v", err)
				}
			case <-e.C:
				c.Flush()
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
	c.fetch.Lock()
	defer c.fetch.Unlock()
	src := c.path("rulesets")
	if c.o.Snapshot {
		src = fmt.Sprintf("%s/api/v1/snapshots/%s", c.o.URL, url.PathEscape(c.o.Project))
	}
	req, _ := http.NewRequest("GET", src, nil)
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
	if c.o.Snapshot {
		var s Snapshot
		if err := json.NewDecoder(res.Body).Decode(&s); err != nil {
			return err
		}
		rs = FromSnapshot(&s, c.o.Env)
	} else if err := json.NewDecoder(res.Body).Decode(&rs); err != nil {
		return err
	}
	if rs.Flags == nil {
		rs.Flags = map[string]*Flag{}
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

func (c *Client) enqueue(ev Event) {
	if c.o.NoEvents {
		return
	}
	c.evMu.Lock()
	if len(c.queue) < 10000 {
		c.queue = append(c.queue, ev)
	}
	full := len(c.queue) >= 100 && !c.retry
	c.evMu.Unlock()
	if full {
		go c.Flush()
	}
}

// Track reports a goal reached by ctx["userId"] (e.g. "signup") for experiments; value is optional (e.g. revenue).
// Nested contexts work too (user.key).
func (c *Client) Track(event string, ctx map[string]any, value ...float64) {
	id, ok := Normalize(ctx)["userId"]
	if !ok || id == nil || str(id) == "" {
		return
	}
	ev := Event{Type: "track", Event: event, UserID: str(id), TS: time.Now().UnixMilli()}
	if len(value) > 0 && !math.IsNaN(value[0]) && !math.IsInf(value[0], 0) { // JSON has no NaN: the whole batch would be lost
		ev.Value = value[0]
	}
	c.enqueue(ev)
}

// Flush sends queued exposures and goals now (also every 5 s and on Close). Only userIds and values are sent. While Flags is
// away or busy they wait and are tried again, up to 10,000.
func (c *Client) Flush() {
	for {
		c.evMu.Lock()
		if !c.retry {
			for k, n := range c.counts {
				var v any
				_ = json.Unmarshal([]byte(k.value), &v)
				c.queue = append(c.queue, Event{Type: "summary", Flag: k.flag, Value: v, N: n})
			}
			c.counts = map[sumKey]int{}
		}
		n := len(c.queue)
		if n > 500 {
			n = 500
		}
		batch := append([]Event(nil), c.queue[:n]...)
		c.queue = c.queue[n:]
		c.evMu.Unlock()
		if n == 0 {
			return
		}
		body, _ := json.Marshal(map[string]any{"events": batch})
		req, _ := http.NewRequest("POST", c.path("events"), strings.NewReader(string(body)))
		req.Header.Set("Authorization", "Bearer "+c.o.Key)
		req.Header.Set("Content-Type", "application/json")
		status := 0
		if res, err := c.o.HTTPClient.Do(req); err == nil {
			res.Body.Close()
			status = res.StatusCode
		}
		retry := status == 0 || status == 429 || status >= 500
		c.evMu.Lock()
		c.retry = retry
		if retry {
			c.queue = append(batch, c.queue...)
		}
		c.evMu.Unlock()
		if retry {
			return
		}
	}
}

// Close stops refreshing and the stream, after sending queued events.
func (c *Client) Close() {
	c.Flush()
	c.once.Do(func() {
		close(c.stop)
		c.mu.Lock()
		if c.stream != nil {
			c.stream.Body.Close()
		}
		c.mu.Unlock()
	})
}

func (c *Client) first(s string) bool {
	c.evMu.Lock()
	defer c.evMu.Unlock()
	if _, dup := c.seen[s]; dup {
		return false
	}
	if len(c.seen) > 50000 {
		c.seen = map[string]struct{}{}
	}
	c.seen[s] = struct{}{}
	return true
}

// Evaluate one flag of the current ruleset for a flat or nested context (multi-context, holdout).
func (c *Client) Evaluate(key string, ctx map[string]any) Result {
	c.mu.RLock()
	rs := c.rs // Flags is replaced whole on refresh, never changed in place
	c.mu.RUnlock()
	n := Normalize(ctx)
	r := EvaluateIn(&rs, key, n)
	f := rs.Flags[key]
	if f != nil && !c.o.NoEvents && !c.o.NoSummaries {
		v, _ := json.Marshal(r.Value)
		k := sumKey{key, string(v)}
		c.evMu.Lock()
		if _, has := c.counts[k]; has || len(c.counts) < 5000 {
			c.counts[k]++
		}
		c.evMu.Unlock()
	}
	id, ok := n["userId"]
	if !ok || id == nil || str(id) == "" {
		return r
	}
	if r.Reason == "holdout" {
		if c.first("\x00holdout\x00" + str(id)) {
			c.enqueue(Event{Type: "holdout", UserID: str(id), TS: time.Now().UnixMilli()})
		}
	} else if f != nil && f.Exp && Exposed(r) {
		v, _ := json.Marshal(r.Value)
		if c.first(key + "\x00" + str(id) + "\x00" + string(v)) {
			c.enqueue(Event{Type: "exposure", Flag: key, Value: r.Value, UserID: str(id), TS: time.Now().UnixMilli()})
		}
	}
	return r
}

// Exposed: experiments count people in a split or a rollout (fixed rules and targets don't).
func Exposed(r Result) bool {
	return r.Split >= 0 || r.Reason == "rollout_in" || r.Reason == "rollout_out"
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
