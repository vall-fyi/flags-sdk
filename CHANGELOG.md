# Changelog

All SDKs share one version. JavaScript, Python and Go are also served by Flags (`https://flags.vall.fyi/sdk.js`,
`/sdk/flags.py`, `/sdk/flags.go`, `/sdk/vall-flags.tgz`); the Go module is tagged `go/vX.Y.Z`.

## 0.5.4 (2026-12-31)

- Go, Python, Ruby, PHP, .NET, Kotlin and Swift: a goal value that isn't a number (NaN, infinity) no longer holds up or loses the
  events sent with it. **Update if you send goal values.**
- PHP: an answer that arrives cut off no longer replaces the flags it has; while Flags is away the next try comes after the refresh
  time, not with every request.
- Go: a user id that is a `uint64` or `int32`, and an attribute of your own string type, count like any other.
- .NET: the example at the top of the file compiles when copied.
- JavaScript and Java: no change in the code. The npm package has a README now.

## 0.5.3 (2026-12-26)

- Exposures and goals wait while Flags restarts, is busy or can't be reached, and are sent again. Until now up to 500 at once
  were lost. Closing the client sends all of them. In every SDK.
- Relay: an unreadable address or a client that hangs up half-way ends that request, no longer the relay. **Update if you run it.**
- JavaScript and relay: a request without an answer is given up after 10 seconds (`timeoutMs`), so a silent server no longer
  holds up the start or the next refresh.

## 0.5.2 (2026-12-23)

- `gt`/`lt` rules: a very long run of digits in an attribute no longer takes seconds to check (JavaScript, .NET, Java, PHP,
  Python, Ruby; Go had the same pattern without the slowdown). Results are the same as before.
- Swift and Kotlin: a change made while the connection was away, or a read that failed, is picked up when the stream is back
  or within 25 seconds. Until now it was missed until the next change.

## 0.5.1 (2026-12-21)

- New rule operator `has_any` ("has any of"): the attribute is a list, such as `roles` or `tags`, and one of its items is
  one of the values (`{ roles: ["editor", "billing"] }` matches `roles has_any admin, billing`). A single value counts as a
  list of one. Older SDKs skip a rule that uses it (the context falls through to the next rule): update before you add one.
- Holdouts reach prerequisites: a held-out person's prerequisite flags serve their control value too, so one evaluation
  no longer mixes the holdout and the normal answer.
- One condition grammar in every SDK, checked by the shared vectors (`testdata/vectors.json`):
  - Attributes are compared as text: strings as they are, booleans `true`/`false`, numbers as JavaScript writes them.
    A list or an object no longer matches `in`, `contains` and the other text operators (5 SDKs used to match the joined
    text `"A,B"`); use `has_any` for lists.
  - `gt`/`lt` take ASCII decimal numbers only (no hex, underscores or `Infinity`).
  - Patterns mean the same everywhere (`^`/`$` are the whole text, `\w` is ASCII).
  - Dates must be real (no 2027-02-29, offsets up to ±18:59); `semver_eq` compares long numeric pre-release parts exactly.
- Swift and Kotlin clients send `vall-flags-*/0.5.1` as their user agent (they evaluate on the server, nothing else changed).
- Tests: `js/test`, `python/test_vall_flags.py` and `go/vectors_test.go` are the same tests Flags runs, with this repo's
  paths; CI no longer calls the removed `js/cli.mjs`.

## 0.5.0 (2026-12-17)

- Ruby, PHP, Java, .NET, Swift and Kotlin SDKs; the relay (`js/relay.js`); holdouts, nested contexts, evaluation summaries,
  snapshots. The CLI moved to `vall flags` in `@vall.fyi/cli`.
