# vAll Flags SDKs

Client SDKs for [vAll Flags](https://flags.vall.fyi): feature flags and remote config.

The SDKs download an environment's ruleset once, get a push (server-sent events) when it changes, and poll every
30 seconds as a fallback (ETag, so unchanged costs nothing). Every check is evaluated **locally in memory**: no network
call per check, and the context you pass never leaves your process. If Flags is unreachable they keep the last ruleset;
before the first one arrives they return your fallback. No dependencies in any language.

| Dir | What | Package |
|---|---|---|
| [`js/`](js) | JavaScript/TypeScript SDK (Node 18+, Bun, Deno, workers) | `@vall.fyi/flags` |
| [`go/`](go) | Go SDK, standard library only | `github.com/vall-fyi/flags-sdk/go` |
| [`python/`](python) | Python SDK, standard library only (3.8+) | `vall_flags.py` |
| [`ruby/`](ruby) | Ruby SDK, standard library only | `vall_flags.rb` |
| [`php/`](php) | PHP SDK (ruleset cached in a shared file between requests) | `VallFlags.php` |
| [`java/`](java) | Java SDK, JDK only | `VallFlags.java` |
| [`dotnet/`](dotnet) | .NET SDK, BCL only | `VallFlags.cs` |
| [`swift/`](swift) | Swift client for iOS/macOS (public `vfc_` client key) | `VallFlags.swift` |
| [`kotlin/`](kotlin) | Kotlin client for Android/JVM (public `vfc_` client key) | `VallFlags.kt` |
| [`js/relay.js`](js/relay.js) | Relay: serves one project's flags inside your network, keeps serving if Flags is down | |

The server SDKs evaluate against the same test vectors (`testdata/vectors.json`) as the server.

## Get a key

Create an SDK key at [flags.vall.fyi/tokens](https://flags.vall.fyi/tokens), or reuse your app's
[Env token](https://env.vall.fyi/tokens) (read-only in Flags, same project/environment limits). Put it in your server's
environment as `VALL_FLAGS_KEY`. It's secret: never ship it to browsers.

## JavaScript / TypeScript

```sh
npm i https://flags.vall.fyi/sdk/vall-flags.tgz   # the npm tarball is served from flags.vall.fyi
# or a single file: curl -o flags.js https://flags.vall.fyi/sdk.js
```

`@vall.fyi/flags` isn't on the npm registry; the tarball at `https://flags.vall.fyi/sdk/vall-flags.tgz` is built from
[`js/`](js) and always matches the live server.

```js
import { createFlags } from "@vall.fyi/flags";

const flags = await createFlags({ key: process.env.VALL_FLAGS_KEY, project: "web-shop", env: "prod" });

if (flags.bool("new-checkout", { userId: user.id, plan: user.plan })) {
  // new checkout
}
const days = flags.number("trial-days", { userId: user.id }, 14);
const color = flags.string("button-color", { userId: user.id }, "blue");
const cfg = flags.json("checkout-config", { userId: user.id }, { trialDays: 14 });
```

## Go

```sh
go get github.com/vall-fyi/flags-sdk/go
# or a single file: curl -o flags.go https://flags.vall.fyi/sdk/flags.go
```

```go
import flags "github.com/vall-fyi/flags-sdk/go"

client, err := flags.New(flags.Options{Key: os.Getenv("VALL_FLAGS_KEY"), Project: "web-shop", Env: "prod"})
defer client.Close()
if client.Bool("new-checkout", map[string]any{"userId": user.ID, "plan": user.Plan}, false) { … }
days := client.Number("trial-days", map[string]any{"userId": user.ID}, 14)
```

## Python

```sh
curl -o vall_flags.py https://flags.vall.fyi/sdk/flags.py   # same file as python/vall_flags.py
```

```python
import os, vall_flags
flags = vall_flags.Flags(key=os.environ["VALL_FLAGS_KEY"], project="web-shop", env="prod")
if flags.bool("new-checkout", {"userId": user.id, "plan": user.plan}):
    ...
```

## Other languages

Ruby, PHP, Java and .NET work like the Python SDK; Swift and Kotlin like the browser client. Usage for each: https://vall.fyi/docs/flags/guides/sdks

## CLI

The CLI is `vall flags` in the [vAll CLI](https://vall.fyi/docs/flags/cli) (`npm i -g @vall.fyi/cli`); this package
no longer ships a `vall-flags` bin.

```sh
vall login                         # or VALL_FLAGS_API_KEY=vk_live_… (read and write for changes)
vall flags list -p web-shop
vall flags set new-checkout on -p web-shop --env prod --note "launch"
```

Full docs: [flags.vall.fyi/docs](https://flags.vall.fyi/docs).

## Tests

```sh
cd js && bun test                      # JS evaluation: shared vectors, rollout distribution
cd go && go test ./...                 # Go SDK against the shared vectors
python3 -I -B python/test_vall_flags.py   # Python SDK against the shared vectors
```

## License

MIT © 2026 [vAll](https://vall.fyi)
