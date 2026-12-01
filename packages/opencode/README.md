# `@cortexkit/opencode-antigravity-auth`

> [!CAUTION]
> **Google's Antigravity terms forbid how this plugin works.** Since 1 December 2026, section 6 of the [Antigravity terms](https://antigravity.google/terms/) forbids using Antigravity OAuth tokens directly in third-party software and repurposing Antigravity as a raw model proxy for another agent loop; this plugin does both. Google says a violation suspends Antigravity access, with an appeal path, and doesn't affect the rest of your Google account; earlier, users reported whole accounts suspended with `403 PERMISSION_DENIED` / `TOS_VIOLATION` ([#74](https://github.com/cortexkit/antigravity-auth/issues/74)). The terms permit running the unmodified Antigravity CLI as a tool or subagent instead. Don't use an account whose Antigravity access you can't afford to lose. The project is not endorsed by Google; use it at your own risk. Never include credentials, account files, or raw request/response dumps in Git or support reports.

One package for OpenCode 1.x (V1) and OpenCode 2.x general availability (GA), with server and terminal user interface (TUI) entries. Use Google sign-in for the Antigravity model catalog, a local account pool with rotation and quota limits, and the `/antigravity` menu/sidebar. The bundled `antigravity-auth` CLI provides account and quota commands; read its [standalone login pool-replacement behavior](docs/COMMANDS.md#standalone-cli) before using it with an existing pool.

This guide describes the current source tree, not an announcement that an unreleased version is available on npm. See the [project overview](../../README.md) and [current models and evidence caveats](docs/MODEL-VARIANTS.md). Gemini 4 Carbon offers Low, Medium and High, defaults to 262,144 output tokens, and draws from the ordinary Gemini quota pool, because Google reports no separate quota window for Carbon.

Gemini 4 Hydrogen adds Low, Medium and High (default) on OpenCode 1, and Low,
Medium, High (default) and XHigh on OpenCode 2 and Pi, requiring Pro or Ultra in
Antigravity. OpenCode 1 omits XHigh because its built-in Google library
(`@ai-sdk/google`) accepts only `minimal`/`low`/`medium`/`high` for `thinkingLevel`,
so XHigh would never reach the plugin. Hydrogen sends the native CLI's 262,144
output-token limit and numeric `100` for XHigh. A live probe on 13 November saw
all four levels accepted, each thinking longer than the one below; the server
does not name the level it served, so thinking depth is the evidence.
Hydrogen uses the ordinary Gemini quota pool; no Hydrogen-specific allowance has
been observed.

Gemini 4 Neon (`google/antigravity-gemini-4-neon`) also offers Low, Medium and
High (default), plus XHigh on OpenCode 2. OpenCode 1 omits XHigh for the same
Google library limitation as Hydrogen. Neon uses the ordinary Gemini quota pool
and a 512K context window. High is the default, as in the Antigravity app;
Google's model page lists Medium as the default instead.

## Host requirements and entries

OpenCode 1 from 1.18.4 (the first release with OpenTUI 0.4.5), or OpenCode 2 from 2.0.22.

| Host field | Required range |
| --- | --- |
| OpenCode engine | `>=1.18.4 <2` or `>=2.0.22` |
| V1 SDK peer (`@opencode-ai/plugin`) | `*` (checkout pin `1.17.13`) |
| GA SDK peer (`@opencode/plugin`) | `>=2.0.22` (checkout pin `2.0.22`) |
| OpenTUI core/keymap/solid peers | `>=0.4.5` each |
| `solid-js` peer | `>=1.9.0` |
| Node | `>=20` |

Peers are optional in the [manifest](package.json) because each host uses its matching runtime. The checkout pins V1 OpenTUI `0.4.5` and GA OpenTUI `0.5.14`; declared peer ranges alone do not establish that every host/runtime combination has been tested or works.

- `.` → `dist/index.js`, the legacy V1 root.
- `./server` → `dist/server.js`, the hybrid V1/GA server.
- `./tui` → [`src/tui/entry.mjs`](src/tui/entry.mjs), the V1/GA TUI dispatcher.

Top-level [`server.js`](server.js) and [`tui.js`](tui.js) forward directory-based loading to the public entries. There is no separate OpenCode 2 adapter package. Register the complete package, not a copy of `dist/` alone.

## Installation

Quit all OpenCode and Pi processes, then run:

```bash
npx @cortexkit/opencode-antigravity-auth setup
```

Read [guided setup](docs/CONFIGURATION.md#guided-setup) for explicit host selection, local versus approved-vault mode, dry-run, and bounded real-run metadata effects. Setup does not bypass stopped-host checks or complete OpenCode 2's native connection. See [migration and rollback](docs/MIGRATION.md) before upgrading an existing pool; a version pin alone is not an automatic-update hold.

- **OpenCode 1:** follow [V1 registration and login](docs/CONFIGURATION.md#opencode-1-manual-registration).
- **OpenCode 2:** follow [pool browser login](docs/OPENCODE-2.md#pool-browser-login), then select the saved **Antigravity** connection. Ordinary real Google keys/native credentials pass through unchanged.
- **Vault:** use the [approved vault method and custody guide](docs/VAULT.md); do not use vault activation for local pool mode.

After starting the host, open `/antigravity` for account, quota, routing, limits, diagnostics, and vault actions. Available actions depend on the active credential source. [Commands](docs/COMMANDS.md) covers the menu and standalone CLI.

## Contributor build and TUI

From the repository root:

```bash
bun install --frozen-lockfile
bun install --cwd tools/common-auth-build --frozen-lockfile --ignore-scripts
bun run build
bun run --cwd packages/opencode smoke:tui
```

Use **Bun 1.4.2** for TUI regeneration: `bun run --cwd packages/opencode build:tui`. The public loader selects `src/tui-compiled/tui.js` or the raw fallback `src/tui-raw/tui.tsx` for V1; OpenCode 2 has separate compiled/raw trees. Runtime support is probed before selection; unrelated import errors propagate. The private compiler and input archive are repository-only, never shipped.

`smoke:tui` installs fresh tarballs in a scratch consumer and checks resolution and renderer startup. It does not prove login, provider activation, or request serving in a real OpenCode host. Use an isolated host config/database for source work so test runs cannot change your usual accounts or conversations. See [development and release](docs/DEVELOPMENT.md) for the complete gates.

## Documentation

- [Configuration and manual installation](docs/CONFIGURATION.md)
- [Accounts, routing, quota, and storage](docs/MULTI-ACCOUNT.md)
- [Models and thinking variants](docs/MODEL-VARIANTS.md)
- [Troubleshooting](docs/TROUBLESHOOTING.md)
- [Claustrum vault](docs/VAULT.md)
- [Menu and CLI commands](docs/COMMANDS.md)
- [OpenCode 2](docs/OPENCODE-2.md)
- [Migration and rollback](docs/MIGRATION.md)
- [Development and release](docs/DEVELOPMENT.md)
- [Architecture](ARCHITECTURE.md), [structure](STRUCTURE.md), and [internal architecture guide](docs/ARCHITECTURE.md)
- [Antigravity API reference](docs/ANTIGRAVITY_API_SPEC.md) and [JSON Schema](assets/antigravity.schema.json)
- [Changelog](CHANGELOG.md)

## License

MIT. See [LICENSE](LICENSE).
