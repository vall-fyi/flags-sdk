# @vall.fyi/flags

Feature flags and remote config from [vAll Flags](https://flags.vall.fyi), checked inside your app: no request per check, changes arrive as they
are made, no dependencies. For Node 18+, Bun and other servers. Keep the key on your server, never in a browser.

```sh
npm i @vall.fyi/flags
```

```js
import { createFlags } from "@vall.fyi/flags";

// a key from Flags → Settings → API keys (or your app's Env API key)
const flags = await createFlags({ key: process.env.VALL_FLAGS_API_KEY, project: "web-shop", env: "prod" });

if (flags.bool("new-checkout", { userId: "u_42", plan: "pro" })) {
  // new checkout
}
const days = flags.number("trial-days", { userId: "u_42" }, 14);
```

If Flags can't be reached, your app keeps the last values it has, or your defaults.

[Guide](https://vall.fyi/docs/flags/guides/sdks) · [Go, Python, Ruby, PHP, Java, .NET, Swift, Kotlin and the changelog](https://github.com/vall-fyi/flags-sdk)
