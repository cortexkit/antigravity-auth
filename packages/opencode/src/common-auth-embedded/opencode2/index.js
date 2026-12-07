export { OpenCode2AuthError } from './errors.js';
export { ATTEMPT_HEADER, applyHeaderEdits, DEFAULT_MAX_RECORDS, formatLocalRateLimitMessage, installOpenCode2Auth, MAX_RETRY_HOLD_MS, MAX_TERMINAL_HOLD_MS, } from './install.js';
export { isPlaceholderCredential, PLACEHOLDER_LIFETIME_MS, PLACEHOLDER_METADATA_KEY, PLACEHOLDER_PREFIX, placeholderCredential, placeholderSecret, registerOpenCode2AuthMethods, VAULT_ACTIVATION_INSTRUCTIONS, } from './integration.js';
export { watchServerSentEvents } from './sse.js';
export { LOCAL_RATE_LIMIT_MESSAGE } from './types.js';
