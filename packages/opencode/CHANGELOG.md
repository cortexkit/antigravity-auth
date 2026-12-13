# Changelog

## Unreleased

- When Google suspends Antigravity access for a vault account, the plugin now marks that login as suspended in the CortexKit vault, so the vault shows it and every runner skips it until the suspension is lifted.
- When run under CortexKit, which sets `CORTEXKIT_MODEL_FACTS`, the plugin takes model names, context and output limits and effort levels from the CortexKit Model Catalog for the models it serves, on OpenCode 2 and Pi. Without it, nothing changes.

## [3.2.16] - 2026-12-13

- When Google suspends Antigravity access for an account, the plugin now stops choosing that account. It tells routing the account is signed out, so other agents don't pick it, and in local mode it marks the account unusable and moves the request to another account.

## [3.2.15] - 2026-12-12

- Gemini 4 Neon, Hydrogen and Carbon now declare a 65,536-token output limit, the most Google returns, instead of 262,144. Hosts and tools that keep room in the context window for the declared output no longer set aside 262,144 tokens of a Neon chat. Requests without an explicit output cap still ask Google for 262,144 tokens, as Google's Antigravity CLI does.

## [3.2.14] - 2026-12-07

- When a Gemini model ends a step with thinking only and no answer or tool call, the plugin sends that request once more with a short instruction to answer, instead of ending the session with 'Antigravity finished without any reply text'. If the second attempt also ends empty, the error is reported as before (#132).
- Updated the shared library to common-auth 0.66.0. Nothing changes for users.

## [3.2.13] - 2026-12-05

- OpenCode 2 vault mode saves account changes that don't come from a request, such as a cleared rate limit, about a second after they happen instead of at the next request or at shutdown. An in-place plugin reload no longer reports a failed cleanup because such a change was still waiting (#131).
- Updated the shared library to common-auth 0.64.0. Nothing changes for users: its new account-matching option is not used.

## [3.2.12] - 2026-12-04

- Claude requests that declare tools no longer carry the plugin's extra Claude instructions (the tool-usage block, the interleaved-thinking hint and the `STRICT PARAMETERS` note in tool descriptions), and the `claude_tool_hardening` setting is retired. Since about 1 December, Google refuses Claude tool requests that carry them (#130). OpenCode's default agent text can still be refused; that is a known issue.

## [3.2.11] - 2026-12-04

- OpenCode 2.4.4 and later no longer refuse every Antigravity turn. 2.4.4 sends Google turns to a new API by default, and the plugin's models now name the Google package that keeps them on the API the plugin serves (#129).
- Gemini models no longer refuse every request when a tool's schema writes a list where one schema belongs, such as a draft-07 tuple `items` list. The list becomes one schema: its only element, or a union of its elements (#128).

## [3.2.10] - 2026-12-03

- Requests now match the current Antigravity CLI, agy 1.5.23 (#127): its user agent, a single tool list, a system instruction role, the new trajectory label, and a session id per conversation. Each existing conversation rebuilds Google's prompt cache once after the update.
- Pi 1.7 and later no longer resend a request after Antigravity finishes without any reply text; the plugin's own single retry is unchanged.
- Updated the shared library to common-auth 0.63.2 and the vault clients to claustrum-client 0.24.0 and subc-client 0.28.0. A vault account entry the client can't read no longer removes that account or the sign-in token the plugin last received for it from the vault: the account pauses, and resumes as soon as the vault lists it normally again.

## [3.2.9] - 2026-12-02

- The README now states plainly that Google's Antigravity terms, changed on 1 December 2026, forbid how this plugin works, and names the route Google permits instead.
- Updated the shared library to common-auth 0.63.0. During a vault outage, a late token rejection or a late vault read no longer drops a newer kept sign-in, and an old outage attempt no longer blocks the next one.
- On OpenCode 2 in vault mode, closing a project no longer fails when a request was cancelled before its first vault sign-in, and no longer reports success when saving account state failed (#125).
- On OpenCode 2, when a project fails to close cleanly, the antigravity-auth log now names each part that failed (#125).
- `antigravity-auth store relocate --offline --yes` now finishes an account store move that stopped right after it activated (#125).
- In vault mode with a routing service, a new session now waits for routing to pick an account instead of falling back to its own pick when routing is briefly unavailable. When the wait ends, the turn ends as waiting for an account.

## [3.2.8] - 2026-12-01

- Google removed Gemini 3.8 Flash, Gemini 4 Argon, and GPT-OSS 120B. The plugin now refuses requests for these models before sending them and suggests Gemini 4 Neon instead.
- Chat titles now use Gemini 4 Neon Low for requests that need the plugin's fallback model.
- `store relocate --offline --yes` now finishes an interrupted move after the old store starts pointing to the state folder, without changing the old store (issue #124, thanks @iceteaSA).
- OpenCode no longer switches accounts early based on a quota reading from a window that has already reset (issue #124, thanks @iceteaSA).
- When an OpenCode project closes, pending vault saves share a two-second deadline, and OpenCode reports any saves it could not confirm (issue #124, thanks @iceteaSA).
- When the vault can't be reached or hasn't granted an account, Antigravity Auth now refuses at once and no longer marks your Google accounts as failing.
- When two OpenCode processes start at the same moment on Windows, the second no longer gives up on a brief file-lock conflict.
- Updated the shared library to common-auth 0.61.1. During a vault outage, one waiting request tries the vault and the others refuse at once instead of all waiting.

## [3.2.6] - 2026-11-30

- Gemini 4 Neon now has a 512K context window, as on Google's model page, so long Neon chats compact before they pass it. Its default thinking level stays High, as in the Antigravity app, and the docs now say so (issue #123, thanks @iceteaSA).
- Refreshing settings now re-reads project settings files too, so an edit made by another process applies at once.
- In vault mode, a quota check no longer refuses an account whose route another process changed moments before.
- In vault mode, Check quota now gives up after 30 seconds if saving the result stalls, instead of waiting indefinitely (issue #120, thanks @iceteaSA).
- A slow quota check no longer replaces a newer reading or clears a wait added while the check was running (issue #121, thanks @iceteaSA).
- When quota and request-rate waits overlap, OpenCode honors the later retry time even if a quota check shows room (issue #122, thanks @iceteaSA).
- On shutdown, OpenCode retries account selections the local store was temporarily unable to save and reports if they remain unsaved (issue #122, thanks @iceteaSA).
- Re-adding the same account no longer restores an older verification or eligibility status (issue #122, thanks @iceteaSA).
- Updated the shared library to common-auth 0.60.5. Quota reset times without a timezone are now shown as UTC.
- In a narrow sidebar, an account whose quota window reset since the last check now says "reset since last check" instead of showing the old percentages.

## [3.2.5] - 2026-11-29

- When all routing slots are busy and the next check gives no answer, OpenCode keeps waiting instead of refusing immediately. It still never sends without routing approval.
- An older verification result no longer disables a local-store account after a newer check cleared it (issue #112, thanks @iceteaSA).
- If OpenCode cannot confirm that it saved a vault rate limit, it logs the failure and retries the next time it saves account state (issue #116, thanks @iceteaSA).
- On shutdown, OpenCode retries local-store writes blocked by a lock and reports any it cannot save, including pending rate-limit resets (issue #117, thanks @iceteaSA).
- `store relocate` now moves the account store only in the requested direction. If it is already in the destination folder, the command leaves it and any pre-move backup untouched (issue #115, thanks @iceteaSA).
- When OpenCode checks quota using the model list, the reset time now comes from the model with the least quota left; if models tie, it uses the later reset (issue #114, thanks @iceteaSA).
- After a quota window resets, OpenCode no longer keeps the account out of rotation based on that window’s old reading (issue #113, thanks @iceteaSA).
- A quota check no longer cuts short a request-rate wait just because there is quota left (issue #108, thanks @iceteaSA).
- Quota readings now save when a quota pool hasn't been used yet; before, the sidebar could stay on "no quota reading yet" (issue #118, thanks @timrichardson).

## [3.2.4] - 2026-11-28

- Background quota checks resume automatically if a crash leaves an incomplete lock behind (issue #95, thanks @iceteaSA).
- The Antigravity menu leaves an unreadable `antigravity.json` untouched and asks you to fix it before saving settings (issue #96, thanks @iceteaSA).
- Corrected several docs and code comments that no longer matched the code (issue #97, thanks @iceteaSA).
- Google's CONTINUATION finish now ends a reply like the output limit, instead of as an error.
- On OpenCode 2, cancelling an Antigravity sidebar update no longer waits for an earlier update to finish (issue #104, thanks @iceteaSA).
- On OpenCode 2, an Antigravity menu left open across a plugin reload asks you to reopen it instead of applying an old choice (issue #106, thanks @iceteaSA).
- An incomplete vault move marker no longer makes OpenCode use the new folder while the account list is still in the old one (issue #107, thanks @iceteaSA).
- On OpenCode 2, Antigravity sends requests without parent session information if OpenCode takes too long to look it up (issue #110, thanks @iceteaSA).
- If browser sign-in fails to start or times out, the next attempt can still receive the browser redirect instead of asking you to paste it (issue #111, thanks @iceteaSA).
- Streamed replies show their last text without waiting for usage totals, surface Google error events, and report stalls after text as incomplete (issue #98, thanks @iceteaSA).
- If an automatic resend hits a rate limit, the error asks you to slow down; cancelling the reply also cancels the resend (issue #99, thanks @iceteaSA).
- Cancelling one request no longer interrupts another request that's looking up the same Google project (issue #101, thanks @iceteaSA).
- When routing says all slots are busy and the next check gives no answer, the request asks you to wait instead of sending (issue #102, thanks @iceteaSA).
- Account routing now receives Google's rate-limit information after a streamed reply (issue #109, thanks @iceteaSA).
- A newly opened OpenCode workspace honors the same longer vault rate-limit wait as workspaces already open (issue #100, thanks @iceteaSA).
- If the vault stops responding, OpenCode no longer holds its account-state write locks indefinitely (issue #103, thanks @iceteaSA).
- OpenCode refreshes vault quota readings whose timestamps are ahead of the clock instead of waiting for the clock to catch up (issue #105, thanks @iceteaSA).
- Partial quota checks no longer end a rate-limit wait early: they must show room in the window that caused the wait, or in every window if the cause is unknown (issue #108, thanks @iceteaSA).

## [3.2.3] - 2026-11-27

- A five-hour quota check no longer clears a Gemini weekly rate limit near its reset, and a weekly check with quota can clear a short retry wait (issue #86, thanks @iceteaSA).
- An OpenCode workspace saving request activity no longer brings back a rate limit that a quota check cleared, even in another workspace or after a restart (issue #86, thanks @iceteaSA).
- On OpenCode 2.2.0 and later, the server plugin now asks the host for only session-deletion events instead of receiving every public event (issue #90, thanks @iceteaSA).
- Quota checks try the model list when Google's quota summary contains no recognized pools, including when you choose “Check quota now” in vault mode ([issue #91](https://github.com/cortexkit/antigravity-auth/issues/91), thanks @iceteaSA).
- Reloading or shutting down OpenCode no longer hangs when a debug log writer has already failed and closed ([issue #92](https://github.com/cortexkit/antigravity-auth/issues/92), thanks @iceteaSA).
- On OpenCode 2, the sidebar retries a stalled update and follows you to a different session without waiting for the old one ([issue #93](https://github.com/cortexkit/antigravity-auth/issues/93), thanks @iceteaSA).
- The OpenCode 2 vault sidebar shows the newer quota amount and check time if quota changes while the sidebar is refreshing ([issue #94](https://github.com/cortexkit/antigravity-auth/issues/94), thanks @iceteaSA).

## [3.2.2] - 2026-11-26

- On OpenCode 2 in vault mode, a workspace now sees rate limits recorded by another workspace and stops routing requests to the affected account until its limit resets ([issue #86](https://github.com/cortexkit/antigravity-auth/issues/86), thanks @iceteaSA).
- A quota check that only reports the five-hour allowance no longer clears a weekly rate limit. The weekly allowance must also be reported with quota remaining ([issue #86](https://github.com/cortexkit/antigravity-auth/issues/86), thanks @iceteaSA).
- A slow vault read no longer blocks later background quota checks or hangs plugin shutdown (issue #87, thanks @iceteaSA).
- On OpenCode 2, a failed Antigravity menu action no longer says the change was saved (issue #89, thanks @iceteaSA).
- Claude now receives text and attachments sent alongside tool results instead of silently losing them ([issue #88](https://github.com/cortexkit/antigravity-auth/issues/88), thanks @iceteaSA).

## [3.2.1] - 2026-11-24

- On OpenCode 2, reloading the plugin while the Antigravity sidebar or menu is loading no longer shows a disposal error (issue #84, thanks @iceteaSA).
- Updated the shared library to common-auth 0.59.0.
- Changelog note missing from 3.2.0: on OpenCode 2, a reply that sends no bytes at all for 180 seconds now stops, down from 300 seconds. 3.2.0 gives all three hosts one limit, and OpenCode 1 and Pi already used 180 seconds. Streamed thinking text resets the timer, and the wait before a reply starts keeps its own 10-minute limit (issue #85).

## [3.2.0] - 2026-11-24

- Removed the plugin's `google_search` tool and every Antigravity image-generation model, on both OpenCode hosts. A saved `googleSearch` model option or a retired model in `account_models` is ignored with a warning. Attaching images to a prompt still works.
- Refusals now name their cause with fixed text: Google suspending Antigravity access for an account, Google asking you to slow down, an unreachable vault, or a vault that hasn't granted the account. Other Google refusals point to the plugin log, which keeps the details without credentials.
- `failure_ttl_seconds` now also limits how long a cache-first wait remembers a failed account.
- On OpenCode 2, `quiet_mode` hides Antigravity request notices and `toast_scope` can include notices from child sessions. Plugin auto-recovery and automatic updating remain OpenCode 1 features.
- On OpenCode 2, the Antigravity menu still opens when you return to a session you switched away from while it was loading (#83).
- Pasted Google sign-in links must match the sign-in you started. You can also paste just the authorization code on either OpenCode host.
- When Gemini ends a response with a malformed tool call before any reply text, the request is sent once more instead of failing (#79).
- A rate limit cleared in the OpenCode 2 vault menu no longer comes back when another workspace saves an older limit (#80).
- Tool arguments and results with an object named `thinking` are sent intact (#81).
- User and assistant messages that start with thinking or debug marker text are no longer replaced by a period (#82).
- Antigravity refusals no longer show Google's raw diagnostics or cause unintended retries. In-flight local sign-ins and refreshes stop if the credential source changes.
- OpenCode 2 now uses each location's thinking, signature-cache and debug settings and shows every action offered by the Antigravity account drawer.
- Both OpenCode hosts now honor health-score and token-bucket settings when routing through the account store or vault.
- In vault mode, a manual "Check quota now" that finishes after the background check no longer replaces its newer reading ([#78](https://github.com/cortexkit/antigravity-auth/pull/78), thanks @iceteaSA).

## [3.1.13] - 2026-11-23

- When vault routing has no room for a new request, OpenCode waits for capacity before sending it to Google. Cancelling or reaching the pre-response time limit stops the wait without sending the request.
- Update the shared authentication library to common-auth 0.57.0. Its other changes are opt-in or don't apply to antigravity-auth.

## [3.1.12] - 2026-11-21

- On OpenCode 2 in vault mode, a workspace that hit a rate limit now picks up the background quota check's newer reading without a restart, and one workspace no longer overwrites another's newer cooldown ([#77](https://github.com/cortexkit/antigravity-auth/issues/77)).

## [3.1.11] - 2026-11-20

- In vault mode, a Google login that needs browser verification or isn't eligible for Antigravity is marked in the vault, so routing skips it and the vault shows it needs action; the mark clears after that login serves again.
- Embed the published common-auth 0.56.1 release.
- Use claustrum-client 0.21.0
- Embed the published common-auth 0.56.0 release.
- Refresh local account quota based on when each account was last checked, even when the sidebar is active. Background checks skip accounts with fresh quota.
- Keep newer quota readings and rate-limit decisions when older quota checks finish late.
- Don't impose a long quota wait based on an empty quota window that has already reset.
- Skip fresh vault accounts during background quota checks, even if another account has no reading yet.
- Embed published common-auth 0.55.2: routing now sends an explicit empty account list when a continuation has no candidates.
- If vault routing refuses its first account choice and specifies a wait of at most five seconds, wait and ask once more. Stop waiting on cancellation; a second refusal is final.
- `antigravity-auth list` and `quota` no longer read or refresh local sign-ins when the vault serves your accounts directly or through the Thalamus agent runner, or when the account source cannot be read. Use `/antigravity` in OpenCode to see your accounts and quota.
- A model response that stalls, is aborted, is cancelled or is cut off before its end now fails with an error and closes its connection, instead of hanging or being passed on as a complete answer.
- Once the 10-minute wait for Google's first answer has run out, a failure while reading an answer no longer sends the request to Google again.
- An empty answer is retried at most `empty_response_max_attempts` times for each request; another request finishing no longer resets that count.
- Identical Gemini thinking in two different sessions is now shown in both, and the plugin remembers shown thinking for a bounded number of sessions instead of for the life of the process.
- With `thinking_warmup` on, a warmup that keeps failing stops after two attempts per session instead of running before every request.
- Repairing a long tool history with many unmatched tool results no longer slows down with the square of its length, and an unconfirmed rate-limit refusal no longer re-reads the whole request.
- The debug line that counted responses on the current account is renamed so it no longer claims to count every request for the message.
- Avoid rereading unchanged OpenCode 1 sidebar snapshots, and persist the bounded signature cache without blocking on file I/O.
- When Google reports no capacity for a model, the plugin moves to another account at most once per request instead of trying every account.

## [3.1.10] - 2026-11-19

- Add Gemini 4 Neon with Low, Medium and High (default) on OpenCode 1, plus XHigh on OpenCode 2 and Pi. As with Hydrogen, OpenCode 1's built-in Google library cannot pass XHigh to the plugin. Neon uses the ordinary Gemini quota pool.
- Embed published common-auth 0.55.1: the Windows setup process check retries once after a PowerShell crash, and vault logins whose sign-in kind doesn't match their type are refused.

## [3.1.9] - 2026-11-18

- Ask vault routing on the first model request in each session and model family, including generate and compaction requests. Titles don't set or move the session's account, routing's choice survives roster reordering, and proactive account switching stays off while routing is available.
- Keep local store paths and internal error details in the plugin log, not in OpenCode or Pi model-call errors.
- Send vault routing the eligible account list and honor its pick despite local cooldowns. Ask routing before switching when a dated quota window shows zero or Google says the account is ineligible or needs verification. After a rate limit without that quota evidence, wait on the same account within the retry budget.
- Embed published common-auth 0.55.0, which adds routing's continue question and the signed-out report.

## [3.1.8] - 2026-11-18

- Embed published common-auth 0.53.0: while Pi uses the vault, it no longer keeps a copy of its own Google login, and any old saved copy is deleted. Leaving vault mode removes the vault marker and asks you to sign in again with `/login google`, and a leftover vault marker is never sent to Google as a login.
- Embed published common-auth 0.52.1, including safe vault-unreachable messages and stale RPC port cleanup at startup.
- Keep diagnostic error codes out of runtime-layout refusal messages so OpenCode does not mistake them for retry hints; retain the codes in the plugin log.

## [3.1.7] - 2026-11-17

- Troubleshooting explains that on OpenCode 2.3 a Google sign-in picked right after start can lack the plugin's methods, and how to get them back.
- The OpenCode 2 end-to-end test waits for the plugin to load before reading OpenCode's sign-in list, as OpenCode 2.3's own CLI does.
- Tell OpenCode 2 not to replay failed Antigravity bridge requests, including buffered generations that bypass the retry hook.
- Rewrite Pi and Pi-Bolt's stock system-prompt opener to the shorter coding-assistant identity accepted by Antigravity ([#76](https://github.com/cortexkit/antigravity-auth/issues/76)).
- Remove only the codemode clause from Pi's stock docs bullet in outgoing system prompts to avoid Antigravity's false quota refusal, preserving its other documentation pointers.
- Keep plugin refusal messages from triggering OpenCode's automatic retries, including requests Antigravity refuses without a stated reason.

## [3.1.5] - 2026-11-16

- Convert multi-type Gemini tool parameters to compatible unions instead of sending rejected type arrays, including tools accepting every JSON type in OpenCode and Pi.
- Discard cached vault quota readings when a login's route or credential changes, so a replacement login cannot inherit the previous login's quota waits.
- Update the bundled common-auth to 0.52.0: setup's Windows process check starts PowerShell by its full system path and prefers PowerShell 7.

## [3.1.4] - 2026-11-16

- Rewrite OpenCode 2.3's “running in” host identity wording while preserving non-identity mentions and paths.
- Normalize OpenCode Code Mode namespace references in system prompts (thanks to Will, [#75](https://github.com/cortexkit/antigravity-auth/pull/75)).
- Treat message-only request limits as unconfirmed in OpenCode and Pi instead of inferring quota exhaustion from their wording; OpenCode keeps a long wait only when a recent quota reading for the selected account and model shows no available quota.
- Report the newest failure when a request fails on several accounts or endpoints, instead of an older retained 429 (thanks to Marcos Santanna, [#72](https://github.com/cortexkit/antigravity-auth/pull/72)).
- Embed published common-auth 0.50.0; no plugin behaviour changes.

## [3.1.2] - 2026-11-14

- Neutralise OpenCode and Pi harness self-identification only in outgoing system instructions so Google does not mistake the host's prompt for a quota failure (#70). Unconfirmed request limits now use a short model-specific cooldown and stop after two retries instead of stalling the turn.
- Troubleshooting explains that OpenCode 2.3 copies OpenCode 1's Google login on a fresh database, and how to sign in with the plugin's own method.

## [3.1.1] - 2026-11-14

- A stored quota reset no longer blocks a model after Google gives new quota; a long reset is kept only when the quota reading shows the pool empty. `/antigravity` can clear an account's limits.
- Concurrent settings saves are no longer refused by mistake on Linux under Bun, using published common-auth 0.49.2 and its shared path helper.

## [3.1.0] - 2026-11-13

- Gemini 4 Hydrogen offers Low, Medium and High (default) on OpenCode 1, and Low, Medium, High (default) and XHigh on OpenCode 2 and Pi. OpenCode 1 omits XHigh because its built-in Google library cannot pass that thinking level to the plugin. Hydrogen requires a Pro or Ultra subscription in Google Antigravity.
- In vault setups, a request made while the vault is briefly unreachable now waits up to 10 seconds for it, once per outage, instead of failing at once. A credential the plugin already holds still serves without waiting.
- In routed vault setups such as Thalamus, the plugin reports its own waits, so the agent's app can show why it's waiting and when it tries again.
- In routed vault setups such as Thalamus, each completed streamed reply is now reported to routing as served. Before, a streamed Gemini reply that finished normally was never reported, because the plugin ends the stream at the reply's finish event without waiting for the server to close it.
- Requests now match Google's current agy CLI (1.5.8) instead of 1.3.5: its version, request labels and step numbering, session id, one entry per tool, TLS protocol list, and no extra "[Continue]" after a Gemini tool result. Gemini 3.8 Flash, Claude Sonnet 5.5 and Claude Opus 5.5 send the CLI's thinking level ("LOW", "MEDIUM" or "HIGH") with no fixed token budget, so Flash Low now thinks at the server's LOW level instead of a 1,000-token budget.
- Under the hood, embedded common-auth is now published 0.49.1. It fixes a vault on/off switch that could leave an older account list in place, and stops a settings edit from being refused when it overlaps another write on Bun 1.4.

## [3.0.42] - 2026-11-12

- In routed vault setups such as Thalamus, a request whose account routing refuses now sends nothing and ends with "Routing has no Antigravity account available for this request right now; try again later.", with routing's wait in `Retry-After`.
- Under the hood, embedded common-auth is now published 0.47.0: a lock release waits until its lock file is gone, and account routing can return a refusal when the caller opts in.

## [3.0.41] - 2026-11-12

- Settings now live in `antigravity-auth.jsonc` in the shared CortexKit config folder (`~/.config/cortexkit/` by default). The first start copies `antigravity.json` there once, leaves the old file unchanged and writes `antigravity.json.MOVED_READPLEASE` beside it. Menu changes are saved to the new file and keep its comments. An OpenCode install with its own config folder or its own vault folder keeps using `antigravity.json`.
- A project settings file (`.cortexkit/antigravity-auth.jsonc`, or the old `.opencode/antigravity.json`) now applies only `quiet_mode`, `toast_scope`, `session_recovery`, `claude_tool_hardening` and `claude_prompt_auto_caching`. Any other setting there is ignored, and `/antigravity` → Diagnostics names it.
- An invalid setting value is now skipped and its default applies, instead of the whole file being ignored or the value being clamped. Diagnostics names each skipped value.
- Per-account quota floors are now keyed by a stable account id, so they survive signing in again. A floor that can't be matched to one account isn't moved, and Diagnostics says so.
- `tool_id_recovery` and `max_backoff_seconds` are retired; the move reports them as not moved. The plugin never read either one.
- Per-account model lists are now enforced (#67): `account_models` in `antigravity-auth.jsonc` limits which models each account serves, in local and vault modes. A listed model covers its thinking tiers and aliases, an account without a list serves every model, and a request no account may serve ends with a 412 that names the setting. Set lists from `/antigravity` → Accounts → Models.
- In routed vault setups such as Thalamus, a session's first request now waits up to 2 seconds for routing's account choice, instead of 0.5 seconds, before using the plugin's own choice.
- Updated the embedded common-auth library to 0.45.0: a leftover lock temp file from a crashed process is now cleaned up the next time that lock is taken.

## [3.0.40] - 2026-11-11

### Added

- In Thalamus and other routed vault setups, antigravity-auth now reports each request's usage for billing, and logs which account source served it. On OpenCode 2, the account-source line goes to the host process's stderr.

### Changed

- Vault setup now asks for antigravity-auth's account access in the same approval, so no separate `ck auth grant` is needed with a current vault.
- Updated the embedded common-auth library to published 0.44.0 and the Claustrum client to 0.18.0.

## [3.0.39] - 2026-11-10

### Added

- Gemini 4 Carbon (Low, Medium, High) is available on OpenCode and Pi.

### Changed

- Vault approval requests from setup now show "Antigravity sign-in for OpenCode" or "Antigravity sign-in for Pi".
- Updated the embedded common-auth library to published 0.43.0 and the Claustrum client to 0.17.0.

### Fixed

- Fix the Antigravity menu not opening in OpenCode 2 after switching to a session in another folder. Polling follows the session's location and releases unused location clients. A menu command with no Antigravity window showing that session now explains why no menu appeared.

## [3.0.38] - 2026-11-08

### Added

- Add account on OpenCode 2 now also takes a pasted redirect URL, so it works over SSH. The sign-in list gains "Google (antigravity-auth pool, paste redirect URL)", which asks for the address your browser ends on and never waits for the browser to return. The side menu's Add account shows a paste box and finishes on whichever comes first: the pasted address or the browser returning.

## [3.0.37] - 2026-11-08

### Fixed

- In vault mode, a short busy refusal from the CortexKit vault service no longer drops the last good credential, so requests keep being served. The vault client libraries move to claustrum-client 0.16 and subc-client 0.24, which can report that busy state.

### Changed

- Embedded common-auth 0.42.0. Nothing else changes for antigravity-auth users.

## [3.0.36] - 2026-11-07

### Fixed

- On OpenCode 2, every action in the Antigravity side menu works again. Since 3.0.0 the server had refused all of them (Add account, Remove, Enable/Disable, the three "Use for" choices, Check quota now, the killswitch, log level and wire dump) because the menu sent an old request format. Each one now goes through the server's own menu actions, with the same labels and order.

### Changed

- On OpenCode 2, Remove asks "Remove account N? Its saved login is deleted.", the same confirmation as OpenCode 1.
- On OpenCode 2, the side menu shows the Vault section in local and vault mode, as OpenCode 1's `/antigravity` menu already does.
- In vault and Thalamus mode, the OpenCode 2 side menu hides the local account buttons that the server doesn't offer there (Add account, Remove, Enable/Disable and the three "Use for" choices).
- "Add account" on OpenCode 2 needs the browser to reach this machine. If the sign-in doesn't return within 5 minutes it stops with "Antigravity sign-in did not complete." and saves nothing. OpenCode 1 also accepts a pasted sign-in link.

## [3.0.35] - 2026-11-07

### Added

- Embedded common-auth 0.40.0: OpenCode and Pi hosts inside Thalamus use its vault accounts without plugin enrollment; outside Thalamus, vault and local-account behavior is unchanged.

## [3.0.34] - 2026-11-07

### Fixed

- On OpenCode 2, refusing a Google model that Antigravity doesn't serve now names the model and the matching Antigravity model; a refused non-model request has its own message (#65).

## [3.0.33] - 2026-11-07

### Fixed

- Embedded common-auth 0.39.1: a lock file is now created in one step, so a crash while taking a lock can no longer leave an empty lock that blocks the next start.

## [3.0.32] - 2026-11-06

### Fixed

- Pi now finishes saving vault state before a session ends or Pi exits, so a quick restart no longer refuses requests for a few seconds.

### Changed

- Embedded common-auth 0.39.0. Nothing changes for antigravity-auth users.

## [3.0.31] - 2026-11-06

### Changed

- Gemini 3.5 Flash is removed because Antigravity no longer offers it; use Gemini 3.8 Flash instead. Title requests for a model the plugin doesn't serve now go to Gemini 3.8 Flash Low.
- The refusal for a retired model now names current models: Gemini 3.8 Flash, or Claude Sonnet 5.5 or Opus 5.5.
- Embedded common-auth 0.38.0 and claustrum-client 0.15.0. Nothing changes for antigravity-auth users.

## [3.0.30] - 2026-11-03

### Fixed

- Setup for OpenCode 2 now reports the real error when the account store can't be read, and suggests reconnecting an existing pool only when that pool would actually serve a request. Thanks to @mv2sa (#62).

### Changed

- Embedded common-auth 0.34.0: on Windows, releasing a lock file the system briefly holds now retries instead of failing.

## [3.0.29] - 2026-11-02

### Fixed

- Gemini 4 Argon requests no longer try a free account that doesn't offer the model again on every request: the plugin remembers that answer for up to an hour (or until the account's quota reading changes), and tries accounts that report an Argon allowance first. (#63)

## [3.0.28] - 2026-11-02

### Changed

- On OpenCode 2 in vault mode, background quota checks now read the shared insula cache first, as OpenCode 1 does, and ask Google only when insula has no usable reading. "Check quota now" still asks Google directly.

### Fixed

- On OpenCode 2 in vault mode, the first request in a newly opened project no longer fails with "The vault roster is not available yet" while the vault is still answering; it waits for the first account list for up to 30 seconds, and stops at once if the request is cancelled. (#61)
- Retry times from Google are read the same way everywhere, so OpenCode 2 now receives a matching `Retry-After` on quota and rate-limit failures, and a failure thrown before headers keeps its real status.

## [3.0.26] - 2026-11-02

### Fixed

- OpenCode no longer refuses to open a healthy account store, or fails an OpenCode 2 reconnect, when another process saves a quota reading at the same moment.

### Changed

- A failed OpenCode 2 reconnect now logs which step failed, as a fixed code with no account data.

## [3.0.25] - 2026-11-01

### Fixed

- Waits for a pool that mixes rate-limited, cooling-down and low-quota accounts now use one estimate for the next usable account, and refusals no longer show a reset time that has already partly passed.

## [3.0.24] - 2026-11-01

### Added

- OpenCode 2 can reconnect an existing local Antigravity pool without browser consent, adding accounts, or refreshing their credentials.

### Fixed

- Request waits and soft-quota protection now use only the accounts eligible for that request, including operator and model exclusions, and honor account cooldowns.

## [3.0.23] - 2026-11-01

### Changed

- In vault mode, OpenCode now also tells a CortexKit routing service when an account's quota group is used up. A report needs both Google's "quota exhausted" refusal and a dated 0% reading for that group, and only that group is blocked.
- `OPENCODE_ANTIGRAVITY_AUTH_VAULT_DIR` sets one vault folder for several OpenCode hosts, so a runner that starts many hosts needs one approved enrollment instead of one per host.
- After a crash or power loss, an old plugin's leftover process record no longer blocks the vault or account-store move until an unrelated program with the same process number exits.

## [3.0.22] - 2026-10-31

### Added

- OpenCode vault mode can optionally ask a local CortexKit routing service which account should serve a session's first chat request and report which account served a reply. Titles, summaries and retries do not ask for routing, and requests fall back to the plugin's choice if routing does not answer in time. Pi is unchanged.

### Changed

- Quota windows without a dated reading now stay visible as greyed `no reading` rows, without a bar or percentage. Accounts with no readings keep their quota groups visible.

### Fixed

- Windows now retries brief lock-file sharing errors while waiting for an account-file lock, through common-auth 0.33.0.

## [3.0.21] - 2026-10-31

### Changed

- OpenCode 1 and 2 sidebar quota bars now fill as quota is used, while the percent-left figure stays unchanged. Narrow sidebars shrink bars before dropping reset times.
- Reading age now has its own `checked … ago` line under each account's quota windows, and group titles use the normal text colour.
- The sidebar panel now uses its full width without the blank row or side margins.
- Collapsed account rows now end with the status dot and show their quota summary complete or not at all. Stale accounts and accounts not serving the current session are greyed out.
- Quota windows without a known reading time are hidden instead of implying quota is available. Accounts without dated readings show "no quota reading yet".
- `header.label` and `header.showVersion` settings keep working, and the header never substitutes `LIMITED` for the version.

## [3.0.20] - 2026-10-30

### Changed

- The minimum OpenCode 1 version is now 1.18.4, the first release that ships the terminal UI library the sidebar is built for.
- The sidebar header always shows the plugin version; it no longer switches to LIMITED during quota backoff.

## [3.0.19] - 2026-10-28

### Changed

- Soft quota reserve is now off by default. Existing `soft_quota_threshold_percent` values are kept; set it to `80` in `antigravity.json` to retain the previous 20-percent reserve.

### Fixed

- Soft quota refusals now explain how to set `"soft_quota_threshold_percent": 100`, and quota floor refusals point to `/antigravity → Limits`.

## [3.0.18] - 2026-10-28

### Fixed

- Updating OpenCode 2 from 3.0.16 or earlier to 3.0.17 without restarting no longer breaks Antigravity. A process that ran an older plugin keeps the account store in OpenCode's config folder until restart, logs the deferral once, and moves the store on the next restart.

## [3.0.17] - 2026-10-28

### Changed

- The local account store now moves out of OpenCode's watched config folder into `~/.local/state/cortexkit/antigravity-auth/opencode/`, respecting `XDG_STATE_HOME` and using an `opencode-<16 hex digits>/` folder for other config roots. Accounts, sign-ins and quota move with it; Pi's files do not move.
- The move waits until every OpenCode using that config folder has restarted on this version, and until local accounts are active. Close every OpenCode before upgrading. If the state folder's path goes through a symbolic link, the store stays where it is; set `XDG_STATE_HOME` to the real path to resolve it.
- The old store is kept as a backup. Never delete `antigravity-accounts.json.store.pointer.json` in the config folder: older versions need it to find the moved store.
- Before downgrading to 3.0.15 or earlier, close every OpenCode and run `npx @cortexkit/opencode-antigravity-auth store relocate --back --offline` to replace the backup with current accounts. Downgrading to 3.0.16 needs no extra step.

### Fixed

- Windows vault and account files now work at paths of 260 characters or more instead of timing out on a lock.

## [3.0.16] - 2026-10-27

### Fixed

- Windows now finds stores migrated in the old `%APPDATA%\opencode` folder instead of showing no accounts or starting a second store. If both folders contain a store, the error names both and asks you to keep one.

### Changed

- This release can read a store moved by a later release, so returning to 3.0.16 after that move needs no extra step. No account store moves in this release.

## [3.0.15] - 2026-10-27

### Fixed

- OpenCode 2 now shows background vault quota readings in the sidebar with their age and last-check time instead of "no quota reading yet".
- Vault quota checks now save all accounts' readings in one write instead of one write per account.

### Changed

- The OpenCode 2 sidebar now matches OpenCode 1, using host theme colours, a versioned `▼`/`▶ ANTIGRAVITY` header, persistent click-to-collapse, Quota and Routing headings and the host's section indent, without the health line.

## [3.0.14] - 2026-10-27

### Changed

- Vault files, the signature cache and new debug logs now move out of OpenCode's watched config folder to `~/.local/state/cortexkit/antigravity-auth/opencode/`, respecting `XDG_STATE_HOME`. Vault enrollment carries over, the signature cache is rebuilt, and old logs stay where they were. The account store does not move yet.
- Close every OpenCode before upgrading: the move waits while an older plugin is running. Conflicting vault files stop account serving with an error naming both paths, never a fallback to local accounts.
- To downgrade, close every OpenCode, move vault files back to `antigravity-auth-vault/` in the config folder, and delete `layout.json` from the new folder. Until then, older versions remain in vault mode and refuse requests.
- `OPENCODE_ANTIGRAVITY_LOG_DIR` now sets the debug log folder and takes precedence over `log_dir`.

### Fixed

- Gemini now accepts nullable tool-schema types such as `["string", "null"]`, sent with `nullable: true`.
- Builds now work under folders named `antigravity`, `plugin`, `hooks` or `rpc`; the sidebar check no longer matches parent folder names.
- Windows setup no longer fails when a file lock disappears while another process waits for it.
- Empty-response errors now say "1 attempt" instead of "1 attempts".

## [3.0.13] - 2026-10-27

### Added

- Paid Pro accounts now show their separate Gemini 4 Argon weekly allowance in an Argon group. Argon account choice uses that allowance without blocking Gemini; accounts without an Argon allowance are unchanged.

### Fixed

- OpenCode 2 now replaces a stalled vault connection after 30 seconds, limits each connection attempt to ten seconds, and shares one connection per process instead of per project.
- OpenCode 2 background vault quota checks and the manual "Check quota now" action work again, following each project's background refresh setting.
- Vault grant guidance in OpenCode and Pi now names the approved enrollment when it differs from the default name.
- OpenCode 2 now reads vault enrollment files far less often while still observing approvals and disconnects on the next read.
- Unchanged vault account lists no longer rewrite lock files on every check.

## [3.0.12] - 2026-10-26

### Fixed

- Vault menus now explain how to upgrade an incompatible Claustrum vault with `ck upgrade`, or keep using local accounts.
- Cancelling a request during a vault credential refresh now ends as cancelled instead of reporting the earlier credential as rejected.

## [3.0.11] - 2026-10-23

### Fixed

- Manual quota checks no longer let the separate Gemini 4 Argon allowance overwrite Gemini quota on Pro accounts, or show a suspended five-hour limit as stale.
- Quota errors with a reset time now hold the account off that model until the stated reset, while other accounts remain usable.
- Gemini tool schemas no longer keep `items` on non-array types or `properties` on non-object types.
- Shutdown now runs every cleanup step even if an earlier step fails, and still reports the error.
- Setup and vault menus now distinguish an incompatible older vault from a vault that is not running.

## [3.0.10] - 2026-10-22

### Fixed

- A model unavailable to one account now moves the request to the next account without a second-server retry or a rate-limit cooldown for the pool.
- Requests fail immediately with a clear message when none of the configured accounts has the requested model.
- Google permission refusals are no longer retried on the second server.

## [3.0.9] - 2026-10-21

### Fixed

- Quota checks now use only Google's main Antigravity server, avoiding Gemini allowance from a different pool. If it is unavailable, the sidebar keeps the last good reading and marks it as old.

### Changed

- OpenCode 1 vault mode now uses recent readings from the vault's quota service before asking Google, avoiding duplicate quota requests.

## [3.0.8] - 2026-10-20

### Changed

- When the vault is unreachable, model requests and quota checks keep using each account's last good credential. Rejected credentials are dropped immediately, and revoked accounts stop being served shortly after the vault reconnects.
- OpenCode 1 now reads vault accounts on connection, reconnect and change notices instead of polling every five seconds. Vaults without change notices retain polling.
- The collapsed OpenCode 1 sidebar now shows each account's lowest remaining quota window per group, or only its name and status dot when space is too narrow.

### Fixed

- Post-request quota checks no longer delay replies; OpenCode 2 also receives reply headers immediately.

## [3.0.7] - 2026-10-18

### Fixed

- Requests now stop if Antigravity has not started answering within ten minutes across all retries, servers and account switches. Once an answer starts, the limit no longer applies.
- `max_rate_limit_wait_seconds` now limits total waiting while all accounts are rate-limited or below soft quota, rather than each wait. `0` still means no limit.
- Error messages now list at most 20 tool names and mask Google project IDs; full requests remain in debug logs only.
- Empty-vault messages now distinguish missing grants from grants that reach no sign-in, and show the commands to resolve either case when the vault supports this diagnosis.
- OpenCode 2 quota and route rows now fit narrow sidebars, using the same group names, reset times and reading ages as OpenCode 1.
- First-time account-store setup now makes fewer disk writes and leaves either no store or a complete store after interruption.
- Setup now fails immediately when `pi install` cannot start, and Pi keeps its login-file lock held during slow writes.

## [3.0.6] - 2026-10-17

### Added

- Added `setup` to detect installed OpenCode and Pi hosts, register the plugin and guide local sign-in or vault enrollment. Hosts must be stopped first; `setup --dry-run` previews changes.

### Changed

- OpenCode 2 local-pool users must sign in once through Google → Google (antigravity-auth pool, browser) after upgrading. Existing vault connections keep working; native Google and API-key connections now pass through untouched, including session titles.
- OpenCode 1 quota rows now fit narrow sidebars, show reset times with two units and reading age once per account, and mark windows that reset since the last check.
- Vault messages now use plainer wording and name the shared folder when a token cannot be saved.

### Fixed

- Escape or Ctrl-C at the vault setup question now cancels without changing files.
- OpenCode 2 now applies selected Gemini thinking variants, refuses retired models clearly, reports stalled or shutdown stream failures, and rejects pool requests with a custom Google `baseURL`.
- Custom Google addresses that merely contain Google's host name are no longer taken over.
- Stuck background vault quota checks no longer prevent later checks; failed or unsaved checks log why.
- CLI login now saves to an already initialized or migrated store. An occupied sign-in port fails immediately without a later timeout error, and vault enrollment works on Windows.

## [3.0.5] - 2026-10-16

### Removed

- Removed the Gemini CLI request path and its separate quota pool after Google stopped serving consumer accounts. Plugin requests use Antigravity only, without fallback between the pools.
- Removed the Gemini CLI routing switches and `cli_first`, `quota_fallback`, `quota_style_fallback` and `operator.routing` settings. Old settings are ignored without affecting other configuration or saved accounts.

### Changed

- The Routing menu now shows the account selection strategy and where to configure it, or identifies vault mode. Antigravity server fallback, account rotation and quota protections are unchanged.

### Fixed

- The sidebar writer now leaves newer-format state files untouched. Older plugin processes must be restarted to gain this protection.
- OpenCode 2 now applies selected Gemini thinking variants and no longer takes over requests made with a user's own Google API key or native login.

## [3.0.4] - 2026-10-14

### Added

- Added `google/antigravity-gemini-4-argon` for Google AI Ultra subscribers, with low, medium and high thinking levels, medium by default, and a separate per-model quota. It accepts 1,048,576 input and 65,536 output tokens, including images and video.
- Vault enrollment now explains approval and grant commands, empty approved vaults and pending requests in OpenCode and Pi.

### Changed

- Updated the client identity to Antigravity CLI 1.3.5. Argon uses its level-based thinking format without a token budget; only the low request format has been verified against the CLI.
- Updated common-auth to 0.15.0 and the vault client to Claustrum 0.9.0. Windows account, lock, port and enrollment files are now private to the user, and folders writable by other users are refused.

### Fixed

- Pi no longer offers to forget a pending vault enrollment, which discarded the approval request, or reports the same failure twice.

### Removed

- Removed withdrawn Gemini 3.1 Pro, 3.6 Flash and 3.7 Flash models. Saved requests fail clearly instead of being sent or silently switched; earlier conversations remain readable.

## [3.0.3] - 2026-10-13

### Fixed

- Tool schemas now pass through one shared conversion step for OpenCode, OpenCode 2 and Pi, preventing unsupported schema features from breaking every request.
- Boolean and numeric constants and enums now retain their real types, with allowed values described to the model. Exclusive bounds become inclusive integer bounds or descriptions.
- Unsupported schema keywords are converted or dropped, while combined object schemas keep every part's properties. Supported Gemini fields and Claude's stricter handling remain intact.

## [3.0.2] - 2026-10-13

### Added

- Vault quota now refreshes automatically on `background_quota_refresh_interval_minutes`, with only one OpenCode process polling and only when a reading is due.

### Changed

- Sidebar state format 2 adds known account emails, unrounded `remainingFraction` values and reading timestamps for external tools. The sidebar itself still uses ordinal account labels and never displays emails.

### Fixed

- Manual vault quota checks now update the sidebar immediately, and readings retain their real fetch time across OpenCode windows.
- Switching between local and vault mode now refreshes the menu's accounts and actions immediately.
- Main-entry type declarations now use resolvable `.js` import paths, matching the OpenCode 2 entry.

## [3.0.1] - 2026-10-12

### Added

- Added Claude Opus 5.5 and Sonnet 5.5 with low, medium and high adaptive effort, a 1,000,000-token context and a 128,000-token output limit.

### Changed

- Refreshed model metadata and client identity from Antigravity CLI 1.3.3, preserving server-offered Gemini 3.5 Flash and Gemini 3.1 Flash Image.
- Claude requests now use native adaptive-thinking fields and retain explicit output caps, including warmups. Medium and high effort wire behavior is not yet verified.

### Fixed

- Windows migration now opens regular files with write access for flushing, avoiding `EPERM` failures without changing POSIX behavior or ownership checks.
- Migration after a failed 3.0.0 attempt now starts afresh without adopting or modifying the abandoned backup. Stop every account-writing host first; already-active stores do not need migration again.

### Removed

- Retired Claude 4.6 routes now refuse locally instead of silently switching models. Use `google/antigravity-claude-opus-5-5` or `google/antigravity-claude-sonnet-5-5`.

## [3.0.0] - 2026-10-12

### Added

- One `@cortexkit/opencode-antigravity-auth` package now supports OpenCode 1.17.13 or later in 1.x and OpenCode 2.0.22 or later, with account, quota, routing and vault actions in `/antigravity`.
- Added approved Claustrum vault accounts for OpenCode and Pi under the same `google/` model names. Vault mode uses fresh vault credentials, leaves local accounts dormant and hides local account-writing actions; an empty or unavailable vault never falls back to local credentials.

### Changed

- Existing OpenCode account pools require offline migration to the new account store. Disable `auto_update` before upgrading, stop every OpenCode and Antigravity process and background timer, run `npx @cortexkit/opencode-antigravity-auth@3.0.0 migrate --offline`, then restart only after migration completes. Fresh installs do not need migration; never run old and new plugins against the same pool.
- Downgrading a migrated pool requires disconnecting the vault, stopping every host and timer, and running `npx @cortexkit/opencode-antigravity-auth@3.0.0 rollback --offline` before installing the older build. Rollback exports current credentials; do not restore an old account-file backup over them.
- Pi model selections move from `google-antigravity/...` to `google/...`, with `/login google` for local OAuth. Existing credentials are not moved automatically, and Pi-only users do not run the OpenCode migration. Vault disconnect restores the previous native Google login only while the native Google login file entry still belongs to that vault enrollment.
- Quota displays now consistently show percent left, reported windows, valid reset countdowns and the age of stale readings. Changing sources does not make old readings appear fresh.

### Fixed

- Reloading OpenCode 1 authentication preserves admitted response streams; final shutdown blocks new work and cancels outstanding I/O.
- Transport and streaming failures remain native host errors, with selected credentials masked in HTTP/SSE diagnostics, headers and cancellation failures. Successful model and tool content is unchanged.

## [2.3.0] - 2026-09-17

### Added

- Added the separately installable `@cortexkit/opencode-v2-antigravity-auth` adapter for OpenCode 2.x, backed by the shared account pool and Antigravity transport.

### Fixed

- Request cancellation now destroys in-flight direct and HTTPS-proxy connections immediately instead of leaving sockets alive until the transport timeout.
- Raw AGY connections that close before sending HTTP response headers now fail immediately instead of consuming the full 180-second header timeout for every endpoint and account fallback.

## [2.2.1] - 2026-09-04

### Fixed

- Terminal transport failures now propagate through OpenCode's native retry and error pipeline instead of appearing as successful assistant text.

## [2.2.0] - 2026-09-02

### Added

- Added Gemini 3.8 Flash with low, medium (default), and high thinking tiers using model routes and metadata captured from native AGY CLI 1.1.24.

### Changed

- Updated the Antigravity CLI wire identity and fixtures from 1.1.13 to 1.1.24.

## [2.1.0] - 2026-08-14

### Added

- Added Gemini 3.7 Flash with low, medium (default), and high thinking tiers, using the model routes and metadata captured from native AGY CLI 1.1.13.

### Changed

- Updated the Antigravity CLI wire identity and fixtures from 1.1.6 to 1.1.13.

## [2.0.0] - 2026-07-22

### Breaking

- The OpenCode package root now exports plugin factories only. Import
  `authorizeAntigravity` and `exchangeAntigravity` from
  `@cortexkit/antigravity-auth-core` instead.
- `@opencode-ai/plugin` peer dependency is now `^1.17.13` (was `^0.15.30`).
- New required peer dependencies: `@opentui/core`, `@opentui/keymap`,
  `@opentui/solid` at `^0.4.5`.

### Migration from 1.x

1. Update `@opencode-ai/plugin` to `>=1.17.13` in your host.
2. Install new peers: `bun add -d @opentui/core @opentui/keymap @opentui/solid`
   (each `^0.4.5`).
3. Replace root OAuth imports:
   - Before: `import { authorizeAntigravity } from '@cortexkit/opencode-antigravity-auth'`
   - After: `import { authorizeAntigravity } from '@cortexkit/antigravity-auth-core'`
4. No config file changes required; account storage format is unchanged.

### Changed

- Missing accounts return HTTP 401 `UNAUTHENTICATED` instead of HTTP 200
  synthetic assistant text.

## [1.6.0] - 2026-02-20

### Fixed

- **#397** - Gemini tool-call payload handling now enforces valid `thought_signature` behavior for `functionCall` parts, preventing `400 INVALID_ARGUMENT` in mixed and parallel call turns.

- **#454** - Request sanitization now removes empty/invalid `contents.parts` entries and invalid `systemInstruction.parts` before forwarding to Antigravity.

- **#444** - Response transform fallback now uses cloned responses and preserves recovery signaling, eliminating `Body already used` failures.

- **#368 (Tackled)** - Claude thinking/signature handling now replaces foreign signatures with sentinels and tightens thinking-order classification to reduce false-positive recovery triggers.

### Changed

- **Debug Sink Split** - `debug` now controls file logging only, while `debug_tui` independently controls TUI panel logging.

- **Header Normalization** - `x-goog-user-project` is now stripped across Antigravity and Gemini CLI request styles.

- **Claude Prompt Auto-Caching (Optional)** - Added `claude_prompt_auto_caching` to inject `cache_control: { type: "ephemeral" }` when Claude prompt caching is desired and unset.

### Documentation

- Updated README, architecture/config/troubleshooting docs, and generated schema docs to reflect new debug sink semantics and config keys.

## [1.5.2] - 2026-02-18

### Changed

- Added support for Sonnet 4.6 and removed old models support.

## [1.5.1] - 2026-02-11

### Changed

- **Header Identity Alignment** - `ideType` changed from `IDE_UNSPECIFIED` to `ANTIGRAVITY` and `platform` from `PLATFORM_UNSPECIFIED` to dynamic `WINDOWS`/`MACOS` (based on `process.platform`) across all header sources (`getAntigravityHeaders`, `oauth.ts`, `project.ts`). Now matches Antigravity Manager behavior

- **Gemini CLI `Client-Metadata` Header** - Gemini CLI requests now include `Client-Metadata` header, aligning with actual `gemini-cli` behavior. Previously only Antigravity-style requests sent this header

- **Gemini CLI User-Agent Format** - Updated from `GeminiCLI/{ver}/{model}` to `GeminiCLI/{ver}/{model} ({platform}; {arch})` to match real `gemini-cli` UA strings. Version pool updated from `1.2.0/1.1.0/1.0.0` to `0.28.0/0.27.4/0.27.3` to align with actual release numbers

- **Randomized Headers Model-Aware** - `getRandomizedHeaders()` now accepts an optional `model` parameter, embedding the actual model name in Gemini CLI User-Agent strings instead of a hardcoded default

- **Fingerprint Platform Alignment** - Antigravity-style `Client-Metadata` platform now consistently matches the randomized User-Agent platform, fixing a potential mismatch where headers could disagree on reported platform

### Removed

- **Linux Fingerprints** - Removed `linux/amd64` and `linux/arm64` from `ANTIGRAVITY_PLATFORMS` and fingerprint generation. Linux users now masquerade as macOS (Antigravity does not support Linux as a native platform)

- **`getAntigravityUserAgents()` Function** - Removed unused helper that had no callers in the codebase

- **`X-Opencode-Tools-Debug` Header** - Removed debug telemetry header from outgoing requests

## [1.5.0] - 2026-02-11

### Added

- **Account Verification Flow** - Auth login menu now supports `verify` and `verify-all` actions. When Antigravity returns a 403 with `validation_required`, the account is automatically disabled, marked with a verification URL, and cooled down. Users can verify accounts directly from the menu with a probe request to confirm resolution

- **Dynamic Antigravity Version** - Plugin version is now fetched at startup from the Antigravity updater API, with a changelog-scrape fallback and a hardcoded last-resort. Eliminates stale "version no longer supported" errors after Antigravity updates

- **Storage V4 Schema** - New storage version adds `verificationRequired`, `verificationRequiredAt`, `verificationRequiredReason`, `verificationUrl`, and `fingerprintHistory` fields per account. Full migration chain from v1/v2/v3 to v4

- **`saveAccountsReplace`** - New destructive-write storage function that replaces the entire accounts file without merging, preventing deleted accounts from being resurrected by concurrent reads

- **`setAccountEnabled` / Account Toggling** - New account management methods: `setAccountEnabled()`, `markAccountVerificationRequired()`, `clearAccountVerificationRequired()`, `removeAccountByIndex()`

- **Secure File Permissions** - Credential storage files are now created with mode `0600` (owner read/write only). Existing files with overly permissive modes are tightened on load

- **`opencode.jsonc` Support** - Configure models flow now detects and prefers existing `opencode.jsonc` files. JSONC parsing strips comments and trailing commas before JSON.parse

- **Header Contract Tests** - New `src/constants.test.ts` validates header shapes, randomization behavior, and optional header fields for both Antigravity and Gemini CLI styles

### Changed

- **Unified Gemini Routing** - Gemini quota fallback between Antigravity and Gemini CLI pools is now always enabled for Gemini models. The `quota_fallback` config flag is deprecated and ignored (backward-compatible, no breakage)

- **`cli_first` Honored in Routing** - `resolveHeaderRoutingDecision()` centralizes routing logic and properly respects `cli_first` for unsuffixed Gemini models

- **Fingerprint Headers Simplified** - `buildFingerprintHeaders()` now returns only `User-Agent`. Removed `X-Goog-QuotaUser`, `X-Client-Device-Id`, `X-Goog-Api-Client`, and `Client-Metadata` from outgoing content requests to align with Antigravity Manager behavior

- **Client Metadata Reduced** - Fingerprint client metadata trimmed to `ideType`, `platform`, `pluginType` only. Removed `osVersion`, `arch`, `sqmId`

- **Gemini CLI User-Agent Format** - Updated from `google-genai-sdk/...` to `GeminiCLI/...` format

- **Search Model** - Changed from `gemini-2.0-flash` to `gemini-2.5-flash` for improved search result quality

- **Deterministic Search Generation** - Search requests now use `temperature: 0` and `topP: 1` instead of thinking config

- **OAuth Headers Dynamic** - `oauth.ts` and `project.ts` now use `getAntigravityHeaders()` instead of static constants, removing stale `X-Goog-Api-Client` from token/project calls

### Fixed

- **#410**: Strip `x-goog-user-project` header for ALL header styles, not just Antigravity. This header caused 403 errors on Daily/Prod endpoints when the user's GCP project lacked Cloud Code API
- **#370 / #336**: Account deletion now persists correctly. Root cause: `saveAccounts()` merged deleted accounts back from disk. Fixed by introducing `saveAccountsReplace()` for destructive writes and syncing in-memory state immediately
- **#381**: Disabled accounts no longer selected via sticky index. `getCurrentAccountForFamily()` now skips disabled accounts and advances the active index
- **#384**: `google_search` tool no longer returns empty citations when using `gemini-3-flash`. Search model switched to `gemini-2.5-flash`
- **#377**: Configure models flow now respects existing `opencode.jsonc` files instead of creating duplicate `opencode.json`
- **Excessive Disk Writes** - Fixed project context auth updates causing 3000+ writes/sec during streaming. Changed from reference equality to value comparison on auth tokens and added throttled saves. Prevents SSD wear on macOS
- **Fingerprint Alignment** - Force-regenerated fingerprints to match current Antigravity Manager behavior, fixing `ideType` and stripping stale client metadata fields

### Removed

- **Extra Outgoing Headers** - `X-Goog-Api-Client`, `Client-Metadata`, `X-Goog-QuotaUser`, `X-Client-Device-Id` no longer sent on content requests
- **Fingerprint Metadata Fields** - `osVersion`, `arch`, `sqmId` removed from fingerprint client metadata
- **`updateFingerprintVersion` Helper** - Removed from accounts module (fingerprint version rewriting no longer needed)

### Documentation

- **AGENTS.md** expanded with detailed architecture, code style, and fingerprint system documentation
- **README.md**, **CONFIGURATION.md**, **MULTI-ACCOUNT.md** updated to reflect deprecated `quota_fallback` and automatic Gemini pool fallback behavior
- **`antigravity.schema.json`** marks `quota_fallback` as deprecated/ignored

## [1.4.5] - 2026-02-05

### Added

- **Configure Models Menu Action** - Auth login menu now includes a "Configure models" action that writes plugin model definitions directly into `opencode.json`, making setup easier for new users

- **`cli_first` Config Option** - New configuration option to route Gemini models to Gemini CLI quota first, useful for users who want to preserve Antigravity quota for Claude models

- **`toast_scope` Configuration** - Control toast visibility per session with `toast_scope: "root_only"` to suppress toasts in subagent sessions

- **Soft Quota Protection** - Skip accounts over 90% usage threshold to prevent Google penalties, with configurable `soft_quota_threshold_percent` and wait/retry behavior

- **Gemini CLI Quota Management** - Enhanced quota display with dual quota pool support (Antigravity + Gemini CLI)

- **`OPENCODE_CONFIG_DIR` Environment Variable** - Custom config location support for non-standard setups

- **`quota_refresh_interval_minutes`** - Background quota cache refresh (default 15 minutes)

- **`soft_quota_cache_ttl_minutes`** - Cache freshness control for soft quota checks

### Changed

- **Model Naming and Routing** - Documented antigravity-prefixed model names and automatic mapping to CLI preview names (e.g., `antigravity-gemini-3-flash` → `gemini-3-flash-preview`)

- **Antigravity-First Quota Strategy** - Exhausts Antigravity quota across ALL accounts before falling back to Gemini CLI quota (previously per-account)

- **Quota Routing Respects `cli_first`** - Fallback behavior updated to respect `cli_first` preference

- **Config Directory Resolution** - Now prioritizes `OPENCODE_CONFIG_DIR` environment variable

- **Enhanced Debug Logging** - Process ID included for better traceability across concurrent sessions

- **Improved Quota Group Resolution** - More consistent quota management with `resolveQuotaGroup` function

### Fixed

- **#337**: Skip disabled accounts in proactive token refresh
- **#233**: Skip sandbox endpoints for Gemini CLI models (fixes 404/403 cascade)
- **Windows Config Auto-Migration**: Automatically migrates config from `%APPDATA%\opencode\` to `~/.config/opencode/`
- **Root Session Detection**: Reset `isChildSession` flag correctly for root sessions
- **Stale Quota Cache**: Prevent spin loop on stale quota cache
- **Quota Group Default**: Fix quota group selection defaulting to `gemini-pro` when model is null

### Removed

- **Fingerprint Headers for Gemini CLI** - Removed fingerprint headers from Gemini CLI model requests to align with official behavior
- **`web_search` Configuration Leftovers** - Cleaned up remaining `web_search` config remnants from schema

### Documentation

- Updated README with model configuration options and simplified setup instructions
- Updated MODEL-VARIANTS.md with Antigravity model names and configuration guidance
- Updated CONFIGURATION.md to clarify `quota_fallback` behavior across accounts
- Updated MULTI-ACCOUNT.md with dual quota pool and fallback flow details

---

## [1.3.2] - 2026-01-27

### Added

- **Quota check and account management in auth login** - Added new `--quota` and `--manage` options to the `auth login` command for checking account quota status and managing accounts directly from the CLI ([#284](https://github.com/cortexkit/antigravity-auth/issues/284))

- **Request timing jitter** - Added configurable random delay to requests to reduce detection patterns and improve rate limit resilience. Requests now include small random timing variations

- **Header randomization for fingerprint diversity** - Headers are now randomized to create more diverse fingerprints, reducing the likelihood of requests being grouped and rate-limited together

- **Per-account fingerprint persistence** - Fingerprints are now persisted per-account in storage, allowing consistent identity across sessions and enabling fingerprint history tracking
  - Added fingerprint restore operations to AccountManager
  - Extended per-account fingerprint history for better tracking
  - Fingerprint now shown in debug output

- **Scheduling mode configuration** - Added new scheduling modes including `cache-first` mode that prioritizes accounts with cached tokens, reducing authentication overhead

- **Failure count TTL expiration** - Account failure counts now expire after a configurable time period, allowing accounts to naturally recover from temporary issues

- **Exponential backoff for 503/529 errors** - Implemented exponential backoff with jitter for capacity-related errors, matching behavior of Antigravity-Manager

### Changed

- **Increased MODEL_CAPACITY backoff to 45s with jitter** - Extended the base backoff time for model capacity errors from previous values to 45 seconds, with added jitter to prevent thundering herd issues

- **Regenerate fingerprint after capacity retry exhaustion** - When all capacity retries are exhausted, the fingerprint is now regenerated to potentially get assigned to a different backend partition

- **Enhanced duration parsing for Go format** - Improved parsing of duration strings to handle Go-style duration formats (e.g., `1h30m`) used in some API responses

### Fixed

- **Prevent toast spam for rate limit warnings** - Added 5-second debounce for rate limit warning toasts to prevent notification flooding when multiple requests hit rate limits simultaneously ([#286](https://github.com/cortexkit/antigravity-auth/issues/286))

- **`getEnabledAccounts` now treats undefined as enabled** - Fixed issue where accounts without an explicit `enabled` field were incorrectly filtered out. Accounts now default to enabled when the field is undefined

- **Show correct position in account toast for enabled accounts** - Fixed the account position indicator in toast notifications to only count enabled accounts, showing accurate position like "Account 2/5" instead of including disabled accounts

- **Filter disabled accounts in all selection methods** - Ensured disabled accounts are properly excluded from all account selection strategies (round-robin, least-used, random, etc.)

- **Robust handling for capacity/5xx errors** - Implemented comprehensive retry logic for model capacity and server errors, achieving parity with Antigravity-Manager's behavior
  - Reordered parsing logic to prioritize capacity checks
  - Fixed loop retry logic to prevent state pollution
  - Added capacity retry limit to prevent infinite loops ([#263](https://github.com/cortexkit/antigravity-auth/issues/263))

- **Fixed @opencode-ai/plugin dependency location** - Moved `@opencode-ai/plugin` from devDependencies to dependencies section, fixing runtime errors when the plugin was installed without dev dependencies

### Removed

- **Removed deprecated `web_search` configuration** - The deprecated `web_search.default_mode` and `web_search.grounding_threshold` configuration options have been fully removed. Use the `google_search` tool instead (introduced in 1.3.1)

## [1.3.1] - 2026-01-21

### Added

- **New `google_search` tool for web search** - Implements Google Search grounding as a callable tool that the model can invoke explicitly
  - Makes separate API calls with only `{ googleSearch: {} }` tool, avoiding Gemini API limitation where grounding tools cannot be combined with function declarations
  - Returns formatted markdown with search results, sources with URLs, and search queries used
  - Supports optional URL analysis via `urlContext` when URLs are provided
  - Configurable thinking mode (deep vs fast) for search operations
  - Uses `gemini-3-flash` model for fast, cost-effective search operations

### Changed

- Upgraded to Zod v4 and adjusted schema generation for compatibility
- **Deprecated `web_search` config** - The `web_search.default_mode` and `web_search.grounding_threshold` config options are now deprecated. Google Search is now implemented as a dedicated tool rather than automatic grounding injection

### Fixed

- **`keep_thinking=true` now works without debug mode** - Fixed Claude multi-turn conversations failing with "Failed to process error response" when `keep_thinking=true` after tool calls, unless debug mode was enabled
  - Root cause: `filterContentArray` trusted any signature >= 50 chars for last assistant messages, but Claude returns its own signatures that Antigravity doesn't recognize
  - Fix: Now verifies signatures against our cache via `isOurCachedSignature()` before passing through. Foreign/missing signatures get replaced with `SKIP_THOUGHT_SIGNATURE` sentinel
  - Why debug worked: Debug mode injects synthetic thinking with no signature, triggering sentinel injection correctly

- **Fixed tool calls failing for tools with no parameters** - Tools like `hive_plan_read`, `hive_status`, and `hive_feature_list` that have no required parameters would fail with Zod validation error `state.input: expected record, received undefined`
  - Root cause: When Claude calls a tool with no parameters, it returns `functionCall` without an `args` field. The response transformation only processed parts where `functionCall.args` was defined, leaving `args` as `undefined`
  - Fix: Changed condition to handle all `functionCall` parts, defaulting `args` to `{}` when missing, ensuring opencode's `state.input` always receives a valid record

- **Auth headers aligned with official Gemini CLI** - Updated authentication headers to match the official Antigravity/Gemini CLI behavior, reducing "account ineligible" errors and potential bans ([#178](https://github.com/cortexkit/antigravity-auth/issues/178))
  - `GEMINI_CLI_HEADERS["User-Agent"]`: `9.15.1` → `10.3.0`
  - `GEMINI_CLI_HEADERS["X-Goog-Api-Client"]`: `gl-node/22.17.0` → `gl-node/22.18.0`
  - `ANTIGRAVITY_HEADERS["User-Agent"]`: Updated to full Chrome/Electron user agent string
  - Token exchange now includes `Accept`, `Accept-Encoding`, `User-Agent`, `X-Goog-Api-Client` headers
  - Userinfo fetch now includes `User-Agent`, `X-Goog-Api-Client` headers
  - `fetchProjectID` now uses centralized constants instead of hardcoded strings

- **`quiet_mode` now properly suppresses all toast notifications** - Fixed `quiet_mode: true` in `antigravity.json` not suppressing "Status dialog dismissed" and other toast notifications ([#207](https://github.com/cortexkit/antigravity-auth/issues/207))
  - Root cause: The `showToast` helper function didn't check `quietMode`, and only some call sites had manual `!quietMode &&` guards
  - Fix: Moved `quietMode` check inside `showToast` helper so all toasts are automatically suppressed when `quiet_mode: true`

### Removed

- **Removed automatic `googleSearch` injection** - Previously attempted to inject `{ googleSearch: {} }` into all Gemini requests, which never worked due to API limitations. Now uses the explicit tool approach instead

## [1.3.0] - Previous Release

See [releases](https://github.com/cortexkit/antigravity-auth/releases) for previous versions.
