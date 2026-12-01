# Model Variants

OpenCode variants select the model's supported effort without adding a separate
picker entry for every tier. Use the plugin's current catalog rather than copying
an older model list into configuration.

The table lists the public picker models from the canonical [model registry](../../core/src/model-registry.ts). OpenCode exposes their IDs through `getAntigravityOpencodeModelIds()`.

| Model ID (under `google/`) | Variants | Quota |
| --- | --- | --- |
| `antigravity-gemini-4-neon` | `low`, `medium`, `high` (default), `xhigh` | Gemini pool |
| `antigravity-gemini-4-hydrogen` | `low`, `medium`, `high` (default), `xhigh` | Gemini pool pending bucket evidence |
| `antigravity-gemini-4-carbon` | `low`, `medium` (default), `high` | Gemini pool until a Carbon quota bucket is observed |
| `antigravity-claude-sonnet-5-5` | `low`, `medium`, `high` | `claude` |
| `antigravity-claude-opus-5-5` | `low`, `medium`, `high` | `claude` |

The catalog follows the Antigravity server model list. The [CLI 1.3.5 capture](../../../test-fixtures/agy-cli-1.3.5/README.md) records earlier catalog metadata, and the [CLI 1.5.5 server-map projection](../../../test-fixtures/agy-cli-1.5.5/carbon-model-metadata.json) records Carbon's three routes as of November 10, 2026. Catalog presence does not prove live entitlement.

## Claude 5.5

Both `google/antigravity-claude-opus-5-5` and
`google/antigravity-claude-sonnet-5-5` support `low`, `medium` and `high` effort.
Their advertised limits are 1,000,000 context tokens and 128,000 output tokens.

```bash
opencode run "Hello" --model=google/antigravity-claude-opus-5-5 --variant=high
```

Claude 5.5 uses adaptive thinking, not the older token-budget variants. A model
configuration uses the supported effort names:

```json
{
  "antigravity-claude-opus-5-5": {
    "name": "Claude Opus 5.5",
    "limit": { "context": 1000000, "output": 128000 },
    "modalities": { "input": ["text", "image", "pdf"], "output": ["text"] },
    "variants": {
      "low": { "thinkingLevel": "low" },
      "medium": { "thinkingLevel": "medium" },
      "high": { "thinkingLevel": "high" }
    }
  }
}
```

Claude 4.6 routes are retired. They refuse requests and are not aliases for 5.5.
Update saved model selections explicitly; old `max` or custom thinking-budget
examples do not define a supported Claude 5.5 effort.

## Gemini

Gemini 4 Neon offers low, medium, high (default) and xhigh on OpenCode 2 and Pi.
OpenCode 1 omits xhigh for the same Google library limitation as Hydrogen.
Neon uses the ordinary Gemini quota pool. The plugin gives it 524,288 context
tokens, the 512K window on Google's Antigravity model page (the server model
list reports 1,048,576, but the Antigravity app compacts Neon chats at 512,000),
and 262,144 output tokens. Its default level is High, as in Antigravity's model
list and the Antigravity app; Google's model page marks Medium as the default. The [CLI 1.5.9 capture projection](../../../test-fixtures/agy-cli-1.5.9/neon-evidence.json)
records all four accepted levels: `"LOW"`, `"MEDIUM"`, `"HIGH"` and the JSON
number `100` for XHigh.

Gemini 4 Hydrogen requires Pro or Ultra in Google Antigravity and exposes low,
medium and high (default) on OpenCode 1, and low, medium, high (default) and xhigh
on OpenCode 2 and Pi. OpenCode 1 omits xhigh because its built-in Google library
(`@ai-sdk/google`) accepts only `minimal`/`low`/`medium`/`high` for `thinkingLevel`,
so xhigh would never reach the plugin. Its 1,048,576-token context follows
Google's 12 November announcement; the native CLI sends 262,144 output tokens,
with an explicit caller cap taking precedence. The [CLI 1.5.5 capture projection](../../../test-fixtures/agy-cli-1.5.5/hydrogen-evidence.json)
from 13 November observes `"LOW"` and the JSON number `100` for XHigh, without a
thinking budget or `toolConfig`; medium and high follow Gemini 4 Carbon's
`"MEDIUM"`/`"HIGH"`. A live probe on 13 November saw all four levels accepted,
each thinking longer than the one below. The server does not name the level it
served, so thinking depth is the evidence.
Hydrogen stays on the ordinary Gemini quota pool.

Gemini 4 Carbon offers low, medium (default) and high variants, with a
1,048,576-token context and 262,144 output tokens; a caller's output cap still wins.
The [native CLI 1.5.5 Low capture](../../../test-fixtures/agy-cli-1.5.5/native-carbon-low.json)
observes `thinkingLevel: "LOW"`, `includeThoughts: true`, no thinking budget and
no `toolConfig`. MEDIUM/HIGH use the server-map enums and the same `toolConfig`
omission; those two efforts are inferred, not captured.
Carbon counts against the ordinary Gemini quota pool until a Carbon bucket is
observed; no Carbon-specific allowance is assumed.

Antigravity withdrew Gemini 3.1 Pro, Gemini 3.5 through 3.8 Flash, Gemini 4 Argon,
GPT-OSS 120B and `gemini-pro-agent`. The plugin refuses grouped and native tier
selectors before sending, without redirecting the request. Select Gemini 4 Neon
instead. Historical transcripts remain readable.
The Gemini 3.5 Flash routes left the server model map on November 6, 2026;
the helper routes `gemini-3-flash` and `gemini-3.5-flash-lite` are not retired.

```bash
opencode run "Hello" --model=google/antigravity-gemini-4-neon --variant=medium
```

## Explicit tier names

The resolver also accepts native tier-suffixed names, including
`antigravity-claude-opus-5-5-low`, `antigravity-claude-sonnet-5-5-high` and
`antigravity-gemini-4-neon-medium`. The grouped catalog entries with variants
are the normal picker interface.

The catalog uses the official CLI server model-list evidence linked above, with
withdrawn routes omitted.
Captured catalog data and low-effort Claude probes do not confirm the server
route and token budget for every model and effort.
