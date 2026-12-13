# Changelog

## Unreleased

- When Google suspends Antigravity access for a vault account, the plugin now marks that login as suspended in the CortexKit vault, so the vault shows it and every runner skips it until the suspension is lifted.
- When run under CortexKit, which sets `CORTEXKIT_MODEL_FACTS`, the plugin takes model names, context and output limits and effort levels from the CortexKit Model Catalog for the models it serves, on OpenCode 2 and Pi. Without it, nothing changes.

## [3.2.16] - 2026-12-13

- When Google suspends Antigravity access for the account Pi is using, Pi shows the suspension message and stops sending model requests on that account while it remains selected.

## [3.2.15] - 2026-12-12

- Gemini 4 Neon, Hydrogen and Carbon now declare a 65,536-token output limit, the most Google returns, instead of 262,144. Hosts and tools that keep room in the context window for the declared output no longer set aside 262,144 tokens of a Neon chat. Requests without an explicit output cap still ask Google for 262,144 tokens, as Google's Antigravity CLI does.

## [3.2.14] - 2026-12-07

- When a Gemini model ends a step with thinking only and no answer or tool call, the plugin sends that request once more with a short instruction to answer, instead of ending the session with 'Antigravity finished without any reply text'. If the second attempt also ends empty, the error is reported as before (#132).
- Updated the shared library to common-auth 0.66.0. Nothing changes for users.

## [3.2.13] - 2026-12-05

- Under Thalamus, Pi requests honour the run's output cap from routing, using the lesser of it and Pi's own limit.
- Updated the shared library to common-auth 0.64.0. Nothing changes for users: its new account-matching option is not used.

## [3.2.12] - 2026-12-04

- Claude requests that declare tools no longer carry the plugin's extra Claude instructions (the tool-usage block, the interleaved-thinking hint and the `STRICT PARAMETERS` note in tool descriptions), and the `claude_tool_hardening` setting is retired. Since about 1 December, Google refuses Claude tool requests that carry them (#130). OpenCode's default agent text can still be refused; that is a known issue.

## [3.2.11] - 2026-12-04

- Gemini models no longer refuse every request when a tool's schema writes a list where one schema belongs, such as a draft-07 tuple `items` list. The list becomes one schema: its only element, or a union of its elements (#128).

## [3.2.10] - 2026-12-03

- Requests now match the current Antigravity CLI, agy 1.5.23 (#127): its user agent, a single tool list, a system instruction role, the new trajectory label, and a session id per conversation. Each existing conversation rebuilds Google's prompt cache once after the update.
- Pi 1.7 and later no longer resend a request after Antigravity finishes without any reply text; the plugin's own single retry is unchanged.
- Updated the shared library to common-auth 0.63.2 and the vault clients to claustrum-client 0.24.0 and subc-client 0.28.0. A vault account entry the client can't read no longer removes that account or the sign-in token the plugin last received for it from the vault: the account pauses, and resumes as soon as the vault lists it normally again.

## [3.2.9] - 2026-12-02

- The README now states plainly that Google's Antigravity terms, changed on 1 December 2026, forbid how this plugin works, and names the route Google permits instead.
- Updated the shared library to common-auth 0.63.0. During a vault outage, a late token rejection or a late vault read no longer drops a newer kept sign-in, and an old outage attempt no longer blocks the next one.

## [3.2.8] - 2026-12-01

- Google removed Gemini 3.8 Flash, Gemini 4 Argon, and GPT-OSS 120B. The plugin now refuses requests for these models before sending them and suggests Gemini 4 Neon instead.
- The shared chat-title fallback now uses Gemini 4 Neon Low.
- Updated the shared library to common-auth 0.61.1. During a vault outage, one waiting request tries the vault and the others refuse at once instead of all waiting.

## [3.2.6] - 2026-11-30

- Gemini 4 Neon now has a 512K context window, as on Google's model page. Its default thinking level stays High, as in the Antigravity app (issue #123, thanks @iceteaSA).
- Updated the shared library to common-auth 0.60.5. Nothing changes for Pi users.

## [3.2.5] - 2026-11-29

- Updated the shared library to common-auth 0.60.3. Nothing changes for Pi users.

## [3.2.4] - 2026-11-28

- Google's CONTINUATION finish now ends a reply like the output limit, as it did before 3.2.0, instead of as an error.
- Streamed replies show their last text without waiting for usage totals, surface Google error events, and report stalls after text as incomplete (issue #98, thanks @iceteaSA).
- If an automatic resend hits a rate limit, the error asks you to slow down; cancelling the reply also cancels the resend (issue #99, thanks @iceteaSA).
- Cancelling one request no longer interrupts another request that's looking up the same Google project (issue #101, thanks @iceteaSA).
- Account routing now receives Google's rate-limit information after a streamed reply (issue #109, thanks @iceteaSA).

## [3.2.3] - 2026-11-27

- No changes for Pi. This version keeps the Pi package in step with the OpenCode package.

## [3.2.2] - 2026-11-26

- Claude now receives text and attachments sent alongside tool results instead of silently losing them ([issue #88](https://github.com/cortexkit/antigravity-auth/issues/88), thanks @iceteaSA).

## [3.2.1] - 2026-11-24

- Updated the shared library to common-auth 0.59.0. Nothing changes for Pi users.

## [3.2.0] - 2026-11-24

### Added

- Pi reads supported request settings from the user `antigravity-auth.jsonc` file. For example, `keep_thinking` can preserve Claude's thinking across turns; OpenCode's account rotation and quota controls do not apply.
- The thinking picker offers XHigh for Gemini 4 Neon and Hydrogen and no adjustable levels for fixed-tier GPT-OSS.

### Fixed

- Pasted Google sign-in links must match the sign-in you started. Pasting just the authorization code still works.
- When Gemini ends a response with a malformed tool call before any reply text, the request is sent once more instead of failing (#79).
- Tool arguments and results with an object named `thinking` are sent intact (#81).
- User and assistant messages that start with thinking or debug marker text are no longer replaced by a period (#82).
- Pi uses the same Antigravity request engine as OpenCode, including endpoint fallback, bounded retries, tool history and thinking replay. It still uses only one account and leaves the native Google login in place when reauthorization is needed.
- An unrecognized Google stop reason is shown as `unknown`. Refusals no longer expose raw Google diagnostics or cause Pi to resend the request.
- A local login or token refresh in progress stops without replacing the login if the credential source changes.
- Removed every Antigravity image-generation model; Pi never offered image output, and attaching images to a prompt still works.
- Pi now honors `failure_ttl_seconds` for how long it remembers a failed request before trying the account again.
- Refusals now name their cause with fixed text, such as Google suspending Antigravity access for the account or asking you to slow down, and never cause Pi to resend.

## Earlier releases

These changes shipped in 3.1.13 and earlier.

- In vault mode, Pi applies the per-account model lists in `antigravity-auth.jsonc` (#67): a model the vault account's list leaves out is refused before anything is sent, and `/antigravity` → Accounts shows and sets each vault account's list. Pi's own login serves every model.
- Responses that Google stops for safety or another refusal now show an error instead of appearing to complete successfully.
- Pi can resume Antigravity conversations that end with an assistant reply, while normal Gemini tool continuations stay unchanged.
- A model response that stalls, is aborted, is cancelled or is cut off before its end now fails with an error and closes its connection, instead of hanging or being passed on as a complete answer.
- While Pi uses the vault, it no longer keeps a copy of its own Google login, and any old saved copy is deleted. Leaving vault mode removes the vault marker and asks you to sign in again with `/login google`.
- Remove only the codemode clause from Pi's stock docs bullet in outgoing system prompts to avoid Antigravity's false quota refusal, preserving its other documentation pointers.
- Rewrite Pi and Pi-Bolt's stock system-prompt opener to the shorter coding-assistant identity accepted by Antigravity ([#76](https://github.com/cortexkit/antigravity-auth/issues/76)).

- Neutralise OpenCode and Pi harness self-identification only in outgoing system instructions so Google does not mistake the host's prompt for a quota failure. Unconfirmed request limits end with a clear error instead of encouraging host retries; OpenCode caps its own retries at two with a short model-specific cooldown.

- On Pi 0.86 and newer, requests now include the system prompt and tool declarations again. Pi now delivers them as system messages in the conversation, and the extension replays them with pi-ai's own helpers, including later prompt additions, section updates, and tool additions or removals. Older Pi versions keep working unchanged.
- Conversations without a Pi session ID no longer share Antigravity request metadata on Pi 0.86 and newer.
