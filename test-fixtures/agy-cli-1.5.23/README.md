# agy CLI 1.5.23 identity projection

These seven generation requests were captured through a local proxy with the
unmodified agy CLI. The projection omits text, credentials, actual IDs,
and prompt-dependent data. The capture's label and session tokens are useful
only for comparing equality within a run. `session_id_matches` records the
relationships verified before redaction, not a hash of the redacted IDs.
The continued-turn capture (`r2-106` in `identity-projection.json`) places the
optional `last_execution_id` between `cascade_id` and `last_step_index`.

The CLI sent 15 declarations in one tool entry and one system text part in
every capture. The plugin keeps the host's tool inventory, its extra Claude
system parts and uppercase schema types. Capture `127` alone used numeric
schema types; its numeric **thinking level** of `100` does match the plugin.
