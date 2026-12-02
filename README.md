# vAll Flags SDKs

Client SDKs and CLI for [vAll Flags](https://flags.vall.fyi): feature flags and remote config.

The SDKs download an environment's ruleset once, get a push (server-sent events) when it changes, and poll every
30 seconds as a fallback (ETag, so unchanged costs nothing). Every check is evaluated **locally in memory**: no network
call per check, and the context you pass never leaves your process. If Flags is unreachable they keep the last ruleset;
before the first one arrives they return your fallback. No dependencies in any language.

| Dir | What | Package |
|---|---|---|
| [`js/`](js) | JavaScript/TypeScript SDK + `vall-flags` CLI (Node 18+, Bun, Deno, workers) | `@vall.fyi/flags` |
| [`go/`](go) | Go SDK, standard library only | `github.com/vall-fyi/flags-sdk/go` |
| [`python/`](python) | Python SDK, standard library only (3.8+) | `vall_flags.py` |

All three evaluate against the same test vectors (`testdata/vectors.json`) as the server.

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

## CLI

Comes with the npm package (`npx vall-flags …`), or as one file:
`curl -o vall-flags https://flags.vall.fyi/cli/flags.mjs && chmod +x vall-flags`. Needs a read-and-write key for changes.

```sh
export VALL_FLAGS_TOKEN=vk_live_… VALL_FLAGS_PROJECT=web-shop
vall-flags list
vall-flags set new-checkout on --env prod --note "launch"
vall-flags set new-checkout --rollout 25 --env prod
vall-flags eval new-checkout --env prod -c userId=u_42 -c plan=pro
vall-flags create button-color --type string --default blue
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
