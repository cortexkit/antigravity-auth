import { afterEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { getEventListeners } from 'node:events'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import * as net from 'node:net'
import { join } from 'node:path'
import * as tls from 'node:tls'
import {
  ANTIGRAVITY_ENDPOINT_FALLBACKS,
  AccountManager as CoreAccountManager,
  createQuotaManager,
  type EnrollmentAuthority,
  fetchWithAgyCliTransport,
  getAgyNativeModel,
  isRetiredAgyModel,
  type ManagedAccount,
  type OAuthAuthDetails,
  PRE_RESPONSE_DEADLINE_MS,
  PRE_RESPONSE_TIMEOUT_MESSAGE,
  PreResponseTimeoutError,
  preResponseTimeoutResponse,
  SKIP_THOUGHT_SIGNATURE,
  TokenBucketTracker,
  UNCONFIRMED_RATE_LIMIT_MESSAGE,
  VAULT_ACCOUNT_REMEDY,
  type VaultConditionInput,
  type VaultConditionOutcome,
} from '@cortexkit/antigravity-auth-core'
import {
  createRequestWireLocation,
  EngineRefusalError,
  type LocalRequestCredentials,
  prepareAgyWireRequest,
  publishResponse,
  type RequestSendAdmission,
  type RequestWire,
  retiredModelResponse,
  routeTitleModel,
  StaleLocalGrantError,
  TITLE_FALLBACK_MODEL,
} from '@cortexkit/antigravity-auth-core/engine'
import { ClaustrumCredentialError } from '@cortexkit/claustrum-client'
import { runCommandBytes } from '../../../../../test/support/run-command.ts'
import { vaultWaitClock } from '../../../../../test/support/vault-wait-clock.test.ts'
import capture from '../../../../../test-fixtures/agy-cli-1.5.23/identity-projection.json'
import realHarnessPrompts from '../../../../../test-fixtures/harness-identities.json'
import * as retryState from '../../../../core/dist/engine/fetch/retry-state.js'
import { outageVault } from '../../../../core/src/__fixtures__/vault-outage.ts'
import { openCode1WouldRetry } from '../../../../e2e-tests/src/host-parity/engine/vendor/opencode1-retry.ts'
import { isRetryableAssistantError as pi152WouldRetry } from '../../../../e2e-tests/src/host-parity/engine/vendor/pi-1.5.2-retry.ts'
import { isRetryableAssistantError as pi160WouldRetry } from '../../../../e2e-tests/src/host-parity/engine/vendor/pi-1.6.0-retry.ts'
import { ClaustrumUnreachableError } from '../../common-auth-embedded/claustrum/availability.js'
import {
  createGaRawSender,
  GA_RAW_IDLE_TIMEOUT_MS,
  startGaLoopbackBridge,
} from '../../ga/server/index'
import { expectNoOpenCodeRetryHints } from '../__fixtures__/opencode-retry-hints.test'
import { createAuthLoader } from '../auth-loader'
import { DEFAULT_CONFIG } from '../config'
import { createLocationConfig } from '../config/loader'
import { createLocationDebug } from '../debug'
import { createFetchInterceptor } from '../fetch-interceptor'
import { createGaJobExecutor } from '../ga-location-services'
import { createPluginLifecycle } from '../lifecycle'
import { createLocationLogger } from '../logger'
import { createLocationProactiveRefreshQueue } from '../refresh-queue'
import {
  createRequestWire,
  getLastCacheStats,
  prepareAntigravityRequest,
} from '../request'
import { createNativeGoogleErrorResponse } from '../request-helper-effects'
import { AgySessionRegistry } from '../session-context'
import { createSignatureStore } from '../stores/signature-store'
import type { GetAuth } from '../types'
import { openCodeEmptyVaultRosterRefusal } from '../vault-custody'
import { openCodeRouting } from './engine-routing'
import { createRequestExecutor } from './request-executor'
import {
  CHAT_INIT,
  CLAUDE_URL,
  disposePools,
  FIXED_NOW,
  type Harness,
  harness,
  makePool,
  managers,
  memoryStore,
  modelUrl,
  NON_STREAM_URL,
  okJson,
  placementHarness,
  QUOTA_ERROR_INFO,
  quotaReading,
  quotaRefusal,
  routedTime,
  routingAdmission,
  routingSession,
  STREAM_URL,
  storedAccounts,
  type TransportCall,
  testRoot,
  vaultDeps,
  WIRE,
  wireBearers,
} from './request-services-harness.test'
import { createVaultAccountPool } from './vault-request-credentials.ts'

async function expectFixedRefusal(
  response: Response,
  code: number,
  status: string,
  message: string,
) {
  expect(response.status).toBe(code)
  const text = await response.text()
  expect(JSON.parse(text)).toEqual({ error: { code, status, message } })
  return text
}

function expectUpstreamHttpRefusal(response: Response) {
  return expectFixedRefusal(
    response,
    400,
    'INVALID_ARGUMENT',
    'Google refused the Antigravity request. Check the plugin log for details.',
  )
}

function expectReauthorizationRefusal(response: Response) {
  return expectFixedRefusal(
    response,
    401,
    'UNAUTHENTICATED',
    'Antigravity did not authorize the account. Reauthorize Antigravity before sending another request.',
  )
}

function expectSuspensionRefusal(response: Response) {
  expect(response.headers.get('retry-after')).toBeNull()
  return expectFixedRefusal(
    response,
    412,
    'FAILED_PRECONDITION',
    'Google has suspended Antigravity access for this account. See the antigravity-auth README for details.',
  )
}

function suspension403() {
  return Response.json(
    {
      error: {
        code: 403,
        status: 'PERMISSION_DENIED',
        // The structured reason must win over the verification hint in the prose.
        message:
          'Account suspended; account verification will not restore access',
        details: [
          {
            '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
            reason: 'TOS_VIOLATION',
            metadata: { validation_url: 'https://accounts.google.com/verify' },
          },
        ],
      },
    },
    { status: 403 },
  )
}

function expectTransportRefusal(response: Response) {
  return expectFixedRefusal(
    response,
    412,
    'FAILED_PRECONDITION',
    'Antigravity could not communicate with Google. Check the plugin log for details.',
  )
}

function expectVaultUnreachableRefusal(response: Response) {
  return expectFixedRefusal(
    response,
    412,
    'FAILED_PRECONDITION',
    'The Claustrum vault could not be reached. No request was sent.',
  )
}

const EMBEDDED_REFUSAL_TEXT = 'Antigravity returned an embedded error.'
const INCOMPLETE_REFUSAL_TEXT = 'Antigravity returned an incomplete response.'

async function expectStaleGrantRefusal(response: Response) {
  expect(response.status).toBe(412)
  expect(response.headers.get('retry-after')).toBeNull()
  const text = await response.text()
  const message =
    'Antigravity account pool has no account available within the configured wait limit. Add accounts with `opencode auth login` or wait for quota reset.'
  expect(JSON.parse(text)).toEqual({
    error: { code: 412, status: 'FAILED_PRECONDITION', message },
  })
  expect(
    openCode1WouldRetry({
      message,
      api: { status: response.status, isRetryable: false, responseBody: text },
    }),
  ).toBe(false)
  expect(openCode1WouldRetry({ message })).toBe(false)
  const pi = { stopReason: 'error', errorMessage: message }
  expect(pi152WouldRetry(pi)).toBe(false)
  expect(pi160WouldRetry(pi)).toBe(false)
}

// =============================================================================
// Wire envelope parity
//
// The seven moved OpenCode 2 envelope cases, plus a foreign-call control,
// run through `prepareAgyWireRequest`, the single preparation entry point the
// shared engine uses for every send. The native CLI wire (agy 1.1.6, as the
// Pi adapter's MITM-verified conversion sends it) puts a response to a
// same-target signed call in a model turn and writes only `thoughtSignature`.
// =============================================================================

interface WireEnvelope {
  request: {
    contents?: Array<{ role?: string; parts?: Array<Record<string, unknown>> }>
    generationConfig?: {
      thinkingConfig?: unknown
      maxOutputTokens?: number
      [key: string]: unknown
    }
    toolConfig?: { functionCallingConfig?: { mode?: string } }
    tools?: unknown
    providerOptions?: unknown
  }
}

function prepareEnvelope(
  model: string,
  payload: Record<string, unknown>,
  sessionId = 'session',
): WireEnvelope {
  const sessions = new AgySessionRegistry()
  const scope = sessions.beginRequest({ sessionId, parentSessionId: null })
  const prepared = prepareAgyWireRequest(WIRE, {
    input: modelUrl(model),
    init: {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    },
    accessToken: 'access-token',
    projectId: 'request-test-project',
    endpoint: ANTIGRAVITY_ENDPOINT_FALLBACKS[0],

    options: {
      agySession: scope.session,
      agyRequestTimestamp: scope.timestamp,
    },
  })
  return JSON.parse(String(prepared.init.body)) as WireEnvelope
}

describe('prepareAgyWireRequest envelope parity', () => {
  it('appends a real user turn when the host payload ends with a model turn', () => {
    const envelope = prepareEnvelope('gemini-3.7-flash-medium', {
      contents: [
        { role: 'user', parts: [{ text: 'Start' }] },
        { role: 'model', parts: [{ text: 'Previous answer' }] },
      ],
    })

    expect(envelope.request.contents?.at(-1)).toEqual({
      role: 'user',
      parts: [{ text: '[Continue]' }],
    })
  })

  it('applies the shared Claude thinking and schema transform', () => {
    // agy 1.5.8 omits toolConfig for Claude as well as Gemini.
    const envelope = prepareEnvelope('claude-sonnet-4-6-thinking', {
      contents: [
        {
          role: 'model',
          parts: [
            {
              text: 'foreign thought',
              thought: true,
              thoughtSignature: 'gemini-signature',
            },
          ],
        },
        { role: 'user', parts: [{ text: 'continue' }] },
      ],
      tools: [
        {
          functionDeclarations: [
            {
              name: 'read_file',
              parameters: {
                type: 'object',
                properties: { path: { type: 'string' } },
              },
            },
          ],
        },
      ],
    })

    const generationConfig = envelope.request.generationConfig
    expect(generationConfig?.thinkingConfig).toEqual({
      includeThoughts: true,
      thinkingBudget: 1024,
    })
    expect(generationConfig?.maxOutputTokens).toBe(64_000)
    expect(
      envelope.request.contents?.[0]?.parts?.[0]?.thoughtSignature,
    ).toBeUndefined()
    expect(envelope.request).not.toHaveProperty('toolConfig')
  })

  it('normalizes replay signatures across parallel function calls', () => {
    const validSignature = 's'.repeat(64)
    const envelope = prepareEnvelope('gemini-3.8-flash-medium', {
      contents: [
        {
          role: 'model',
          parts: [
            {
              functionCall: { name: 'first', args: {} },
              thoughtSignature: validSignature,
            },
            {
              functionCall: { name: 'second', args: {} },
              thoughtSignature: 'other'.repeat(20),
            },
          ],
        },
      ],
    })

    expect(envelope.request.contents?.[0]?.parts).toEqual([
      {
        functionCall: { name: 'first', args: {} },
        thoughtSignature: validSignature,
      },
      { functionCall: { name: 'second', args: {} } },
    ])
  })

  it('omits function-call signatures on Claude replay', () => {
    // agy 1.5.8 Claude calls carry neither replay signatures nor the Gemini sentinel.
    const envelope = prepareEnvelope('claude-sonnet-4-6-thinking', {
      contents: [
        {
          role: 'model',
          parts: [
            {
              functionCall: { name: 'read_file', args: { path: 'a.ts' } },
              thoughtSignature: 'c'.repeat(64),
            },
          ],
        },
        { role: 'user', parts: [{ text: 'continue' }] },
      ],
    })

    expect(envelope.request.contents?.[0]?.parts?.[0]).not.toHaveProperty(
      'thoughtSignature',
    )
  })

  it('uses the native model role for same-target function responses', () => {
    // agy 1.5.8 ends this continuation with the function response itself.
    const envelope = prepareEnvelope('gemini-3.8-flash-medium', {
      contents: [
        { role: 'user', parts: [{ text: 'Read the file' }] },
        {
          role: 'model',
          parts: [
            {
              functionCall: { name: 'read', args: { path: 'README.md' } },
              thoughtSignature: 's'.repeat(64),
            },
          ],
        },
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'read',
                response: { output: 'contents' },
              },
            },
          ],
        },
      ],
    })

    expect(envelope.request.contents).toHaveLength(3)
    expect(envelope.request.contents?.at(-1)?.role).toBe('model')
    expect(envelope.request.contents?.at(-1)?.parts?.[0]).toHaveProperty(
      'functionResponse',
    )
  })

  it('keeps responses to an unsigned (foreign) call in a user turn', () => {
    const envelope = prepareEnvelope('gemini-3.8-flash-medium', {
      contents: [
        { role: 'user', parts: [{ text: 'Read the file' }] },
        {
          role: 'model',
          parts: [{ functionCall: { name: 'read', args: { path: 'a.ts' } } }],
        },
        {
          role: 'user',
          parts: [
            { functionResponse: { name: 'read', response: { output: 'x' } } },
          ],
        },
      ],
    })

    expect(
      envelope.request.contents?.at(-2)?.parts?.[0]?.thoughtSignature,
    ).toBe(SKIP_THOUGHT_SIGNATURE)
    expect(envelope.request.contents?.at(-1)?.role).toBe('user')
    expect(envelope.request.contents?.at(-1)?.parts?.[0]).toHaveProperty(
      'functionResponse',
    )
  })

  it('omits toolConfig on tool requests and removes host provider options', () => {
    // Host tool configuration is absent from the agy 1.5.8 identity.
    const envelope = prepareEnvelope('gemini-3.7-flash-medium', {
      contents: [{ role: 'user', parts: [{ text: 'Use a tool' }] }],
      providerOptions: { google: { opaque: true } },
      tools: [
        {
          functionDeclarations: [
            {
              name: 'lookup',
              parameters: {
                type: 'object',
                properties: { query: { type: 'string' } },
              },
            },
          ],
        },
      ],
    })

    expect(envelope.request.providerOptions).toBeUndefined()
    expect(envelope.request).not.toHaveProperty('toolConfig')
  })
})

describe('prepareAgyWireRequest against the frozen agy CLI 1.5.23 capture', () => {
  it('emits the captured envelope and request field order', () => {
    const sessions = new AgySessionRegistry()
    const scope = sessions.beginRequest({
      sessionId: 'fixture',
      parentSessionId: null,
    })
    const prepared = prepareAgyWireRequest(WIRE, {
      input: modelUrl('gemini-3.7-flash-medium'),
      init: {
        method: 'POST',
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: 'system' }] },
          contents: [{ role: 'user', parts: [{ text: 'Use a tool' }] }],
          tools: [
            {
              functionDeclarations: [
                {
                  name: 'lookup',
                  parameters: {
                    type: 'object',
                    properties: { q: { type: 'string' } },
                  },
                },
              ],
            },
          ],
        }),
      },
      accessToken: 'token',
      projectId: 'project',
      endpoint: ANTIGRAVITY_ENDPOINT_FALLBACKS[0],

      options: {
        agySession: scope.session,
        agyRequestTimestamp: scope.timestamp,
      },
    })
    const envelope = JSON.parse(String(prepared.init.body)) as {
      request: Record<string, unknown>
    }

    expect(Object.keys(envelope)).toEqual(capture.envelope_keys)
    expect(Object.keys(envelope.request)).toEqual(capture.request_keys)
  })
})

// =============================================================================
// Engine bound to explicit location collaborators
//
// These tests build the executor the way a non-OpenCode-1 location does: a
// core account manager on an in-memory store, its own debug/dump/logger,
// its own health and token trackers, injected credentials, and no host
// toast or sidebar callback. Expected values are the OpenCode 1 retry
// contract (endpoint order, capacity retry, refresh cooldown, invalid_grant
// removal, original error identity, last upstream response), not values read
// back from the engine.
// =============================================================================

afterEach(disposePools)

it('non-retryable plugin refusals avoid every OpenCode retry hint in messages and JSON bodies', async () => {
  expectNoOpenCodeRetryHints(UNCONFIRMED_RATE_LIMIT_MESSAGE)
  expectNoOpenCodeRetryHints(VAULT_ACCOUNT_REMEDY)
  expectNoOpenCodeRetryHints(new PreResponseTimeoutError().message)
  for (const cause of ['no-grant', 'grant-reaches-nothing'] as const) {
    expectNoOpenCodeRetryHints(openCodeEmptyVaultRosterRefusal(cause)!)
  }
  const responses = [
    preResponseTimeoutResponse(),
    retiredModelResponse(modelUrl('gemini-3.1-pro-high'))!,
    createNativeGoogleErrorResponse({
      status: 401,
      reason: 'missing_access_token',
    }),
    createNativeGoogleErrorResponse({
      status: 412,
      reason: 'model_unavailable',
    }),
    createNativeGoogleErrorResponse({
      status: 412,
      reason: 'model_unavailable',
      setting: 'account_models',
    }),
    createNativeGoogleErrorResponse({ status: 412, reason: 'routing_refused' }),
    createNativeGoogleErrorResponse({
      status: 412,
      reason: 'routing_refused',
      retryAfterSeconds: 503n,
    }),
  ]
  for (const reason of [
    'operator_policy',
    'soft_quota',
    'pool_unavailable',
  ] as const) {
    // Exercise both useful reset guidance and durations whose digits must stay
    // in Retry-After only, never in text the host scans for status codes.
    for (const resetAfterMs of [
      undefined,
      0,
      5_700_000,
      500 * 3_600_000,
      429_000,
    ]) {
      responses.push(
        createNativeGoogleErrorResponse({ status: 412, reason, resetAfterMs }),
      )
    }
  }
  const empty = harness({ pool: makePool(0) })
  const invalidVariant = harness()
  const unconfirmed = harness({
    respond: async () =>
      new Response('{"error":{"message":"Refused"}}', { status: 429 }),
  })
  const executors = [
    createRequestExecutor(empty.deps),
    createRequestExecutor(invalidVariant.deps),
    createRequestExecutor({
      ...unconfirmed.deps,
      wire: {
        ...WIRE,
        prepare: (...args) => {
          const prepared = WIRE.prepare(...args)
          const body = JSON.parse(String(prepared.init.body))
          // Bypass the wire rewrite to exercise the request executor's immediate
          // refusal of Pi harness self-identification.
          body.request.systemInstruction = {
            parts: [{ text: 'running inside pi' }],
          }
          return {
            ...prepared,
            init: { ...prepared.init, body: JSON.stringify(body) },
          }
        },
      },
    }),
  ]
  try {
    responses.push(await executors[0]!.execute(NON_STREAM_URL, CHAT_INIT()))
    responses.push(
      await executors[1]!.execute(NON_STREAM_URL, CHAT_INIT(), {
        variant: 'not-offered',
      }),
    )
    responses.push(await executors[2]!.execute(NON_STREAM_URL, CHAT_INIT()))
    for (const response of responses) {
      expect(response.ok).toBe(false)
      const text = await response.text()
      const { error } = JSON.parse(text)
      expectNoOpenCodeRetryHints(error.message)
      expectNoOpenCodeRetryHints(text)
    }
    expect(empty.calls).toHaveLength(0)
    expect(invalidVariant.calls).toHaveLength(0)
  } finally {
    await Promise.all(executors.map((executor) => executor.dispose()))
  }
})

it('terminal thinking recovery excludes upstream retry hints from its failure body', async () => {
  const originalError = { error: { message: 'Please try again later' } }
  const h = harness({
    respond: async () => {
      throw Object.assign(new Error('THINKING_RECOVERY_NEEDED'), {
        originalError,
      })
    },
  })
  const executor = createRequestExecutor(h.deps)
  try {
    const response = await executor.execute(CLAUDE_URL, CHAT_INIT())
    expect(response.status).toBe(400)
    expect(h.calls).toHaveLength(2)
    const text = await response.text()
    expectNoOpenCodeRetryHints(text)
    expect(JSON.parse(text)).toEqual({
      error: {
        code: 400,
        status: 'INVALID_ARGUMENT',
        message:
          "Antigravity could not repair the conversation's thinking blocks. Start a new session.",
      },
    })
  } finally {
    await executor.dispose()
  }
})

describe('harness rewrite and unconfirmed refusals', () => {
  const phrase =
    'You are a coding assistant running inside pi, a coding agent harness.'
  const init = (): RequestInit => ({
    ...CHAT_INIT(),
    body: JSON.stringify({
      systemInstruction: {
        parts: [{ text: phrase, cache_control: { type: 'ephemeral' } }],
      },
      contents: [
        { role: 'user', parts: [{ text: phrase }] },
        { role: 'model', parts: [{ text: phrase }] },
        {
          role: 'user',
          parts: [
            {
              functionResponse: { name: 'read', response: { output: phrase } },
            },
          ],
        },
      ],
      tools: [
        {
          functionDeclarations: [
            {
              name: 'read',
              description: phrase,
              parameters: {
                type: 'object',
                properties: { path: { type: 'string' } },
              },
            },
          ],
        },
      ],
    }),
  })
  for (const kind of [undefined, 'primary'] as const) {
    it(`harness rewrite preserves non-system text and cache prefix across turns (${kind ?? 'OpenCode 1'})`, async () => {
      const h = harness({ respond: async () => okJson() })
      const executor = createRequestExecutor(h.deps)
      try {
        const bodies: Record<string, any>[] = []
        for (let turn = 0; turn < 2; turn++) {
          const response = await executor.execute(NON_STREAM_URL, init(), {
            ...(kind ? { kind } : {}),
            session: { sessionId: `rewrite-${kind}`, parentSessionId: null },
          })
          expect(response.status).toBe(200)
          await response.body?.cancel()
          bodies.push(JSON.parse(String(h.calls.at(-1)?.init?.body)).request)
        }
        const first = bodies[0]!
        expect(JSON.stringify(first.systemInstruction)).not.toContain(
          'running inside pi',
        )
        expect(first.systemInstruction.parts[0].text).toBe(
          'You are a coding assistant.',
        )
        expect(JSON.stringify(bodies[1]!.systemInstruction)).toBe(
          JSON.stringify(first.systemInstruction),
        )
        expect(first.contents[0].parts[0].text).toBe(phrase)
        expect(first.contents[1].parts[0].text).toBe(phrase)
        expect(
          first.contents[2].parts[0].functionResponse.response.output,
        ).toBe(phrase)
        expect(first.tools[0].functionDeclarations[0].description).toBe(phrase)
        expect(
          JSON.parse(String(init().body)).systemInstruction.parts[0].text,
        ).toBe(phrase)
      } finally {
        await executor.dispose()
      }
    })
  }

  for (const kind of [undefined, 'primary'] as const) {
    for (const fixture of realHarnessPrompts) {
      it(`harness rewrite sends the real ${fixture.host} identity neutrally (${kind ?? 'OpenCode 1'})`, async () => {
        const h = harness({ respond: async () => okJson() })
        const executor = createRequestExecutor(h.deps)
        try {
          for (let turn = 0; turn < 2; turn++) {
            const response = await executor.execute(
              fixture.host === 'OpenCode Anthropic'
                ? CLAUDE_URL
                : NON_STREAM_URL,
              {
                ...CHAT_INIT(),
                body: JSON.stringify({
                  contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
                  systemInstruction: { parts: [{ text: fixture.input }] },
                }),
              },
              {
                ...(kind ? { kind } : {}),
                session: {
                  sessionId: `real-harness-${kind}-${fixture.host}`,
                  parentSessionId: null,
                },
              },
            )
            expect(response.status).toBe(200)
            const sent = JSON.parse(String(h.calls.at(-1)?.init?.body)).request
              .systemInstruction
            expect(sent.parts[0].text).toBe(fixture.output)
            await response.body?.cancel()
          }
        } finally {
          await executor.dispose()
        }
      })
    }
  }

  function googleQuotaRefusal(structured = false) {
    return new Response(
      JSON.stringify({
        error: {
          code: 429,
          message: 'Resource has been exhausted (e.g. check quota).',
          status: 'RESOURCE_EXHAUSTED',
          ...(structured
            ? {
                details: [
                  {
                    '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
                    reason: 'QUOTA_EXHAUSTED',
                  },
                ],
              }
            : {}),
        },
      }),
      { status: 429, headers: { 'content-type': 'application/json' } },
    )
  }

  it('caps exact Google message-only refusals at two short retries and the fixed precondition', async () => {
    const clock = vaultWaitClock()
    const date = spyOn(Date, 'now').mockImplementation(clock.now)
    const timer = spyOn(globalThis, 'setTimeout').mockImplementation(
      clock.setTimeoutImpl as typeof setTimeout,
    )
    const clear = spyOn(globalThis, 'clearTimeout').mockImplementation(
      clock.clearTimeoutImpl as typeof clearTimeout,
    )
    const h = harness({
      respond: async () => googleQuotaRefusal(),
      config: { max_rate_limit_wait_seconds: 1 },
    })
    const mark = spyOn(h.pool, 'markRateLimitedWithReason')
    const executor = createRequestExecutor(h.deps)
    try {
      const response = await clock.drive(
        executor.execute(NON_STREAM_URL, CHAT_INIT()),
      )
      expect(h.calls).toHaveLength(3)
      expect(response.status).toBe(412)
      expect(await response.json()).toEqual({
        error: {
          code: 412,
          status: 'FAILED_PRECONDITION',
          message:
            'Antigravity refused the request without a stated reason. If this keeps happening, change the agent system prompt or wait before sending another request.',
        },
      })
      expect(clock.elapsed()).toBeGreaterThanOrEqual(10_000)
      expect(clock.elapsed()).toBeLessThan(12_000)
      expect(mark.mock.calls.map((call) => call.slice(1, 5))).toEqual(
        Array(3).fill(['gemini', 'gemini-3-flash', 'UNKNOWN', 5000]),
      )
      const account = h.pool.getAccounts()[0]!
      expect(account.rateLimitResetTimes).toEqual({
        'gemini:gemini-3-flash': expect.any(Number),
      })
      expect(
        account.rateLimitResetTimes['gemini:gemini-3-flash'],
      ).toBeLessThanOrEqual(clock.now() + 5000)
      expect(account.consecutiveFailures ?? 0).toBe(0)
    } finally {
      await executor.dispose()
      mark.mockRestore()
      timer.mockRestore()
      clear.mockRestore()
      date.mockRestore()
    }
  })

  it('keeps the exact Google body with structured quota reason on the quota ladder', async () => {
    const date = spyOn(Date, 'now').mockReturnValue(FIXED_NOW)
    const h = harness({
      pool: makePool(2),
      respond: async (_call, index) =>
        index === 0 ? googleQuotaRefusal(true) : okJson(),
      config: { switch_on_first_rate_limit: true },
    })
    const mark = spyOn(h.pool, 'markRateLimitedWithReason')
    const executor = createRequestExecutor(h.deps)
    try {
      const response = await executor.execute(NON_STREAM_URL, CHAT_INIT())
      expect(response.status).toBe(200)
      expect(h.calls).toHaveLength(2)
      expect(mark).toHaveBeenCalledTimes(1)
      expect(mark).toHaveBeenCalledWith(
        h.pool.getAccounts()[0],
        'gemini',
        'gemini-3-flash',
        'QUOTA_EXHAUSTED',
        60_000,
        expect.anything(),
      )
      expect(h.pool.getAccounts()[0]!.consecutiveFailures).toBe(1)
      expect(h.pool.getAccounts()[0]!.rateLimitResetTimes).toEqual({
        'gemini:gemini-3-flash': FIXED_NOW + 60_000,
      })
      await response.body?.cancel()
    } finally {
      await executor.dispose()
      mark.mockRestore()
      date.mockRestore()
    }
  })

  for (const reading of [
    'fresh empty',
    'fresh with room',
    'stale',
    'undated',
    'missing',
    'another pool',
    'before re-login',
    'background empty',
    'background with room',
  ] as const) {
    it(`uses only current same-identity pool evidence for exact Google refusals: ${reading}`, async () => {
      const clock = vaultWaitClock()
      const date = spyOn(Date, 'now').mockImplementation(clock.now)
      const timer = spyOn(globalThis, 'setTimeout').mockImplementation(
        clock.setTimeoutImpl as typeof setTimeout,
      )
      const clear = spyOn(globalThis, 'clearTimeout').mockImplementation(
        clock.clearTimeoutImpl as typeof clearTimeout,
      )
      const reset = clock.now() + 65 * 60 * 60 * 1000
      const empty = {
        gemini: {
          remainingFraction: 0,
          modelCount: 1,
          resetTime: new Date(reset).toISOString(),
        },
      }
      const room = {
        gemini: {
          remainingFraction: 0.8,
          modelCount: 1,
          windows: (['5h', 'weekly'] as const).map((window) => ({
            window,
            remainingFraction: 0.8,
            resetTime: new Date(reset).toISOString(),
          })),
        },
      }
      const sentAt: number[] = []
      const h = harness({
        respond: async () => {
          sentAt.push(clock.now())
          if (reading.startsWith('background'))
            clock.schedule(
              () =>
                h.pool.updateQuotaCache(
                  0,
                  reading === 'background empty' ? empty : room,
                ),
              100,
            )
          return googleQuotaRefusal()
        },
        config: {
          max_rate_limit_wait_seconds: 1,
          soft_quota_cache_ttl_minutes: 1,
        },
      })
      const account = h.pool.getAccounts()[0]!
      h.pool.updateFromAuth(account, {
        ...h.pool.toAuthDetails(account),
        access: 'already-valid',
        expires: clock.now() + 3_600_000,
      })
      if (reading !== 'missing' && !reading.startsWith('background')) {
        h.pool.updateQuotaCache(0, reading === 'fresh with room' ? room : empty)
        if (reading === 'stale')
          account.cachedQuotaUpdatedAt = clock.now() - 60_001
        if (reading === 'undated') delete account.cachedQuotaUpdatedAt
        if (reading === 'another pool')
          account.cachedQuota = { 'non-gemini': empty.gemini }
        if (reading === 'before re-login')
          h.pool.updateFromAuth(account, {
            ...h.pool.toAuthDetails(account),
            refresh: 'replacement-login',
          })
      }
      const quotaRead = mock(async () => {})
      ;(
        h.deps.credentials as LocalRequestCredentials<ManagedAccount>
      ).refreshQuotaAfterSuccess = quotaRead
      const executor = createRequestExecutor(h.deps)
      try {
        const response = await clock.drive(
          executor.execute(NON_STREAM_URL, CHAT_INIT()),
        )
        expect(response.status).toBe(412)
        if (reading === 'fresh empty' || reading === 'background empty') {
          // A background reading cannot extend the active rate backoff. The
          // refusal after that backoff is the one the empty reading corroborates.
          expect(h.calls).toHaveLength(reading === 'background empty' ? 2 : 1)
          if (reading === 'background empty')
            expect(sentAt[1]!).toBeGreaterThanOrEqual(sentAt[0]! + 5_000)
          expect(account.rateLimitResetTimes['gemini:gemini-3-flash']).toBe(
            reset,
          )
          expect(response.headers.get('retry-after')).not.toBeNull()
          expect(await response.text()).not.toContain('without a stated reason')
        } else {
          expect(h.calls).toHaveLength(3)
          expect(
            account.rateLimitResetTimes['gemini:gemini-3-flash'] ?? 0,
          ).toBeLessThanOrEqual(clock.now() + 5000)
          expect(await response.text()).toContain(
            'Antigravity refused the request without a stated reason.',
          )
        }
        expect(account.consecutiveFailures ?? 0).toBe(0)
        expect(quotaRead).not.toHaveBeenCalled()
        expect(h.refreshed).toEqual([])
      } finally {
        await executor.dispose()
        timer.mockRestore()
        clear.mockRestore()
        date.mockRestore()
      }
    })
  }

  function refusal(retryAfter?: string, structured = false) {
    return new Response(
      JSON.stringify({
        error: {
          code: 429,
          status: 'RESOURCE_EXHAUSTED',
          message: 'Request refused',
          ...(structured
            ? {
                details: [
                  {
                    '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
                    reason: 'RATE_LIMIT_EXCEEDED',
                  },
                ],
              }
            : {}),
        },
      }),
      {
        status: 429,
        headers: {
          'content-type': 'application/json',
          ...(retryAfter ? { 'retry-after': retryAfter } : {}),
        },
      },
    )
  }

  for (const [header, delay] of [
    [undefined, 5000],
    ['12', 12_000],
    ['90', 30_000],
  ] as const) {
    it(`caps unconfirmed refusals at exactly two retries with Retry-After ${header ?? 'absent'}`, async () => {
      const clock = vaultWaitClock()
      const date = spyOn(Date, 'now').mockImplementation(clock.now)
      const timer = spyOn(globalThis, 'setTimeout').mockImplementation(
        clock.setTimeoutImpl as typeof setTimeout,
      )
      const clear = spyOn(globalThis, 'clearTimeout').mockImplementation(
        clock.clearTimeoutImpl as typeof clearTimeout,
      )
      const h = harness({
        respond: async () => refusal(header),
        config: { max_rate_limit_wait_seconds: 300 },
      })
      const mark = spyOn(h.pool, 'markRateLimitedWithReason')
      const executor = createRequestExecutor(h.deps)
      try {
        const response = await clock.drive(
          executor.execute(NON_STREAM_URL, CHAT_INIT()),
        )
        expect(h.calls).toHaveLength(3)
        expect(response.status).toBe(412)
        const text = await response.text()
        expect(text).toContain('FAILED_PRECONDITION')
        expect(text).not.toMatch(/429|500|502|503|504|524/)
        expect(clock.elapsed()).toBeGreaterThanOrEqual(2 * delay)
        expect(clock.elapsed()).toBeLessThan(2 * delay + 2000)
        expect(mark).toHaveBeenCalledTimes(3)
        expect(mark.mock.calls.map((call) => call.slice(1, 5))).toEqual(
          Array(3).fill(['gemini', 'gemini-3-flash', 'UNKNOWN', delay]),
        )
        expect(h.pool.getAccounts()[0]!.consecutiveFailures ?? 0).toBe(0)
      } finally {
        await executor.dispose()
        mark.mockRestore()
        timer.mockRestore()
        clear.mockRestore()
        date.mockRestore()
      }
    })
  }

  it('rotates an unconfirmed refusal to a ready account without waiting', async () => {
    const h = harness({
      pool: makePool(2),
      respond: async (_call, index) => (index === 0 ? refusal() : okJson()),
    })
    const executor = createRequestExecutor(h.deps)
    try {
      const response = await executor.execute(NON_STREAM_URL, CHAT_INIT())
      expect(response.status).toBe(200)
      expect(h.calls).toHaveLength(2)
      expect(
        h.pool.getAccounts()[0]!.rateLimitResetTimes['gemini:gemini-3-flash'],
      ).toBeGreaterThan(Date.now())
      expect(h.pool.getAccounts()[1]!.consecutiveFailures ?? 0).toBe(0)
      await response.body?.cancel()
    } finally {
      await executor.dispose()
    }
  })

  it('keeps the rate cause when dated empty quota extends an unconfirmed refusal', async () => {
    const date = spyOn(Date, 'now').mockReturnValue(FIXED_NOW)
    const h = harness({
      pool: makePool(2),
      respond: async (_call, index) => (index === 0 ? refusal() : okJson()),
    })
    const row = h.pool.getAccounts()[0]!
    const resetAt = FIXED_NOW + 4 * 60 * 60_000
    const resetTime = new Date(resetAt).toISOString()
    h.pool.updateQuotaCache(0, {
      gemini: {
        modelCount: 1,
        remainingFraction: 0,
        resetTime,
        windows: [{ window: '5h', remainingFraction: 0, resetTime }],
      },
    })
    const executor = createRequestExecutor(h.deps)
    try {
      const response = await executor.execute(NON_STREAM_URL, CHAT_INIT())
      expect(response.status).toBe(200)
      await response.body?.cancel()
      const key = 'gemini:gemini-3-flash'
      expect(row.rateLimitResetTimes[key]).toBe(resetAt)
      // The open request-rate wait survives even when quota extends its reset.
      expect(row.rateLimitCause?.[key]).toBe('rate')
    } finally {
      await executor.dispose()
      date.mockRestore()
    }
  })

  it('classifies an unconfirmed refusal without parsing the sent body again', async () => {
    const h = harness({
      pool: makePool(2),
      respond: async (_call, index) => (index === 0 ? refusal() : okJson()),
    })
    const executor = createRequestExecutor(h.deps)
    const parse = spyOn(JSON, 'parse')
    try {
      const response = await executor.execute(NON_STREAM_URL, CHAT_INIT())
      expect(response.status).toBe(200)
      expect(h.calls).toHaveLength(2)
      const refusedBody = h.calls[0]!.init?.body
      expect(typeof refusedBody).toBe('string')
      expect(
        parse.mock.calls.filter(([text]) => text === refusedBody),
      ).toHaveLength(0)
      await response.body?.cancel()
    } finally {
      parse.mockRestore()
      await executor.dispose()
    }
  })

  it('does not mark or retry a recognised phrase when a wire seam bypasses the rewrite', async () => {
    const h = harness({ respond: async () => refusal() })
    const wire: RequestWire = {
      ...WIRE,
      prepare: (...args) => {
        const prepared = WIRE.prepare(...args)
        const body = JSON.parse(String(prepared.init.body))
        body.request.systemInstruction = { parts: [{ text: phrase }] }
        return {
          ...prepared,
          init: { ...prepared.init, body: JSON.stringify(body) },
        }
      },
    }
    const mark = spyOn(h.pool, 'markRateLimitedWithReason')
    const executor = createRequestExecutor({ ...h.deps, wire })
    try {
      const response = await executor.execute(NON_STREAM_URL, init())
      expect(response.status).toBe(412)
      expect(h.calls).toHaveLength(1)
      expect(mark).not.toHaveBeenCalled()
      expect(h.pool.getAccounts()[0]!.rateLimitResetTimes).toEqual({})
      expect(await response.text()).not.toMatch(/429|500|502|503|504|524/)
    } finally {
      await executor.dispose()
      mark.mockRestore()
    }
  })

  it('keeps the structured rate-limit quick retry unchanged', async () => {
    const clock = vaultWaitClock()
    const timer = spyOn(globalThis, 'setTimeout').mockImplementation(
      clock.setTimeoutImpl as typeof setTimeout,
    )
    const clear = spyOn(globalThis, 'clearTimeout').mockImplementation(
      clock.clearTimeoutImpl as typeof clearTimeout,
    )
    const h = harness({
      respond: async (_call, index) =>
        index === 0 ? refusal('12', true) : okJson(),
    })
    const mark = spyOn(h.pool, 'markRateLimitedWithReason')
    const executor = createRequestExecutor(h.deps)
    try {
      const response = await clock.drive(
        executor.execute(NON_STREAM_URL, CHAT_INIT()),
      )
      expect(response.status).toBe(200)
      expect(h.calls).toHaveLength(2)
      expect(clock.elapsed()).toBeGreaterThanOrEqual(1000)
      expect(clock.elapsed()).toBeLessThan(2000)
      expect(mark).not.toHaveBeenCalled()
      await response.body?.cancel()
    } finally {
      await executor.dispose()
      mark.mockRestore()
      timer.mockRestore()
      clear.mockRestore()
    }
  })
})

describe('createRequestExecutor vault billing', () => {
  const symbol = Symbol.for('cortexkit.routing')
  const session = {
    session: { sessionId: 'billing-session', parentSessionId: null },
    kind: 'primary' as const,
  }
  // Terminal usage from request.test.ts's Gemini cached tool-call fixture.
  const usageMetadata = {
    promptTokenCount: 41880,
    cachedContentTokenCount: 40682,
    candidatesTokenCount: 25,
    thoughtsTokenCount: 45,
    totalTokenCount: 41950,
  }
  const terminal = (usage = true) => ({
    response: {
      candidates: [
        { content: { parts: [{ text: 'hi' }] }, finishReason: 'STOP' },
      ],
      ...(usage ? { usageMetadata } : {}),
    },
  })
  const sse = (usage = true) =>
    new Response(`data: ${JSON.stringify(terminal(usage))}\n\n`, {
      headers: { 'content-type': 'text/event-stream' },
    })
  const admission = (version = 1): RequestSendAdmission => ({
    credentialId: 'credential-secret-abc',
    accountIdentity: 'account-secret-def',
    recordVersion: version,
    accessToken: 'access-secret-ghi',
    projectId: 'project-secret-jkl',
    report401: async () => {},
  })
  async function withRouting(
    run: (
      reports: Array<Record<string, unknown>>,
      sessions: string[],
    ) => Promise<void>,
    mode: 'present' | 'absent' | 'throws' | 'rejects' | 'pending' = 'present',
  ) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, symbol)
    const reports: Array<Record<string, unknown>> = []
    const sessions: string[] = []
    Object.defineProperty(globalThis, symbol, {
      configurable: true,
      value:
        mode === 'absent'
          ? undefined
          : (id: string) => ({
              report: (input: Record<string, unknown>) => {
                if (input.kind !== 'billing') return
                reports.push(input)
                sessions.push(id)
                if (mode === 'throws') throw new Error('accessor unavailable')
                if (mode === 'rejects')
                  return Promise.reject(new Error('accessor unavailable'))
                if (mode === 'pending') return new Promise(() => {})
              },
            }),
    })
    try {
      await run(reports, sessions)
    } finally {
      if (previous) Object.defineProperty(globalThis, symbol, previous)
      else Reflect.deleteProperty(globalThis, symbol)
    }
  }

  it('reports exactly one billing record with real Gemini usage for a vault send', async () =>
    withRouting(async (reports, sessions) => {
      const h = harness({ respond: async () => sse() })
      const executor = createRequestExecutor(
        vaultDeps(h, async () => admission()),
      )
      try {
        const response = await executor.execute(
          STREAM_URL,
          CHAT_INIT(),
          session,
        )
        expect(await response.text()).toContain('hi')
        expect(reports).toHaveLength(1)
        expect(sessions).toEqual(['billing-session'])
        expect(reports[0]).toEqual({
          kind: 'billing',
          attempt_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
          request_kind: 'primary',
          credential_id: 'credential-secret-abc',
          account_id: 'account-secret-def',
          provider: 'antigravity',
          model: expect.stringContaining('gemini'),
          outcome: 'completed',
          status: 200,
          attempt: 1,
          charge_basis: 'subscription_included',
          cache: { implicit: true },
          usage: {
            input: 1198,
            cache_read: 40682,
            output: 25,
            reasoning: 45,
            reasoning_included_in_output: false,
          },
        })
      } finally {
        await executor.dispose()
      }
    }))

  it('gives a retried physical send a fresh attemptId and reports the original receipt', async () =>
    withRouting(async (reports) => {
      const h = harness({
        respond: async (_call, index) =>
          index === 0 ? new Response('expired', { status: 401 }) : sse(),
      })
      let admissions = 0
      const executor = createRequestExecutor(
        vaultDeps(h, async () => admission(++admissions)),
      )
      try {
        await (await executor.execute(STREAM_URL, CHAT_INIT(), session)).text()
        expect(h.calls).toHaveLength(2)
        expect(reports).toHaveLength(2)
        expect(
          reports.map((report) => [
            report.attempt,
            report.status,
            report.outcome,
          ]),
        ).toEqual([
          [1, 401, 'failed'],
          [2, 200, 'completed'],
        ])
        expect(reports[0]?.attempt_id).not.toBe(reports[1]?.attempt_id)
        expect(reports[0]).not.toHaveProperty('usage')
        expect(reports[1]?.usage).toEqual({
          input: 1198,
          cache_read: 40682,
          output: 25,
          reasoning: 45,
          reasoning_included_in_output: false,
        })
      } finally {
        await executor.dispose()
      }
    }))

  it('does not invent usage from the transformer synthetic zeros', async () =>
    withRouting(async (reports) => {
      const h = harness({ respond: async () => sse(false) })
      const executor = createRequestExecutor(
        vaultDeps(h, async () => admission()),
      )
      try {
        const text = await (
          await executor.execute(STREAM_URL, CHAT_INIT(), session)
        ).text()
        expect(text).toContain('"promptTokenCount":0')
        expect(reports).toHaveLength(1)
        expect(reports[0]?.outcome).toBe('completed')
        expect(reports[0]).not.toHaveProperty('usage')
      } finally {
        await executor.dispose()
      }
    }))

  it('bills thinking warmup and main dispatch as separate physical sends', async () =>
    withRouting(async (reports) => {
      const h = harness({
        config: { thinking_warmup: true },
        respond: async () => sse(),
      })
      const executor = createRequestExecutor({
        ...vaultDeps(h, async () => admission()),
        wire: {
          ...WIRE,
          prepare: (...args) => ({
            ...WIRE.prepare(...args),
            needsSignedThinkingWarmup: true,
            sessionId: 'warmup-session',
          }),
          buildThinkingWarmupBody: () => 'warmup',
        },
      })
      try {
        await (await executor.execute(STREAM_URL, CHAT_INIT(), session)).text()
        expect(h.calls).toHaveLength(2)
        expect(
          reports.map((report) => [
            report.request_kind,
            report.attempt,
            report.outcome,
          ]),
        ).toEqual([
          ['prime', 1, 'completed'],
          ['primary', 2, 'completed'],
        ])
        expect(reports[0]?.attempt_id).not.toBe(reports[1]?.attempt_id)
      } finally {
        await executor.dispose()
      }
    }))

  it('local sends never report billing even with an accessor', async () =>
    withRouting(async (reports) => {
      const h = harness({ respond: async () => sse() })
      const executor = createRequestExecutor(h.deps)
      try {
        await (await executor.execute(STREAM_URL, CHAT_INIT(), session)).text()
        expect(h.calls).toHaveLength(1)
        expect(reports).toEqual([])
      } finally {
        await executor.dispose()
      }
    }))

  it('without an accessor a vault send retains the original response body', async () =>
    withRouting(async (reports) => {
      const original = sse()
      const body = original.body
      const h = harness({ respond: async () => original })
      const executor = createRequestExecutor({
        ...vaultDeps(h, async () => admission()),
        wire: {
          ...WIRE,
          transformResponse: async (response) => {
            expect(response.body).toBe(body)
            return response
          },
        },
      })
      try {
        await (await executor.execute(STREAM_URL, CHAT_INIT(), session)).text()
        expect(h.calls).toHaveLength(1)
        expect(reports).toEqual([])
      } finally {
        await executor.dispose()
      }
    }, 'absent'))

  for (const mode of ['throws', 'rejects', 'pending'] as const) {
    it(`accessor ${mode} never delays or changes response bytes`, async () =>
      withRouting(async (reports) => {
        const raw = `data: ${JSON.stringify(terminal())}\r\n\r\n`
        const h = harness({
          respond: async () =>
            new Response(raw, {
              headers: { 'content-type': 'text/event-stream' },
            }),
        })
        const executor = createRequestExecutor({
          ...vaultDeps(h, async () => admission()),
          wire: { ...WIRE, transformResponse: async (response) => response },
        })
        try {
          const response = await executor.execute(
            STREAM_URL,
            CHAT_INIT(),
            session,
          )
          expect(reports).toEqual([])
          expect(await response.text()).toBe(raw)
          expect(reports).toHaveLength(1)
        } finally {
          await executor.dispose()
        }
      }, mode))
  }

  for (const source of ['hosted', 'vault', 'local'] as const) {
    for (const gate of [true, false]) {
      it(`logs source=${source} with debug_tui=${gate} without secrets`, async () =>
        withRouting(async () => {
          const previous = process.env.CORTEXKIT_VAULT_HOST
          if (source === 'hosted') process.env.CORTEXKIT_VAULT_HOST = 'thalamus'
          else delete process.env.CORTEXKIT_VAULT_HOST
          const records: Array<{
            service: string
            level: string
            message: string
            extra?: Record<string, unknown>
          }> = []
          const h = harness({ respond: async () => sse() })
          const deps =
            source === 'local' ? h.deps : vaultDeps(h, async () => admission())
          const logger = createLocationLogger({
            sinkEnabled: () => gate,
            sink: (record) => {
              records.push(record)
            },
            level: 'info',
          }).createLogger('request')
          const executor = createRequestExecutor({ ...deps, logger })
          try {
            await (
              await executor.execute(STREAM_URL, CHAT_INIT(), session)
            ).text()
            if (source === 'local' && !gate) {
              expect(records).toEqual([])
            } else {
              const sends = records.filter((record) =>
                record.message.startsWith('request-send '),
              )
              expect(sends).toHaveLength(1)
              expect(sends[0]).toEqual({
                service: 'antigravity.request',
                level: 'info',
                message: expect.stringMatching(
                  new RegExp(
                    `^request-send source=${source} model=gemini[^ ]+ account=Account 1$`,
                  ),
                ),
                extra: undefined,
              })
              const text = JSON.stringify(sends)
              for (const secret of [
                'credential-secret-abc',
                'account-secret-def',
                'access-secret-ghi',
                'project-secret-jkl',
                'account-0@example.test',
                'refresh-0',
                'access-fresh',
              ])
                expect(text).not.toContain(secret)
            }
          } finally {
            await executor.dispose()
            if (previous === undefined) delete process.env.CORTEXKIT_VAULT_HOST
            else process.env.CORTEXKIT_VAULT_HOST = previous
          }
        }))
    }
  }
})

function deadlineClock() {
  let now = 0
  const timers = new Map<() => void, number>()
  return {
    now: () => now,
    schedule(callback: () => void, delay: number) {
      timers.set(callback, now + delay)
      return () => {
        timers.delete(callback)
      }
    },
    advance(delay: number) {
      now += delay
      for (const [callback, at] of [...timers]) {
        if (at <= now && timers.delete(callback)) callback()
      }
    },
    pending: () => timers.size,
  }
}

let loopbackIdentity: { key: Buffer; cert: Buffer } | undefined
const nativeTls = { ...tls }

async function silentPeer(phase: 'origin' | 'tls' | 'connect' | 'proxy-tls') {
  if (!loopbackIdentity) {
    const root = join(testRoot(), 'loopback-tls')
    mkdirSync(root, { recursive: true })
    const key = join(root, 'key.pem')
    const cert = join(root, 'cert.pem')
    // Key generation fails at its own deadline, before Bun's 5 s test limit.
    const generated = await runCommandBytes(
      [
        'openssl',
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        key,
        '-out',
        cert,
        '-days',
        '1',
        '-subj',
        '/CN=localhost',
        '-addext',
        'subjectAltName=DNS:localhost,IP:127.0.0.1',
      ],
      { deadlineMs: 4_000 },
    )
    if (generated.exitCode !== 0) throw new Error(generated.stderr.toString())
    loopbackIdentity = { key: readFileSync(key), cert: readFileSync(cert) }
  }
  mock.module('node:tls', () => ({
    ...nativeTls,
    connect: (options: tls.ConnectionOptions) =>
      nativeTls.connect({
        ...options,
        ca: loopbackIdentity!.cert,
        servername: 'localhost',
      }),
  }))
  const keys = [
    'HTTPS_PROXY',
    'https_proxy',
    'ALL_PROXY',
    'all_proxy',
    'NO_PROXY',
    'no_proxy',
  ]
  const saved = keys.map((key) => [key, process.env[key]] as const)
  for (const key of keys) delete process.env[key]
  let reached!: () => void
  let closed!: () => void
  const received = new Promise<void>((resolve) => {
    reached = resolve
  })
  const peerClosed = new Promise<void>((resolve) => {
    closed = resolve
  })
  const sockets = new Set<net.Socket>()
  const track = (socket: net.Socket) => {
    sockets.add(socket)
    socket.on('error', () => {})
    socket.once('close', () => {
      sockets.delete(socket)
      closed()
    })
  }
  const server =
    phase === 'origin'
      ? tls.createServer(loopbackIdentity, (socket) => {
          track(socket)
          let request = ''
          socket.on('data', (data) => {
            request += data.toString()
            if (request.includes('\r\n\r\n')) reached()
          })
        })
      : net.createServer((socket) => {
          track(socket)
          let connected = false
          socket.on('data', (data) => {
            if (phase === 'tls') {
              expect(data[0]).toBe(22)
              reached()
              return
            }
            if (!connected) {
              expect(data.toString()).toStartWith('CONNECT ')
              connected = true
              if (phase === 'connect') reached()
              else socket.write('HTTP/1.1 200 Connection established\r\n\r\n')
            } else {
              expect(data[0]).toBe(22)
              reached()
            }
          })
        })
  server.on('connection', track)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string')
    throw new Error('loopback listener missing')
  const endpoint = `https://127.0.0.1:${address.port}`
  if (phase === 'connect' || phase === 'proxy-tls')
    process.env.HTTPS_PROXY = `http://127.0.0.1:${address.port}`
  else process.env.NO_PROXY = '*'
  return {
    endpoint:
      phase === 'connect' || phase === 'proxy-tls'
        ? 'https://127.0.0.1:443'
        : endpoint,
    received,
    async expectClosed() {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        expect(
          await Promise.race([
            peerClosed.then(() => true),
            new Promise<boolean>((resolve) => {
              timer = setTimeout(() => resolve(false), 500)
            }),
          ]),
        ).toBe(true)
      } finally {
        clearTimeout(timer)
      }
    },
    async dispose() {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      mock.module('node:tls', () => nativeTls)
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    },
  }
}

describe('createRequestExecutor pre-response deadline', () => {
  for (const phase of ['origin', 'tls', 'connect', 'proxy-tls'] as const) {
    it(
      phase === 'origin'
        ? 'pre-response deadline stops a TLS-connected silent origin'
        : `pre-response deadline includes stalled TLS and proxy CONNECT (${phase})`,
      async () => {
        const peer = await silentPeer(phase)
        const clock = deadlineClock()
        const caller = new AbortController()
        const h = harness({
          respond: (call) =>
            fetchWithAgyCliTransport(
              `${peer.endpoint}/v1internal:streamGenerateContent`,
              call.init,
              call.options,
            ),
        })
        Object.assign(h.deps, { preResponseClock: clock })
        const executor = createRequestExecutor(h.deps)
        let release: ReturnType<typeof setTimeout> | undefined
        try {
          const pending = executor.execute(STREAM_URL, CHAT_INIT(caller.signal))
          await Promise.race([
            peer.received,
            pending.then((response) => {
              throw new Error(
                `request ended before phase receipt: ${response.status}`,
              )
            }),
          ])
          release = setTimeout(
            () => caller.abort(new Error('silent peer fixture safety release')),
            1000,
          )
          clock.advance(PRE_RESPONSE_DEADLINE_MS)
          const response = await pending
          expect(response.status).toBe(412)
          expect(await response.text()).toContain(PRE_RESPONSE_TIMEOUT_MESSAGE)
          await peer.expectClosed()
          expect(h.calls).toHaveLength(1)
        } finally {
          clearTimeout(release)
          await peer.dispose()
          await executor.dispose()
        }
      },
    )
  }

  it('GA bridge propagates timeout policy and uses the common idle budget', async () => {
    const peer = await silentPeer('origin')
    const clock = deadlineClock()
    const h = harness()
    Object.assign(h.deps, { preResponseClock: clock })
    const executor = createRequestExecutor(h.deps)
    let sentSignal: AbortSignal | undefined
    const observed: AbortSignal[] = []
    const raw = createGaRawSender({
      observeRawSenderSignal: (signal) => {
        observed.push(signal)
      },
    })
    const bridge = await startGaLoopbackBridge({
      execute: createGaJobExecutor(executor, {
        send: (input) => {
          sentSignal = input.signal
          return raw({ ...input, endpoint: peer.endpoint })
        },
      }),
      send: async () => {
        throw new Error('unexpected bridge raw send')
      },
    })
    try {
      const request = bridge.rewrite(
        new Request(STREAM_URL, CHAT_INIT()),
        {
          sessionID: 'deadline-ga',
          parentSessionID: null,
          kind: 'primary',
          modelID: 'gemini-3-flash',
          variant: null,
          url: STREAM_URL,
          body: String(CHAT_INIT().body),
        },
        { HTTP_PROXY: undefined, HTTPS_PROXY: undefined, ALL_PROXY: undefined },
      )
      const pending = fetch(request)
      await peer.received
      clock.advance(PRE_RESPONSE_DEADLINE_MS)
      const response = await pending
      expect(response.status).toBe(412)
      expect(await response.text()).toContain(PRE_RESPONSE_TIMEOUT_MESSAGE)
      expect(response.headers.has('retry-after')).toBe(false)
      expect(sentSignal?.aborted).toBe(true)
      expect(observed).toEqual([sentSignal!])
      expect(GA_RAW_IDLE_TIMEOUT_MS).toBe(180_000)
      await peer.expectClosed()
    } finally {
      await peer.dispose()
      await bridge.dispose()
      await executor.dispose()
    }
  })

  it('pre-response deadline is shared across daily prod and account revisits', async () => {
    const clock = deadlineClock()
    const h = harness({
      pool: makePool(2),
      config: { max_account_switches: 20 },
      respond: async () => {
        clock.advance(PRE_RESPONSE_DEADLINE_MS / 5)
        throw new Error('ordinary attempt timeout')
      },
    })
    Object.assign(h.deps, { preResponseClock: clock })
    const rows = h.pool.getAccounts()
    let selections = 0
    spyOn(h.pool, 'getCurrentOrNextForFamily').mockImplementation(
      () => rows[Math.floor(selections++ % 2)] ?? null,
    )
    const failures = spyOn(h.pool, 'markAccountCoolingDown')
    const response = await createRequestExecutor(h.deps).execute(
      NON_STREAM_URL,
      CHAT_INIT(),
    )
    expect(response.status).toBe(412)
    expect(await response.json()).toEqual({
      error: {
        code: 412,
        status: 'FAILED_PRECONDITION',
        message: PRE_RESPONSE_TIMEOUT_MESSAGE,
      },
    })
    expect(h.calls.map((call) => new URL(call.url).origin)).toEqual([
      ANTIGRAVITY_ENDPOINT_FALLBACKS[0],
      ANTIGRAVITY_ENDPOINT_FALLBACKS[1],
      ANTIGRAVITY_ENDPOINT_FALLBACKS[0],
      ANTIGRAVITY_ENDPOINT_FALLBACKS[1],
      ANTIGRAVITY_ENDPOINT_FALLBACKS[0],
    ])
    expect(selections).toBe(3)
    expect(failures).not.toHaveBeenCalled()
    expect(clock.pending()).toBe(0)
  })

  it('pre-response deadline bounds retryable error body classification', async () => {
    const clock = deadlineClock()
    let body: ReadableStreamDefaultController<Uint8Array> | undefined
    const h = harness({
      respond: async () => {
        const response = new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              body = controller
            },
          }),
          { status: 503 },
        )
        // Advance after classification starts; the body never reaches EOF.
        setTimeout(() => {
          clock.advance(PRE_RESPONSE_DEADLINE_MS)
        }, 0)
        return response
      },
    })
    Object.assign(h.deps, { preResponseClock: clock })
    try {
      const response = await createRequestExecutor(h.deps).execute(
        STREAM_URL,
        CHAT_INIT(),
      )
      expect(response.status).toBe(412)
      expect(await response.text()).toContain(PRE_RESPONSE_TIMEOUT_MESSAGE)
      expect(h.calls).toHaveLength(1)
      expect(clock.pending()).toBe(0)
    } finally {
      body?.error(new Error('fixture released'))
    }
  })

  it('empty-response resend retains the original pre-response deadline', async () => {
    const clock = deadlineClock()
    const h = harness({
      respond: async (_call, index) => {
        if (index > 0) return okJson()
        return new Response(
          new ReadableStream({
            start(controller) {
              setTimeout(() => {
                clock.advance(PRE_RESPONSE_DEADLINE_MS)
                controller.enqueue(
                  new TextEncoder().encode('{"response":{"candidates":[]}}'),
                )
                controller.close()
              }, 0)
            },
          }),
          { headers: { 'content-type': 'application/json' } },
        )
      },
      config: { empty_response_retry_delay_ms: 1 },
    })
    Object.assign(h.deps, { preResponseClock: clock })
    const response = await createRequestExecutor(h.deps).execute(
      NON_STREAM_URL,
      CHAT_INIT(),
    )
    expect(response.status).toBe(412)
    expect(h.calls).toHaveLength(1)
  })

  // Successful headers pause the deadline while the body is read. A failure
  // while reading must not reach another physical send once the original
  // expiry has passed, neither on the next endpoint nor on another account.
  for (const route of ['endpoint fallback', 'account revisit'] as const) {
    it(`a failure reading an accepted response cannot resend after the deadline (${route})`, async () => {
      const clock = deadlineClock()
      // The account revisit reaches the last endpoint first, so the failure
      // there ends the selection rather than falling back to an endpoint.
      const failingCall = route === 'endpoint fallback' ? 0 : 1
      const h = harness({
        pool: makePool(route === 'endpoint fallback' ? 1 : 2),
        respond: async (_call, index) =>
          index < failingCall ? new Response('{}', { status: 500 }) : okJson(),
      })
      let transforms = 0
      const wire: RequestWire = {
        ...WIRE,
        transformResponse: (...args) => {
          if (transforms++ === 0) {
            clock.advance(PRE_RESPONSE_DEADLINE_MS + 1)
            throw new Error('response processing failed after headers')
          }
          return WIRE.transformResponse(...args)
        },
      }
      Object.assign(h.deps, { preResponseClock: clock, wire })
      const executor = createRequestExecutor(h.deps)
      try {
        const response = await executor.execute(NON_STREAM_URL, CHAT_INIT())
        expect(response.status).toBe(412)
        expect(await response.text()).toContain(PRE_RESPONSE_TIMEOUT_MESSAGE)
        expect(h.calls).toHaveLength(failingCall + 1)
        expect(clock.pending()).toBe(0)
      } finally {
        await executor.dispose()
      }
    })
  }

  it('a failure reading an accepted response still falls back before the deadline', async () => {
    const clock = deadlineClock()
    const h = harness({ respond: async () => okJson() })
    let transforms = 0
    const wire: RequestWire = {
      ...WIRE,
      transformResponse: (...args) => {
        if (transforms++ === 0)
          throw new Error('response processing failed after headers')
        return WIRE.transformResponse(...args)
      },
    }
    Object.assign(h.deps, { preResponseClock: clock, wire })
    const executor = createRequestExecutor(h.deps)
    try {
      const response = await executor.execute(NON_STREAM_URL, CHAT_INIT())
      expect(response.status).toBe(200)
      expect(h.calls.map((call) => new URL(call.url).origin)).toEqual([
        ANTIGRAVITY_ENDPOINT_FALLBACKS[0],
        ANTIGRAVITY_ENDPOINT_FALLBACKS[1],
      ])
    } finally {
      await executor.dispose()
    }
  })
  it('expiry during retryable diagnostics bypasses account failure and cooldown recording', async () => {
    const clock = deadlineClock()
    const h = harness({
      respond: async () =>
        new Response('{"error":{"status":"RESOURCE_EXHAUSTED"}}', {
          status: 429,
        }),
    })
    Object.assign(h.deps, { preResponseClock: clock })
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    spyOn(h.deps.debug, 'logResponseBody').mockImplementation(async () => {
      clock.advance(PRE_RESPONSE_DEADLINE_MS)
      await held
    })
    const rate = spyOn(h.deps.trackers.health, 'recordRateLimit')
    const cooldown = spyOn(h.pool, 'markAccountCoolingDown')
    const response = await createRequestExecutor(h.deps).execute(
      STREAM_URL,
      CHAT_INIT(),
    )
    expect(response.status).toBe(412)
    release()
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    expect(rate).not.toHaveBeenCalled()
    expect(cooldown).not.toHaveBeenCalled()
    expect(h.calls).toHaveLength(1)
  })

  it('successful headers disarm only the pre-response timer', async () => {
    for (const streaming of [false, true]) {
      const clock = deadlineClock()
      const h = harness({
        respond: async () =>
          new Response(
            new ReadableStream({
              start(controller) {
                setTimeout(() => {
                  clock.advance(PRE_RESPONSE_DEADLINE_MS * 2)
                  const json =
                    '{"response":{"candidates":[{"content":{"parts":[{"text":"late token"}]},"finishReason":"STOP"}]}}'
                  controller.enqueue(
                    new TextEncoder().encode(
                      streaming ? `data: ${json}\n\n` : json,
                    ),
                  )
                  controller.close()
                }, 0)
              },
            }),
            {
              headers: {
                'content-type': streaming
                  ? 'text/event-stream'
                  : 'application/json',
              },
            },
          ),
      })
      Object.assign(h.deps, { preResponseClock: clock })
      const response = await createRequestExecutor(h.deps).execute(
        streaming ? STREAM_URL : NON_STREAM_URL,
        CHAT_INIT(),
      )
      expect(response.status).toBe(200)
      expect(await response.text()).toContain('late token')
      expect(h.calls[0]?.options?.signal?.aborted).toBe(false)
      expect(clock.pending()).toBe(0)
    }
  })

  for (const warmup of ['thinking', 'cache'] as const) {
    for (const phase of ['headers', 'body'] as const) {
      it(`pre-response deadline includes warmup before main headers (${warmup} ${phase})`, async () => {
        const clock = deadlineClock()
        const h = harness({
          pool: makePool(2),
          config: {
            thinking_warmup: warmup === 'thinking',
            cache_warmup_on_switch: warmup === 'cache',
          },
          respond: async (_call, index) => {
            if (warmup === 'cache' && index === 0)
              return new Response('ineligible', { status: 403 })
            if (phase === 'headers') {
              clock.advance(PRE_RESPONSE_DEADLINE_MS)
              throw new Error('fixture header stall ended')
            }
            return new Response(
              new ReadableStream({
                start(controller) {
                  setTimeout(() => {
                    clock.advance(PRE_RESPONSE_DEADLINE_MS)
                    controller.error(new Error('fixture drip ended'))
                  }, 0)
                },
              }),
            )
          },
        })
        const rows = h.pool.getAccounts()
        let index = 0
        spyOn(h.pool, 'getCurrentOrNextForFamily').mockImplementation(
          () => rows[index++ % rows.length] ?? null,
        )
        h.deps.classifyAccessError = () => ({
          accountIneligible: true,
          validationRequired: false,
        })
        Object.assign(h.deps, {
          wire: {
            ...h.deps.wire,
            prepare: (...args) => ({
              ...WIRE.prepare(...args),
              needsSignedThinkingWarmup: true,
              sessionId: `deadline-${warmup}-${phase}`,
            }),
            buildThinkingWarmupBody: () => 'warmup',
            transformResponse: async (response) => response,
          } satisfies RequestWire,
        })
        Object.assign(h.deps, { preResponseClock: clock })
        const failures = spyOn(h.pool, 'markAccountCoolingDown')
        const response = await createRequestExecutor(h.deps).execute(
          STREAM_URL,
          CHAT_INIT(),
        )
        expect(response.status).toBe(412)
        expect(await response.text()).toContain(PRE_RESPONSE_TIMEOUT_MESSAGE)
        expect(h.calls).toHaveLength(warmup === 'cache' ? 2 : 1)
        expect(failures).not.toHaveBeenCalled()
        expect(clock.pending()).toBe(0)
      })
    }
  }

  it('thinking warmup rethrows a tagged deadline without sending the main request', async () => {
    const clock = deadlineClock()
    const h = harness({
      config: { thinking_warmup: true },
      respond: async (_call, index) => {
        if (index === 0) throw new PreResponseTimeoutError()
        return okJson()
      },
    })
    Object.assign(h.deps, {
      wire: {
        ...h.deps.wire,
        prepare: (...args) => ({
          ...WIRE.prepare(...args),
          needsSignedThinkingWarmup: true,
          sessionId: 'tagged-deadline',
        }),
        buildThinkingWarmupBody: () => 'warmup',
      } satisfies RequestWire,
    })
    Object.assign(h.deps, { preResponseClock: clock })
    const response = await createRequestExecutor(h.deps).execute(
      STREAM_URL,
      CHAT_INIT(),
    )
    expect(response.status).toBe(412)
    expect(h.calls).toHaveLength(1)
  })

  for (const phase of ['admission', 'project', 'dispatch', 'warmup'] as const) {
    it(`cancel pre-response work without retry or timeout conversion (${phase})`, async () => {
      const clock = deadlineClock()
      const caller = new AbortController()
      const reason = new Error('caller stopped the request')
      const stall = async () => {
        caller.abort(reason)
        return new Promise<never>(() => {})
      }
      const h = harness({
        config: { thinking_warmup: phase === 'warmup' },
        respond: stall,
      })
      if (phase === 'admission')
        Object.assign(h.deps, { assertAdmission: stall })
      if (phase === 'project' && h.deps.credentials.domain === 'local')
        h.deps.credentials.ensureProject = stall
      if (phase === 'warmup')
        Object.assign(h.deps, {
          wire: {
            ...h.deps.wire,
            prepare: (...args) => ({
              ...WIRE.prepare(...args),
              needsSignedThinkingWarmup: true,
              sessionId: 'cancel-warmup',
            }),
            buildThinkingWarmupBody: () => 'warmup',
          } satisfies RequestWire,
        })
      Object.assign(h.deps, { preResponseClock: clock })
      const executor = createRequestExecutor(h.deps)
      await expect(
        executor.execute(STREAM_URL, CHAT_INIT(caller.signal)),
      ).rejects.toThrow(reason.message)
      clock.advance(PRE_RESPONSE_DEADLINE_MS)
      expect(h.calls).toHaveLength(
        phase === 'dispatch' || phase === 'warmup' ? 1 : 0,
      )
      expect(clock.pending()).toBe(0)
      await executor.dispose()
    })
  }

  it('Request signal and init override are extracted before the first await', async () => {
    const h = harness({ respond: async () => okJson() })
    const requestCaller = new AbortController()
    const reason = new Error('Request cancelled')
    requestCaller.abort(reason)
    const admission = mock(async () => {})
    Object.assign(h.deps, { assertAdmission: admission })
    const request = new Request(STREAM_URL, CHAT_INIT(requestCaller.signal))
    const executor = createRequestExecutor(h.deps)
    await expect(executor.execute(request)).rejects.toBe(reason)
    expect(admission).not.toHaveBeenCalled()
    const response = await executor.execute(request, {
      signal: new AbortController().signal,
    })
    expect(response.status).toBe(200)
    await response.text()
    await executor.dispose()
  })

  it('blocked-pool eligibility resets quota waiting but never replenishes the pre-response deadline', async () => {
    const clock = deadlineClock()
    let wall = FIXED_NOW
    const delays: number[] = []
    const h = harness({
      pool: makePool(2),
      config: {
        max_rate_limit_wait_seconds: (PRE_RESPONSE_DEADLINE_MS * 0.75) / 1000,
      },
      respond: async () => {
        wall += PRE_RESPONSE_DEADLINE_MS / 8
        clock.advance(PRE_RESPONSE_DEADLINE_MS / 8)
        throw new Error('attempt failed')
      },
    })
    Object.assign(h.deps, { preResponseClock: clock })
    const row = h.pool.getAccounts()[0]!
    spyOn(h.pool, 'requestSaveToDisk').mockImplementation(() => {})
    spyOn(h.pool, 'getCurrentOrNextForFamily').mockImplementation(() =>
      delays.length >= 2 && h.calls.length === 0 ? row : null,
    )
    spyOn(h.pool, 'getMinWaitTimeForFamily').mockReturnValue(
      PRE_RESPONSE_DEADLINE_MS / 4,
    )
    spyOn(h.pool, 'getMinSelectableWaitTimeForFamily').mockReturnValue(
      PRE_RESPONSE_DEADLINE_MS / 4,
    )
    const date = spyOn(Date, 'now').mockImplementation(() => wall)
    const real = globalThis.setTimeout
    const timer = spyOn(globalThis, 'setTimeout').mockImplementation(((
      callback: () => void,
      delay: number,
    ) => {
      const handle = real(() => {}, 2 ** 30)
      handle.unref()
      queueMicrotask(() => {
        clearTimeout(handle)
        delays.push(delay)
        wall += delay
        clock.advance(delay)
        callback()
      })
      return handle
    }) as typeof setTimeout)
    try {
      const response = await createRequestExecutor(h.deps).execute(
        STREAM_URL,
        CHAT_INIT(),
      )
      expect(await response.text()).toContain(PRE_RESPONSE_TIMEOUT_MESSAGE)
      expect(h.calls).toHaveLength(2)
      expect(delays).toEqual(Array(3).fill(PRE_RESPONSE_DEADLINE_MS / 4))
      expect(wall - FIXED_NOW).toBe(PRE_RESPONSE_DEADLINE_MS)
    } finally {
      timer.mockRestore()
      date.mockRestore()
    }
  })

  for (const quotaMs of [
    PRE_RESPONSE_DEADLINE_MS / 2,
    PRE_RESPONSE_DEADLINE_MS,
    PRE_RESPONSE_DEADLINE_MS * 2,
    0,
  ]) {
    it(`blocked-pool wait budget and pre-response deadline do not reset each other (quota ${quotaMs})`, async () => {
      const clock = deadlineClock()
      let wall = FIXED_NOW
      const h = harness({
        config: { max_rate_limit_wait_seconds: quotaMs / 1000 },
      })
      Object.assign(h.deps, { preResponseClock: clock })
      spyOn(h.pool, 'getCurrentOrNextForFamily').mockReturnValue(null)
      spyOn(h.pool, 'getMinWaitTimeForFamily').mockReturnValue(
        PRE_RESPONSE_DEADLINE_MS / 4,
      )
      spyOn(h.pool, 'getMinSelectableWaitTimeForFamily').mockReturnValue(
        PRE_RESPONSE_DEADLINE_MS / 4,
      )
      const date = spyOn(Date, 'now').mockImplementation(() => wall)
      const real = globalThis.setTimeout
      const delays: number[] = []
      const timer = spyOn(globalThis, 'setTimeout').mockImplementation(((
        callback: () => void,
        delay: number,
      ) => {
        const handle = real(() => {}, 2 ** 30)
        handle.unref()
        queueMicrotask(() => {
          clearTimeout(handle)
          delays.push(delay)
          wall += delay
          clock.advance(delay)
          callback()
        })
        return handle
      }) as typeof setTimeout)
      try {
        const response = await createRequestExecutor(h.deps).execute(
          STREAM_URL,
          CHAT_INIT(),
        )
        const text = await response.text()
        expect(response.status).toBe(412)
        expect(text.includes(PRE_RESPONSE_TIMEOUT_MESSAGE)).toBe(
          quotaMs === 0 || quotaMs > PRE_RESPONSE_DEADLINE_MS,
        )
        expect(wall - FIXED_NOW).toBe(
          quotaMs > 0
            ? Math.min(quotaMs, PRE_RESPONSE_DEADLINE_MS)
            : PRE_RESPONSE_DEADLINE_MS,
        )
        expect(
          delays.every((delay) => delay <= PRE_RESPONSE_DEADLINE_MS / 4),
        ).toBe(true)
        expect(h.calls).toHaveLength(0)
      } finally {
        timer.mockRestore()
        date.mockRestore()
      }
    })
  }
})

// =============================================================================
// Executor wait differential table
//
// One row per upstream 429/503 input shape. Each row asserts the reason and the
// wait the executor records for the rate-limited account
// (`markRateLimitedWithReason`), which is what `serverRetryMs` becomes. Every
// expected value was measured by running this same table against the v3.0.26
// executor before the shared retry-metadata resolver was introduced, so a row
// fails if sharing the resolver changes when or how long the executor waits.
// Rows marked with a `requestedChange` are the only ones allowed to differ.
// =============================================================================

interface ExecutorWaitRow {
  name: string
  status: number
  message: string
  details?: unknown[]
  headers?: Record<string, string>
  /** Set when the row takes the one-second first-attempt quick retry. */
  quickRetry?: true
  expectedMs: number
  expectedReason: string
  /** Set only where a reviewed change intentionally moves the wait off the v3.0.26 value. */
  requestedChange?: string
}

const executorWaitRows: ExecutorWaitRow[] = [
  {
    name: 'RetryInfo 0s',
    status: 429,
    message: 'Resource has been exhausted.',
    details: [
      { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '0s' },
    ],
    headers: { 'retry-after': '300' },
    expectedMs: 300_000,
    expectedReason: 'QUOTA_EXHAUSTED',
  },
  {
    name: 'metadata quotaResetDelay 0s',
    status: 429,
    message: 'Resource has been exhausted.',
    details: [{ metadata: { quotaResetDelay: '0s' } }],
    headers: { 'retry-after': '300' },
    expectedMs: 300_000,
    expectedReason: 'QUOTA_EXHAUSTED',
  },
  {
    name: 'metadata quotaResetDelay 0m0s',
    status: 429,
    message: 'Resource has been exhausted.',
    details: [
      {
        metadata: {
          quotaResetDelay: '0m0s',
          quotaResetTimeStamp: '2026-07-22T12:01:00Z',
        },
      },
    ],
    headers: { 'retry-after': '300' },
    expectedMs: 300_000,
    expectedReason: 'QUOTA_EXHAUSTED',
  },
  {
    name: 'metadata quotaResetDelay 0m',
    status: 429,
    message: 'Resource has been exhausted.',
    details: [{ metadata: { quotaResetDelay: '0m' } }],
    headers: { 'retry-after': '300' },
    expectedMs: 300_000,
    expectedReason: 'QUOTA_EXHAUSTED',
    requestedChange:
      'v3.0.26 summed no components for a unit-only "0m" and read a 0ms wait; the shared grammar rejects that inconsistency, so a unit-only zero now falls back to the header like every other zero total — the same rule already used by the zero-delay test above this table',
  },
  {
    name: 'RetryInfo bare 90',
    status: 429,
    message: 'Resource has been exhausted.',
    details: [
      { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '90' },
    ],
    headers: { 'retry-after': '300' },
    expectedMs: 90_000,
    expectedReason: 'QUOTA_EXHAUSTED',
  },
  {
    name: 'RetryInfo numeric 0',
    status: 429,
    message: 'Resource has been exhausted.',
    details: [
      {
        '@type': 'type.googleapis.com/google.rpc.RetryInfo',
        retryDelay: 0,
      },
    ],
    headers: { 'retry-after': '300' },
    expectedMs: 300_000,
    expectedReason: 'QUOTA_EXHAUSTED',
  },
  {
    name: 'RetryInfo numeric 90',
    status: 429,
    message: 'Resource has been exhausted.',
    details: [
      {
        '@type': 'type.googleapis.com/google.rpc.RetryInfo',
        retryDelay: 90,
      },
    ],
    headers: { 'retry-after': '300' },
    expectedMs: 90_000,
    expectedReason: 'QUOTA_EXHAUSTED',
  },
  {
    name: 'RetryInfo 1.5s',
    status: 429,
    message: 'Resource has been exhausted.',
    details: [
      {
        '@type': 'type.googleapis.com/google.rpc.RetryInfo',
        retryDelay: '1.5s',
      },
    ],
    headers: { 'retry-after': '300' },
    expectedMs: 1_500,
    expectedReason: 'QUOTA_EXHAUSTED',
  },
  {
    name: 'invalid first RetryInfo then valid 45s',
    status: 429,
    message: 'Individual quota reached.',
    details: [
      {
        '@type': 'type.googleapis.com/google.rpc.RetryInfo',
        retryDelay: 'invalid',
      },
      {
        '@type': 'type.googleapis.com/google.rpc.RetryInfo',
        retryDelay: '45s',
      },
    ],
    headers: { 'retry-after': '300' },
    expectedMs: 45_000,
    expectedReason: 'QUOTA_EXHAUSTED',
    requestedChange:
      'the first valid RetryInfo wins even when an earlier entry is invalid (v3.0.26 stopped at the invalid entry and used the 300s header)',
  },
  {
    name: 'metadata quotaResetDelay present',
    status: 429,
    message: 'Resource has been exhausted.',
    details: [
      {
        metadata: {
          quotaResetDelay: '4m',
          quotaResetTimeStamp: '2026-07-22T12:04:00Z',
        },
      },
    ],
    headers: { 'retry-after': '600' },
    expectedMs: 240_000,
    expectedReason: 'QUOTA_EXHAUSTED',
  },
  {
    name: 'metadata quotaResetTimeStamp without quotaResetDelay',
    status: 429,
    message: 'Resource has been exhausted.',
    details: [{ metadata: { quotaResetTimeStamp: '2026-07-22T12:04:00Z' } }],
    headers: { 'retry-after': '600' },
    expectedMs: 600_000,
    expectedReason: 'QUOTA_EXHAUSTED',
  },
  {
    name: 'message reset after 30s',
    status: 429,
    message: 'Individual quota reached. reset after 30s.',
    headers: { 'retry-after': '600' },
    expectedMs: 30_000,
    expectedReason: 'QUOTA_EXHAUSTED',
  },
  {
    name: 'message resets in 4h9m10s',
    status: 429,
    message:
      'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 4h9m10s.',
    headers: { 'retry-after': '600' },
    expectedMs: 14_950_000,
    expectedReason: 'QUOTA_EXHAUSTED',
  },
  {
    name: 'message 1m2h components out of order',
    status: 429,
    message: 'Individual quota reached. resets in 1m2h.',
    headers: { 'retry-after': '600' },
    expectedMs: 600_000,
    expectedReason: 'QUOTA_EXHAUSTED',
    requestedChange:
      'the duration grammar we asked for rejects an out-of-order clause, so the row falls through to the 600s header. v3.0.26 is not comparable here: its own body parser read "1m2h" as 2h1m, and the released compound grammar reads the same text as 7,260,000ms, so both are replaced by a rejection',
  },
  {
    name: 'message 1hgarbage partial token',
    status: 429,
    message: 'Individual quota reached. resets in 1hgarbage.',
    headers: { 'retry-after': '600' },
    expectedMs: 600_000,
    expectedReason: 'QUOTA_EXHAUSTED',
    requestedChange:
      'the grammar we asked for rejects a malformed clause instead of reading the hour prefix of "1hgarbage", so the row falls through to the 600s header; v3.0.26 waited 1h from that prefix',
  },
  {
    name: 'headers only retry-after 120',
    status: 429,
    quickRetry: true,
    message: 'Rate limit exceeded.',
    headers: { 'retry-after': '120' },
    expectedMs: 120_000,
    expectedReason: 'RATE_LIMIT_EXCEEDED',
  },
  {
    name: 'headers only retry-after 0',
    status: 429,
    quickRetry: true,
    message: 'Rate limit exceeded.',
    headers: { 'retry-after': '0' },
    expectedMs: 60_000,
    expectedReason: 'RATE_LIMIT_EXCEEDED',
  },
  {
    name: 'headers retry-after-ms 3000',
    status: 429,
    quickRetry: true,
    message: 'Rate limit exceeded.',
    headers: { 'retry-after-ms': '3000' },
    expectedMs: 3_000,
    expectedReason: 'RATE_LIMIT_EXCEEDED',
  },
  {
    name: 'headers retry-after-ms 0',
    status: 429,
    quickRetry: true,
    message: 'Rate limit exceeded.',
    headers: { 'retry-after-ms': '0' },
    expectedMs: 60_000,
    expectedReason: 'RATE_LIMIT_EXCEEDED',
  },
  {
    name: 'headers retry-after-ms 3000 over retry-after 90',
    status: 429,
    quickRetry: true,
    message: 'Rate limit exceeded.',
    headers: { 'retry-after': '90', 'retry-after-ms': '3000' },
    expectedMs: 3_000,
    expectedReason: 'RATE_LIMIT_EXCEEDED',
  },
  {
    name: '429 Rate limited with nothing usable',
    status: 429,
    quickRetry: true,
    message: 'Rate limited',
    expectedMs: 60_000,
    expectedReason: 'RATE_LIMIT_EXCEEDED',
  },
  {
    name: '503 with headers only',
    status: 503,
    quickRetry: true,
    message: 'Service unavailable',
    headers: { 'retry-after': '30' },
    expectedMs: 60_000,
    expectedReason: 'MODEL_CAPACITY_EXHAUSTED',
  },
]

describe('createRequestExecutor retry metadata differential table', () => {
  const url = NON_STREAM_URL

  for (const row of executorWaitRows) {
    it(`${row.status} ${row.name}`, async () => {
      const now = FIXED_NOW
      const date = spyOn(Date, 'now').mockImplementation(() => now)
      const h = harness({
        pool: makePool(2),
        config: {
          default_retry_after_seconds: 60,
          max_backoff_seconds: 120,
          max_rate_limit_wait_seconds: 1,
        },
        respond: async (_call, index) =>
          index === 0
            ? new Response(
                JSON.stringify({
                  error: {
                    code: row.status,
                    message: row.message,
                    details: [
                      { ...QUOTA_ERROR_INFO, reason: row.expectedReason },
                      ...(row.details ?? []),
                    ],
                  },
                }),
                {
                  status: row.status,
                  headers: {
                    'content-type': 'application/json',
                    ...(row.headers ?? {}),
                  },
                },
              )
            : okJson(),
      })
      const mark = spyOn(h.pool, 'markRateLimitedWithReason')
      const executor = createRequestExecutor(h.deps)
      try {
        const response = await executor.execute(url, CHAT_INIT())
        expect(response.status).toBe(200)
        if (row.quickRetry) {
          // No account mark: the row took the one-second first-attempt retry.
          expect(mark).not.toHaveBeenCalled()
        } else {
          expect(mark).toHaveBeenCalledTimes(1)
          // Arguments 4 and 5 are the rate-limit reason and the server retry
          // wait, the value the executor stores on the account.
          expect(mark.mock.calls[0]?.slice(3, 5)).toEqual([
            row.expectedReason,
            row.expectedMs,
          ])
        }
        await response.body?.cancel()
      } finally {
        await executor.dispose()
        mark.mockRestore()
        date.mockRestore()
      }
    })
  }

  it('a 400 whose message merely mentions quota keeps its own status and text', async () => {
    // The word "quota" alone is not a quota error: the executor must not read a
    // delay from such a body, and the transformer must not rewrite its text.
    const h = harness({
      pool: makePool(2),
      respond: async () =>
        new Response(
          JSON.stringify({
            error: {
              code: 400,
              message: 'Request rejected: API quota audit note for project',
            },
          }),
          {
            status: 400,
            headers: {
              'content-type': 'application/json',
              'retry-after': '600',
            },
          },
        ),
    })
    const executor = createRequestExecutor(h.deps)
    try {
      const response = await executor.execute(url, CHAT_INIT())
      expect(response.status).toBe(400)
      expect(h.calls).toHaveLength(1)
      await response.body?.cancel()
    } finally {
      await executor.dispose()
    }
  })
})

describe('createRequestExecutor quota reset text', () => {
  const model = 'antigravity-gemini-4-neon'
  const url = modelUrl(model, 'generateContent')
  const message =
    'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 4h9m10s.  [Debug Info] Requested Model: antigravity-gemini-4-neon'

  it('issue69 long refusal with positive quota takes the ladder and later sends a small request', async () => {
    let now = FIXED_NOW
    const date = spyOn(Date, 'now').mockImplementation(() => now)
    const h = harness({
      pool: makePool(2),
      respond: async (_call, index) =>
        index === 0
          ? new Response(
              JSON.stringify({
                error: {
                  code: 429,
                  status: 'RESOURCE_EXHAUSTED',
                  message: 'Individual quota reached. Quota resets in 65h.',
                  details: [
                    {
                      '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
                      reason: 'QUOTA_EXHAUSTED',
                    },
                  ],
                },
              }),
              { status: 429 },
            )
          : okJson(),
      config: { max_rate_limit_wait_seconds: 1 },
    })
    const first = h.pool.getAccounts()[0]!
    h.pool.updateQuotaCache(0, {
      gemini: { remainingFraction: 0.8, modelCount: 1 },
    })
    const executor = createRequestExecutor(h.deps)
    try {
      const response = await executor.execute(url, CHAT_INIT())
      expect(response.status).toBe(200)
      await response.text()
      expect(first.rateLimitResetTimes[`gemini:${model}`]).toBe(
        FIXED_NOW + 60_000,
      )
      h.pool.setAccountEnabled(1, false)
      now += 60_001
      const small = await executor.execute(url, CHAT_INIT())
      expect(small.status).toBe(200)
      await small.text()
      expect(h.calls).toHaveLength(3)
      expect(h.checkedGrants.at(-1)?.account).toBe(first)
    } finally {
      await executor.dispose()
      date.mockRestore()
    }
  })

  async function assertHold(
    text: string,
    expectedDelayMs: number,
    details?: unknown[],
    headers?: HeadersInit,
  ) {
    let now = FIXED_NOW
    const storedDelayMs = expectedDelayMs > 7_200_000 ? 60_000 : expectedDelayMs
    const date = spyOn(Date, 'now').mockImplementation(() => now)
    const h = harness({
      pool: makePool(2),
      config: {
        default_retry_after_seconds: 60,
        max_backoff_seconds: 2,
        max_rate_limit_wait_seconds: 1,
      },
      respond: async (_call, index) =>
        index === 0
          ? new Response(
              JSON.stringify({
                error: {
                  code: 429,
                  message: text,
                  status: 'RESOURCE_EXHAUSTED',
                  details: [QUOTA_ERROR_INFO, ...(details ?? [])],
                },
              }),
              { status: 429, headers },
            )
          : okJson(),
    })
    const mark = spyOn(h.pool, 'markRateLimitedWithReason')
    const executor = createRequestExecutor(h.deps)
    const first = h.pool.getAccounts()[0]!
    const second = h.pool.getAccounts()[1]!
    const selectFirst = (requestedModel = model) =>
      h.pool.getCurrentOrNextForFamily(
        'gemini',
        requestedModel,
        'sticky',
        false,
        100,
        600_000,
        undefined,
        new Set([second.index]),
      )
    try {
      const response = await executor.execute(url, CHAT_INIT())
      expect(response.status).toBe(200)
      await response.text()
      expect(h.calls).toHaveLength(2)
      expect(h.refreshedAccounts).toEqual([first, second])
      expect(mark).toHaveBeenCalledTimes(1)
      expect(mark).toHaveBeenCalledWith(
        first,
        'gemini',
        model,
        'QUOTA_EXHAUSTED',
        expectedDelayMs,
        h.deps.config.failure_ttl_seconds * 1000,
      )
      expect(first.rateLimitResetTimes).toEqual({
        [`gemini:${model}`]: FIXED_NOW + storedDelayMs,
      })
      expect(first.enabled).toBe(true)
      expect(selectFirst('antigravity-gemini-3.1-pro')).toBe(first)
      now = FIXED_NOW + storedDelayMs - 1
      expect(h.pool.isRateLimited(first, 'gemini', model)).toBe(true)
      expect(selectFirst()).toBeNull()
      expect(h.pool.getCurrentOrNextForFamily('gemini', model)).toBe(second)
      now = FIXED_NOW + storedDelayMs + 1
      expect(h.pool.isRateLimited(first, 'gemini', model)).toBe(false)
      expect(selectFirst()).toBe(first)
    } finally {
      await executor.dispose()
      mark.mockRestore()
      date.mockRestore()
    }
  }

  it('issue69 a newer positive reading unblocks the next engine send', async () => {
    let now = FIXED_NOW
    const date = spyOn(Date, 'now').mockImplementation(() => now)
    const h = harness({
      respond: async () => okJson(),
      config: { max_rate_limit_wait_seconds: 1 },
    })
    const row = h.pool.getAccounts()[0]!
    const wait = 65 * 60 * 60 * 1000
    h.pool.updateQuotaCache(0, {
      gemini: {
        modelCount: 1,
        remainingFraction: 0,
        resetTime: new Date(now + wait).toISOString(),
      },
    })
    h.pool.markRateLimitedWithReason(
      row,
      'gemini',
      model,
      'QUOTA_EXHAUSTED',
      wait,
    )
    const executor = createRequestExecutor(h.deps)
    try {
      const blocked = await executor.execute(url, CHAT_INIT())
      expect(blocked.status).toBe(412)
      await blocked.body?.cancel()
      expect(h.calls).toHaveLength(0)
      now += 1
      const resetTime = new Date(now + 65 * 60 * 60 * 1000).toISOString()
      h.pool.updateQuotaCache(0, {
        gemini: {
          remainingFraction: 1,
          modelCount: 1,
          resetTime,
          windows: [
            { window: '5h', remainingFraction: 1, resetTime },
            { window: 'weekly', remainingFraction: 1, resetTime },
          ],
        },
      })
      const response = await executor.execute(url, CHAT_INIT())
      expect(response.status).toBe(200)
      await response.text()
      expect(h.calls).toHaveLength(1)
    } finally {
      await executor.dispose()
      date.mockRestore()
    }
  })

  it('individual quota Resets in without empty evidence uses the failure ladder', async () => {
    await assertHold(message, 14_950_000)
  })

  it('reset after without empty evidence uses the failure ladder', async () => {
    await assertHold(
      'Individual quota reached. reset after 4h9m10s.',
      14_950_000,
    )
  })

  for (const phrase of ['reset in', 'resets in', 'ReSeTs In']) {
    it(`${phrase} recognizes compound decimal units and trailing punctuation`, async () => {
      await assertHold(
        `Individual quota reached. ${phrase} 1.5h2m3.5s.`,
        5_523_500,
      )
    })
  }

  it('RetryInfo takes precedence over metadata text and retry headers', async () => {
    await assertHold(
      message,
      120_000,
      [
        { metadata: { quotaResetDelay: '240s' } },
        {
          '@type': 'type.googleapis.com/google.rpc.RetryInfo',
          retryDelay: '120s',
        },
      ],
      { 'retry-after-ms': '360000' },
    )
  })

  it('quota reset metadata takes precedence over text and retry headers', async () => {
    await assertHold(
      message,
      240_000,
      [
        {
          '@type': 'type.googleapis.com/google.rpc.RetryInfo',
          retryDelay: 'invalid',
        },
        { metadata: { quotaResetDelay: '4m', quotaResetTimeStamp: 'later' } },
      ],
      { 'retry-after': '360' },
    )
  })

  it('reset text takes precedence over retry headers', async () => {
    await assertHold(message, 14_950_000, undefined, { 'retry-after': '360' })
  })

  for (const phrase of [
    'Individual quota reached.',
    'Individual quota reached. Resets in',
    'Individual quota reached. reset in soon.',
    'Individual quota reached. reset after ...',
    'Individual quota reached. retry in 4h9m10s.',
  ]) {
    it(`missing or invalid reset text retains the default: ${phrase}`, async () => {
      await assertHold(phrase, 60_000)
    })
  }

  it('missing reset duration retains retry-after-ms before retry-after', async () => {
    await assertHold(
      'Individual quota reached. Resets in soon.',
      180_000,
      undefined,
      {
        'retry-after-ms': '180000',
        'retry-after': '360',
      },
    )
  })

  it('missing reset duration retains retry-after before the default', async () => {
    await assertHold('Individual quota reached.', 360_000, undefined, {
      'retry-after': '360',
    })
  })

  it('parses spaced compound durations in message reset clause', async () => {
    await assertHold(
      'Individual quota reached. resets in 2h 55m 14s.',
      10_514_000,
    )
  })

  it('parses days and hours in message reset clause', async () => {
    await assertHold('Individual quota reached. resets in 1d 2h.', 93_600_000)
  })

  it('parses reset after clause with milliseconds', async () => {
    await assertHold('Individual quota reached. reset after 3s250ms.', 3_250)
  })

  it('rejects partial and out-of-order durations and falls back to default', async () => {
    await assertHold('Individual quota reached. resets in 1m2h.', 60_000)
    await assertHold('Individual quota reached. resets in 1hgarbage.', 60_000)
  })

  it('invalid first RetryInfo does not hide later valid RetryInfo', async () => {
    await assertHold(
      'Individual quota reached.',
      45_000,
      [
        {
          '@type': 'type.googleapis.com/google.rpc.RetryInfo',
          retryDelay: 'invalid',
        },
        {
          '@type': 'type.googleapis.com/google.rpc.RetryInfo',
          retryDelay: '45s',
        },
      ],
      { 'retry-after': '300' },
    )
  })

  it('an upstream zero delay falls back to the configured default retry, not an immediate retry', async () => {
    // v3.0.26 never read a zero body duration as a wait, and the executor keeps
    // that: the zero RetryInfo is skipped and the 300s header applies instead of
    // retrying the account immediately. Only the bridge and transformer forward
    // a zero (local) wait.
    const now = FIXED_NOW
    const date = spyOn(Date, 'now').mockImplementation(() => now)
    const h = harness({
      pool: makePool(2),
      config: {
        default_retry_after_seconds: 60,
        max_backoff_seconds: 2,
        max_rate_limit_wait_seconds: 1,
      },
      respond: async (_call, index) =>
        index === 0
          ? new Response(
              JSON.stringify({
                error: {
                  code: 429,
                  message: 'Individual quota reached.',
                  status: 'RESOURCE_EXHAUSTED',
                  details: [
                    QUOTA_ERROR_INFO,
                    {
                      '@type': 'type.googleapis.com/google.rpc.RetryInfo',
                      retryDelay: '0s',
                    },
                  ],
                },
              }),
              { status: 429, headers: { 'retry-after': '300' } },
            )
          : okJson(),
    })
    const mark = spyOn(h.pool, 'markRateLimitedWithReason')
    const executor = createRequestExecutor(h.deps)
    try {
      const response = await executor.execute(url, CHAT_INIT())
      expect(response.status).toBe(200)
      expect(mark).toHaveBeenCalledTimes(1)
      // Arguments 4 and 5 are the rate-limit reason and the stored wait: the
      // header from the same response is used once the body delay is skipped.
      expect(mark.mock.calls[0]?.slice(3, 5)).toEqual([
        'QUOTA_EXHAUSTED',
        300_000,
      ])
    } finally {
      await executor.dispose()
      mark.mockRestore()
      date.mockRestore()
    }
  })

  for (const [spelling, rawDelay] of [
    ['0s', '0s'],
    ['0m0s', '0m0s'],
    ['0 (unitless)', '0'],
  ] as const) {
    it(`an upstream ${spelling} quotaResetDelay waits the default 60s`, async () => {
      await assertHold('Individual quota reached.', 60_000, [
        {
          metadata: {
            quotaResetDelay: rawDelay,
            quotaResetTimeStamp: '2026-07-22T12:01:00Z',
          },
        },
      ])
    })
  }

  it('supports explicit bare seconds in metadata for backwards compatibility', async () => {
    await assertHold(
      'Individual quota reached.',
      240_000,
      [{ metadata: { quotaResetDelay: '240' } }],
      { 'retry-after': '300' },
    )
  })

  it('accepts valid RFC HTTP dates and rejects impossible dates and weekday mismatches', async () => {
    const validFuture = new Date(FIXED_NOW + 30_000).toUTCString()
    await assertHold('Individual quota reached.', 30_000, undefined, {
      'retry-after': validFuture,
    })

    // Impossible date falls back to default 60s
    await assertHold('Individual quota reached.', 60_000, undefined, {
      'retry-after': 'Sun, 31 Feb 2028 12:00:00 GMT',
    })

    // Weekday mismatch falls back to default 60s
    await assertHold('Individual quota reached.', 60_000, undefined, {
      'retry-after': 'Mon, 01 Nov 2026 12:00:00 GMT',
    })
  })

  for (const [shape, bodyFactory] of [
    ['object', (content: any) => content],
    ['array', (content: any) => [content]],
  ] as const) {
    it(`parses error reason and delay identically for ${shape} envelope`, async () => {
      const now = FIXED_NOW
      const date = spyOn(Date, 'now').mockImplementation(() => now)
      const h = harness({
        pool: makePool(2),
        config: {
          switch_on_first_rate_limit: true,
          default_retry_after_seconds: 60,
          max_backoff_seconds: 2,
          max_rate_limit_wait_seconds: 1,
        },
        respond: async (_call, index) =>
          index === 0
            ? new Response(
                JSON.stringify(
                  bodyFactory({
                    error: {
                      code: 429,
                      message: 'Quota exceeded. resets in 45s.',
                      status: 'RESOURCE_EXHAUSTED',
                      details: [
                        {
                          '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
                          reason: 'RATE_LIMIT_EXCEEDED',
                        },
                        {
                          '@type': 'type.googleapis.com/google.rpc.RetryInfo',
                          retryDelay: '30s',
                        },
                      ],
                    },
                  }),
                ),
                { status: 429, headers: { 'retry-after': '60' } },
              )
            : okJson(),
      })
      const mark = spyOn(h.pool, 'markRateLimitedWithReason')
      const executor = createRequestExecutor(h.deps)
      try {
        const response = await executor.execute(url, CHAT_INIT())
        expect(response.status).toBe(200)
        expect(mark).toHaveBeenCalledTimes(1)
        expect(mark).toHaveBeenCalledWith(
          expect.anything(),
          'gemini',
          model,
          'RATE_LIMIT_EXCEEDED',
          30_000, // RetryInfo (30s) overrides message (45s), headers (60s), and default (60s)
          expect.anything(),
        )
      } finally {
        await executor.dispose()
        mark.mockRestore()
        date.mockRestore()
      }
    })
  }

  it('scans and extracts later valid metadata in array wrapper', async () => {
    const now = FIXED_NOW
    const date = spyOn(Date, 'now').mockImplementation(() => now)
    const h = harness({
      pool: makePool(2),
      config: {
        default_retry_after_seconds: 60,
        max_backoff_seconds: 2,
        max_rate_limit_wait_seconds: 1,
      },
      respond: async (_call, index) =>
        index === 0
          ? new Response(
              JSON.stringify([
                {
                  error: {
                    code: 429,
                    message: 'Quota exceeded.',
                    status: 'RESOURCE_EXHAUSTED',
                    details: [
                      QUOTA_ERROR_INFO,
                      { metadata: { quotaResetDelay: 'invalid' } },
                      {
                        metadata: {
                          quotaResetDelay: '4m',
                          quotaResetTimeStamp: '2026-11-01T12:00:00Z',
                        },
                      },
                    ],
                  },
                },
              ]),
              { status: 429, headers: { 'retry-after': '600' } },
            )
          : okJson(),
    })
    const mark = spyOn(h.pool, 'markRateLimitedWithReason')
    const executor = createRequestExecutor(h.deps)
    try {
      const response = await executor.execute(url, CHAT_INIT())
      expect(response.status).toBe(200)
      expect(mark).toHaveBeenCalledTimes(1)
      expect(mark).toHaveBeenCalledWith(
        expect.anything(),
        'gemini',
        model,
        'QUOTA_EXHAUSTED',
        240_000, // 4m = 240,000ms
        expect.anything(),
      )
    } finally {
      await executor.dispose()
      mark.mockRestore()
      date.mockRestore()
    }
  })

  it('skips invalid numeric 1e308 RetryInfo and marks account with later valid 15s RetryInfo, agreeing with forwarded headers', async () => {
    const now = FIXED_NOW
    const date = spyOn(Date, 'now').mockImplementation(() => now)
    const h = harness({
      pool: makePool(1),
      config: {
        switch_on_first_rate_limit: true,
      },
      respond: async () =>
        new Response(
          JSON.stringify({
            error: {
              code: 429,
              message: 'Individual quota reached.',
              status: 'RESOURCE_EXHAUSTED',
              details: [
                QUOTA_ERROR_INFO,
                {
                  '@type': 'type.googleapis.com/google.rpc.RetryInfo',
                  retryDelay: 1e308,
                },
                {
                  '@type': 'type.googleapis.com/google.rpc.RetryInfo',
                  retryDelay: '15s',
                },
              ],
            },
          }),
          { status: 429, headers: { 'content-type': 'application/json' } },
        ),
    })
    const mark = spyOn(h.pool, 'markRateLimitedWithReason')
    const executor = createRequestExecutor(h.deps)
    try {
      const response = await executor.execute(url, CHAT_INIT())
      expect(response.status).toBe(429)
      expect(mark).toHaveBeenCalledTimes(1)
      expect(mark).toHaveBeenCalledWith(
        expect.anything(),
        'gemini',
        model,
        'QUOTA_EXHAUSTED',
        15_000,
        expect.anything(),
      )
      expect(response.headers.get('retry-after')).toBe('15')
      expect(response.headers.get('retry-after-ms')).toBe('15000')
    } finally {
      await executor.dispose()
      mark.mockRestore()
      date.mockRestore()
    }
  })

  it('skips invalid numeric 1e308 RetryInfo to details metadata.quotaResetDelay 30s over conflicting message, ordinary body fields, and headers', async () => {
    const now = FIXED_NOW
    const date = spyOn(Date, 'now').mockImplementation(() => now)
    const h = harness({
      pool: makePool(1),
      config: {
        switch_on_first_rate_limit: true,
      },
      respond: async () =>
        new Response(
          JSON.stringify({
            error: {
              code: 429,
              message: 'Individual quota reached. Resets in 50s.',
              status: 'RESOURCE_EXHAUSTED',
              retryAfterMs: 999999,
              resetAfterMs: 888888,
              retryAfterSeconds: 777777,
              details: [
                QUOTA_ERROR_INFO,
                {
                  '@type': 'type.googleapis.com/google.rpc.RetryInfo',
                  retryDelay: 1e308,
                },
                {
                  metadata: {
                    quotaResetDelay: '30s',
                  },
                },
              ],
            },
          }),
          {
            status: 429,
            headers: {
              'content-type': 'application/json',
              'Retry-After': '90',
            },
          },
        ),
    })
    const mark = spyOn(h.pool, 'markRateLimitedWithReason')
    const executor = createRequestExecutor(h.deps)
    try {
      const response = await executor.execute(url, CHAT_INIT())
      expect(response.status).toBe(429)
      expect(mark).toHaveBeenCalledTimes(1)
      expect(mark).toHaveBeenCalledWith(
        expect.anything(),
        'gemini',
        model,
        'QUOTA_EXHAUSTED',
        30_000,
        expect.anything(),
      )
      expect(response.headers.get('retry-after')).toBe('30')
      expect(response.headers.get('retry-after-ms')).toBe('30000')
    } finally {
      await executor.dispose()
      mark.mockRestore()
      date.mockRestore()
    }
  })

  it('falls back to message reset duration text when only invalid numeric RetryInfo is present', async () => {
    const now = FIXED_NOW
    const date = spyOn(Date, 'now').mockImplementation(() => now)
    const h = harness({
      pool: makePool(1),
      config: {
        switch_on_first_rate_limit: true,
      },
      respond: async () =>
        new Response(
          JSON.stringify({
            error: {
              code: 429,
              message: 'Individual quota reached. Resets in 25s.',
              status: 'RESOURCE_EXHAUSTED',
              details: [
                QUOTA_ERROR_INFO,
                {
                  '@type': 'type.googleapis.com/google.rpc.RetryInfo',
                  retryDelay: 1e308,
                },
              ],
            },
          }),
          { status: 429, headers: { 'content-type': 'application/json' } },
        ),
    })
    const mark = spyOn(h.pool, 'markRateLimitedWithReason')
    const executor = createRequestExecutor(h.deps)
    try {
      const response = await executor.execute(url, CHAT_INIT())
      expect(response.status).toBe(429)
      expect(mark).toHaveBeenCalledTimes(1)
      expect(mark).toHaveBeenCalledWith(
        expect.anything(),
        'gemini',
        model,
        'QUOTA_EXHAUSTED',
        25_000,
        expect.anything(),
      )
      expect(response.headers.get('retry-after')).toBe('25')
      expect(response.headers.get('retry-after-ms')).toBe('25000')
    } finally {
      await executor.dispose()
      mark.mockRestore()
      date.mockRestore()
    }
  })

  it('falls back to upstream HTTP header when only invalid numeric RetryInfo is present without message reset duration', async () => {
    const now = FIXED_NOW
    const date = spyOn(Date, 'now').mockImplementation(() => now)
    const h = harness({
      pool: makePool(1),
      config: {
        switch_on_first_rate_limit: true,
      },
      respond: async () =>
        new Response(
          JSON.stringify({
            error: {
              code: 429,
              message: 'Individual quota reached.',
              status: 'RESOURCE_EXHAUSTED',
              details: [
                QUOTA_ERROR_INFO,
                {
                  '@type': 'type.googleapis.com/google.rpc.RetryInfo',
                  retryDelay: 1e308,
                },
              ],
            },
          }),
          {
            status: 429,
            headers: {
              'content-type': 'application/json',
              'Retry-After': '45',
            },
          },
        ),
    })
    const mark = spyOn(h.pool, 'markRateLimitedWithReason')
    const executor = createRequestExecutor(h.deps)
    try {
      const response = await executor.execute(url, CHAT_INIT())
      expect(response.status).toBe(429)
      expect(mark).toHaveBeenCalledTimes(1)
      expect(mark).toHaveBeenCalledWith(
        expect.anything(),
        'gemini',
        model,
        'QUOTA_EXHAUSTED',
        45_000,
        expect.anything(),
      )
      expect(response.headers.get('retry-after')).toBe('45')
      expect(response.headers.get('retry-after-ms')).toBe('45000')
    } finally {
      await executor.dispose()
      mark.mockRestore()
      date.mockRestore()
    }
  })

  it('skips unsafe numeric RetryInfo exceeding safe integer ms and preserves numeric 0ms vs 0.0004s rounded to min 1ms', async () => {
    const now = FIXED_NOW
    const date = spyOn(Date, 'now').mockImplementation(() => now)

    // Unsafe numeric (> MAX_SAFE_INTEGER ms) skipped, falls back to message duration 10s
    const hUnsafe = harness({
      pool: makePool(1),
      config: { switch_on_first_rate_limit: true },
      respond: async () =>
        new Response(
          JSON.stringify({
            error: {
              code: 429,
              message: 'Individual quota reached. Resets in 10s.',
              status: 'RESOURCE_EXHAUSTED',
              details: [
                QUOTA_ERROR_INFO,
                {
                  '@type': 'type.googleapis.com/google.rpc.RetryInfo',
                  retryDelay: 9007199254740992, // > Number.MAX_SAFE_INTEGER
                },
              ],
            },
          }),
          { status: 429, headers: { 'content-type': 'application/json' } },
        ),
    })
    const markUnsafe = spyOn(hUnsafe.pool, 'markRateLimitedWithReason')
    const execUnsafe = createRequestExecutor(hUnsafe.deps)
    try {
      const resp = await execUnsafe.execute(url, CHAT_INIT())
      expect(resp.status).toBe(429)
      expect(markUnsafe).toHaveBeenCalledWith(
        expect.anything(),
        'gemini',
        model,
        'QUOTA_EXHAUSTED',
        10_000,
        expect.anything(),
      )
      expect(resp.headers.get('retry-after')).toBe('10')
      expect(resp.headers.get('retry-after-ms')).toBe('10000')
    } finally {
      await execUnsafe.dispose()
      markUnsafe.mockRestore()
    }

    // Numeric 0 skipped for the executor, so the header applies
    const hZero = harness({
      pool: makePool(1),
      config: { switch_on_first_rate_limit: true },
      respond: async () =>
        new Response(
          JSON.stringify({
            error: {
              code: 429,
              message: 'Individual quota reached.',
              status: 'RESOURCE_EXHAUSTED',
              details: [
                QUOTA_ERROR_INFO,
                {
                  '@type': 'type.googleapis.com/google.rpc.RetryInfo',
                  retryDelay: 0,
                },
              ],
            },
          }),
          {
            status: 429,
            headers: {
              'content-type': 'application/json',
              'retry-after': '120',
            },
          },
        ),
    })
    const markZero = spyOn(hZero.pool, 'markRateLimitedWithReason')
    const execZero = createRequestExecutor(hZero.deps)
    try {
      const resp = await execZero.execute(url, CHAT_INIT())
      expect(resp.status).toBe(429)
      // A zero delay is not a wait the executor can act on: the account is
      // marked with the response's own header value, as for a text '0s'.
      expect(markZero).toHaveBeenCalledWith(
        expect.anything(),
        'gemini',
        model,
        'QUOTA_EXHAUSTED',
        120_000,
        expect.anything(),
      )
      expect(resp.headers.get('retry-after')).toBe('120')
      expect(resp.headers.get('retry-after-ms')).toBe('120000')
    } finally {
      await execZero.dispose()
      markZero.mockRestore()
    }

    // Positive sub-millisecond delay (0.0004s) rounds to minimum 1ms
    const hSubMs = harness({
      pool: makePool(1),
      config: { switch_on_first_rate_limit: true },
      respond: async () =>
        new Response(
          JSON.stringify({
            error: {
              code: 429,
              message: 'Individual quota reached.',
              status: 'RESOURCE_EXHAUSTED',
              details: [
                QUOTA_ERROR_INFO,
                {
                  '@type': 'type.googleapis.com/google.rpc.RetryInfo',
                  retryDelay: 0.0004,
                },
              ],
            },
          }),
          { status: 429, headers: { 'content-type': 'application/json' } },
        ),
    })
    const markSubMs = spyOn(hSubMs.pool, 'markRateLimitedWithReason')
    const execSubMs = createRequestExecutor(hSubMs.deps)
    try {
      const resp = await execSubMs.execute(url, CHAT_INIT())
      expect(resp.status).toBe(429)
      expect(markSubMs).toHaveBeenCalledWith(
        expect.anything(),
        'gemini',
        model,
        'QUOTA_EXHAUSTED',
        1,
        expect.anything(),
      )
      expect(resp.headers.get('retry-after')).toBe('1')
      expect(resp.headers.get('retry-after-ms')).toBe('1')
    } finally {
      await execSubMs.dispose()
      markSubMs.mockRestore()
    }

    // High-precision string duration forwarding and account marked delay agree
    const hHighPrec = harness({
      pool: makePool(1),
      config: { switch_on_first_rate_limit: true },
      respond: async () =>
        new Response(
          JSON.stringify({
            error: {
              code: 429,
              message: 'Individual quota reached.',
              status: 'RESOURCE_EXHAUSTED',
              details: [
                QUOTA_ERROR_INFO,
                {
                  '@type': 'type.googleapis.com/google.rpc.RetryInfo',
                  retryDelay: '2.5s',
                },
              ],
            },
          }),
          { status: 429, headers: { 'content-type': 'application/json' } },
        ),
    })
    const markHighPrec = spyOn(hHighPrec.pool, 'markRateLimitedWithReason')
    const execHighPrec = createRequestExecutor(hHighPrec.deps)
    try {
      const resp = await execHighPrec.execute(url, CHAT_INIT())
      expect(resp.status).toBe(429)
      expect(markHighPrec).toHaveBeenCalledWith(
        expect.anything(),
        'gemini',
        model,
        'QUOTA_EXHAUSTED',
        2500,
        expect.anything(),
      )
      expect(resp.headers.get('retry-after')).toBe('3')
      expect(resp.headers.get('retry-after-ms')).toBe('2500')
    } finally {
      await execHighPrec.dispose()
      markHighPrec.mockRestore()
      date.mockRestore()
    }
  })

  it('ignores ordinary Google body retryAfterMs/resetAfterMs/retryAfterSeconds and enforces canonical precedence', async () => {
    const now = FIXED_NOW
    const date = spyOn(Date, 'now').mockImplementation(() => now)

    // Precedence 1: RetryInfo (25s) wins over message, headers, and ignores ordinary body fields
    const hRetryInfo = harness({
      pool: makePool(1),
      config: { switch_on_first_rate_limit: true },
      respond: async () =>
        new Response(
          JSON.stringify({
            error: {
              code: 429,
              message: 'Individual quota reached. Resets in 50s.',
              status: 'RESOURCE_EXHAUSTED',
              retryAfterMs: 999999,
              resetAfterMs: 888888,
              retryAfterSeconds: 777777,
              details: [
                QUOTA_ERROR_INFO,
                {
                  '@type': 'type.googleapis.com/google.rpc.RetryInfo',
                  retryDelay: '25s',
                },
              ],
            },
          }),
          {
            status: 429,
            headers: {
              'content-type': 'application/json',
              'Retry-After': '90',
            },
          },
        ),
    })
    const markRetryInfo = spyOn(hRetryInfo.pool, 'markRateLimitedWithReason')
    const execRetryInfo = createRequestExecutor(hRetryInfo.deps)
    try {
      const resp = await execRetryInfo.execute(url, CHAT_INIT())
      expect(resp.status).toBe(429)
      expect(markRetryInfo).toHaveBeenCalledWith(
        expect.anything(),
        'gemini',
        model,
        'QUOTA_EXHAUSTED',
        25_000,
        expect.anything(),
      )
      expect(resp.headers.get('retry-after')).toBe('25')
      expect(resp.headers.get('retry-after-ms')).toBe('25000')
    } finally {
      await execRetryInfo.dispose()
      markRetryInfo.mockRestore()
    }

    // Precedence 2: Message reset duration (20s) wins over headers, and ignores ordinary body fields
    const hMessage = harness({
      pool: makePool(1),
      config: { switch_on_first_rate_limit: true },
      respond: async () =>
        new Response(
          JSON.stringify({
            error: {
              code: 429,
              message: 'Individual quota reached. Resets in 20s.',
              status: 'RESOURCE_EXHAUSTED',
              retryAfterMs: 999999,
              resetAfterMs: 888888,
              retryAfterSeconds: 777777,
              details: [QUOTA_ERROR_INFO],
            },
          }),
          {
            status: 429,
            headers: {
              'content-type': 'application/json',
              'Retry-After': '90',
            },
          },
        ),
    })
    const markMessage = spyOn(hMessage.pool, 'markRateLimitedWithReason')
    const execMessage = createRequestExecutor(hMessage.deps)
    try {
      const resp = await execMessage.execute(url, CHAT_INIT())
      expect(resp.status).toBe(429)
      expect(markMessage).toHaveBeenCalledWith(
        expect.anything(),
        'gemini',
        model,
        'QUOTA_EXHAUSTED',
        20_000,
        expect.anything(),
      )
      expect(resp.headers.get('retry-after')).toBe('20')
      expect(resp.headers.get('retry-after-ms')).toBe('20000')
    } finally {
      await execMessage.dispose()
      markMessage.mockRestore()
    }

    // Precedence 3: HTTP headers (45s) win when no RetryInfo or message reset text, ignoring body fields
    const hHeader = harness({
      pool: makePool(1),
      config: { switch_on_first_rate_limit: true },
      respond: async () =>
        new Response(
          JSON.stringify({
            error: {
              code: 429,
              message: 'Individual quota reached.',
              status: 'RESOURCE_EXHAUSTED',
              retryAfterMs: 999999,
              resetAfterMs: 888888,
              retryAfterSeconds: 777777,
              details: [QUOTA_ERROR_INFO],
            },
          }),
          {
            status: 429,
            headers: {
              'content-type': 'application/json',
              'Retry-After': '45',
            },
          },
        ),
    })
    const markHeader = spyOn(hHeader.pool, 'markRateLimitedWithReason')
    const execHeader = createRequestExecutor(hHeader.deps)
    try {
      const resp = await execHeader.execute(url, CHAT_INIT())
      expect(resp.status).toBe(429)
      expect(markHeader).toHaveBeenCalledWith(
        expect.anything(),
        'gemini',
        model,
        'QUOTA_EXHAUSTED',
        45_000,
        expect.anything(),
      )
      expect(resp.headers.get('retry-after')).toBe('45')
      expect(resp.headers.get('retry-after-ms')).toBe('45000')
    } finally {
      await execHeader.dispose()
      markHeader.mockRestore()
      date.mockRestore()
    }
  })

  it('a long individual quota reset does not extend the caller wait budget', async () => {
    let now = FIXED_NOW
    const date = spyOn(Date, 'now').mockImplementation(() => now)
    const clock = deadlineClock()
    const h = harness({
      config: {
        max_rate_limit_wait_seconds: 2,
        max_backoff_seconds: 2,
      },
      respond: async () =>
        new Response(
          JSON.stringify({
            error: {
              code: 429,
              message,
              status: 'RESOURCE_EXHAUSTED',
              details: [QUOTA_ERROR_INFO],
            },
          }),
          { status: 429 },
        ),
    })
    Object.assign(h.deps, { preResponseClock: clock })
    const save = spyOn(h.pool, 'requestSaveToDisk').mockImplementation(() => {})
    const delays: number[] = []
    const realTimeout = globalThis.setTimeout
    const timer = spyOn(globalThis, 'setTimeout').mockImplementation(((
      callback: () => void,
      delay: number,
    ) => {
      const handle = realTimeout(() => {}, 2 ** 30)
      handle.unref()
      queueMicrotask(() => {
        clearTimeout(handle)
        delays.push(delay)
        now += delay
        clock.advance(delay)
        callback()
      })
      return handle
    }) as typeof setTimeout)
    const executor = createRequestExecutor(h.deps)
    try {
      const response = await executor.execute(url, CHAT_INIT())
      expect(response.status).toBe(429)
      await response.text()
      const blocked = await executor.execute(url, CHAT_INIT())
      expect(blocked.status).toBe(412)
      expect(await blocked.json()).toMatchObject({ error: { code: 412 } })
      expect(h.calls).toHaveLength(1)
      expect(now - FIXED_NOW).toBeLessThanOrEqual(2_000)
      expect(delays).toEqual([1_000])
    } finally {
      await executor.dispose()
      timer.mockRestore()
      save.mockRestore()
      date.mockRestore()
    }
  })
})

describe('createRequestExecutor cumulative no-account wait budget', () => {
  function blockedHarness(
    kind: 'rate' | 'soft' | 'mixed',
    options: {
      unlimited?: boolean
      cancel?: AbortController
      resetAfterSend?: boolean
    } = {},
  ) {
    let now = FIXED_NOW
    const delays: number[] = []
    const h = harness({
      pool: makePool(options.resetAfterSend ? 2 : 1),
      config: { max_rate_limit_wait_seconds: options.unlimited ? 0 : 1 },
      respond: async (_call, index) =>
        options.resetAfterSend && index === 0
          ? new Response('account is ineligible', { status: 403 })
          : okJson(),
    })
    h.deps.classifyAccessError = () => ({
      accountIneligible: true,
      validationRequired: false,
    })
    const dateSpy = spyOn(Date, 'now').mockImplementation(() => now)
    const clock = deadlineClock()
    Object.assign(h.deps, { preResponseClock: clock })
    const realTimeout = globalThis.setTimeout
    const timerSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((
      callback: () => void,
      delay: number,
    ) => {
      const handle = realTimeout(() => {}, 2 ** 30)
      handle.unref()
      // Run the sleep only after its abort listener has been installed.
      queueMicrotask(() => {
        clearTimeout(handle)
        delays.push(delay)
        if (options.cancel) {
          options.cancel.abort(
            new Error('cancelled while all accounts blocked'),
          )
          return
        }
        now += delay
        clock.advance(delay)
        callback()
      })
      return handle
    }) as typeof setTimeout)
    const select = h.pool.getCurrentOrNextForFamily.bind(h.pool)
    // Release on the base implementation too, so a broken budget fails an
    // assertion rather than leaving an unbounded fake-clock loop running.
    const selectionSpy = spyOn(
      h.pool,
      'getCurrentOrNextForFamily',
    ).mockImplementation((...args) => {
      const releaseAt =
        options.resetAfterSend && h.calls.length === 0 ? 800 : 1_600
      return now - FIXED_NOW >= releaseAt ? select(...args) : null
    })
    const quotaSpy = spyOn(
      h.pool,
      'areAllAccountsOverSoftQuota',
    ).mockImplementation(
      () => kind === 'soft' || (kind === 'mixed' && delays.length % 2 === 1),
    )
    const rateSpy = spyOn(h.pool, 'getMinWaitTimeForFamily').mockReturnValue(
      400,
    )
    const softSpy = spyOn(h.pool, 'getMinWaitTimeForSoftQuota').mockReturnValue(
      400,
    )
    const selectableSpy = spyOn(
      h.pool,
      'getMinSelectableWaitTimeForFamily',
    ).mockReturnValue(400)
    const saveSpy = spyOn(h.pool, 'requestSaveToDisk').mockImplementation(
      () => {},
    )
    return {
      ...h,
      delays,
      elapsed: () => now - FIXED_NOW,
      restore() {
        for (const spy of [
          dateSpy,
          timerSpy,
          selectionSpy,
          quotaSpy,
          rateSpy,
          softSpy,
          selectableSpy,
          saveSpy,
        ])
          spy.mockRestore()
      },
    }
  }

  it('resets the budget when an eligible account is dispatched before another blocked period', async () => {
    const h = blockedHarness('mixed', { resetAfterSend: true })
    const executor = createRequestExecutor(h.deps)
    try {
      const response = await executor.execute(NON_STREAM_URL, CHAT_INIT())
      expect(response.status).toBe(200)
      expect(h.elapsed()).toBe(1_600)
      expect(h.delays).toEqual([400, 400, 400, 400])
      expect(h.calls).toHaveLength(2)
      expect(new Headers(h.calls[0]?.init?.headers).get('authorization')).toBe(
        'Bearer access-fresh',
      )
      expect(h.pool.getAccounts()[0]?.enabled).toBe(false)
    } finally {
      await executor.dispose()
      h.restore()
    }
  })

  for (const kind of ['rate', 'soft', 'mixed'] as const) {
    it(`bounds repeated short ${kind} waits by one cumulative budget`, async () => {
      const h = blockedHarness(kind)
      const executor = createRequestExecutor(h.deps)
      try {
        const response = await executor.execute(NON_STREAM_URL, CHAT_INIT())
        expect(response.status).toBe(412)
        expect(h.elapsed()).toBe(1_000)
        expect(h.delays).toEqual([400, 400, 200])
        expect(h.calls).toHaveLength(0)
        expect(response.headers.get('content-type')).toBe('application/json')
        expect(response.headers.get('retry-after')).toBe('1')
        expect(await response.json()).toEqual({
          error: {
            code: 412,
            status: 'FAILED_PRECONDITION',
            message:
              kind === 'soft' || kind === 'mixed'
                ? 'Antigravity account pool is blocked by quota protection. Add accounts, wait for quota reset, or turn off soft quota protection with `"soft_quota_threshold_percent": 100` in antigravity-auth.jsonc. Quota resets in 1s.'
                : 'Antigravity account pool has no account available within the configured wait limit. Add accounts with `opencode auth login` or wait for quota reset. Quota resets in 1s.',
          },
        })
      } finally {
        await executor.dispose()
        h.restore()
      }
    })
  }

  for (const kind of ['rate', 'soft', 'mixed'] as const) {
    it(`keeps zero as unlimited for ${kind} waits and sends once eligible`, async () => {
      const h = blockedHarness(kind, { unlimited: true })
      const executor = createRequestExecutor(h.deps)
      try {
        const response = await executor.execute(NON_STREAM_URL, CHAT_INIT())
        expect(response.status).toBe(200)
        expect(h.elapsed()).toBe(1_600)
        expect(h.delays).toEqual([400, 400, 400, 400])
        expect(h.calls).toHaveLength(1)
      } finally {
        await executor.dispose()
        h.restore()
      }
    })
  }

  for (const kind of ['rate', 'soft'] as const) {
    it(`cancels a ${kind} no-account wait without advancing the clock or sending`, async () => {
      const caller = new AbortController()
      const h = blockedHarness(kind, { cancel: caller })
      const executor = createRequestExecutor(h.deps)
      try {
        await expect(
          executor.execute(NON_STREAM_URL, CHAT_INIT(caller.signal)),
        ).rejects.toThrow('cancelled while all accounts blocked')
        expect(h.elapsed()).toBe(0)
        expect(h.delays).toEqual([400])
        expect(h.calls).toHaveLength(0)
        expect(getEventListeners(caller.signal, 'abort')).toHaveLength(0)
      } finally {
        await executor.dispose()
        h.restore()
      }
    })
  }
})

it('disposal drains successful-send quota after-work without delaying the reply', async () => {
  const reached = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  const h = harness({
    respond: async () => okJson(),
    config: { quota_refresh_interval_minutes: 1 },
  })
  if (h.deps.credentials.domain !== 'local')
    throw new Error('local credentials required')
  let settled = false
  const executor = createRequestExecutor({
    ...h.deps,
    credentials: {
      ...h.deps.credentials,
      refreshQuotaAfterSuccess: async () => {
        reached.resolve()
        await gate.promise
        settled = true
        throw new Error('advisory quota unavailable')
      },
    },
  })
  try {
    const response = await publishResponse((onResponseHandoff) =>
      executor.execute(NON_STREAM_URL, CHAT_INIT(), { onResponseHandoff }),
    )
    await reached.promise
    expect(response.status).toBe(200)
    expect(await response.text()).toContain('hi')
    expect(settled).toBe(false)
    let disposed = false
    const disposal = executor.dispose().then(() => {
      disposed = true
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(disposed).toBe(false)
    expect(settled).toBe(false)
    gate.resolve()
    await disposal
    expect(settled).toBe(true)
    expect(disposed).toBe(true)
  } finally {
    gate.resolve()
    await executor.dispose()
  }
})

describe('createRequestExecutor empty-response budget', () => {
  it("another request's success does not refill a running request's empty-response budget", async () => {
    const emptyBody = () =>
      new Response('{"response":{"candidates":[]}}', {
        headers: { 'content-type': 'application/json' },
      })
    const secondA = Promise.withResolvers<void>()
    const releaseA = Promise.withResolvers<void>()
    const order: string[] = []
    let sendsA = 0
    const h = harness({
      config: {
        empty_response_max_attempts: 2,
        empty_response_retry_delay_ms: 0,
      },
      respond: async (call) => {
        const isA = String(call.init?.body).includes('prompt-A')
        order.push(isA ? 'A' : 'B')
        if (!isA) return okJson()
        if (++sendsA === 2) {
          secondA.resolve()
          await releaseA.promise
        }
        return emptyBody()
      },
    })
    const init = (text: string): RequestInit => ({
      ...CHAT_INIT(),
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text }] }],
      }),
    })
    const executor = createRequestExecutor(h.deps)
    try {
      const pendingA = executor.execute(
        NON_STREAM_URL,
        init('prompt-A'),
        routingSession('empty-budget-A'),
      )
      await secondA.promise
      const responseB = await executor.execute(
        NON_STREAM_URL,
        init('prompt-B'),
        routingSession('empty-budget-B'),
      )
      expect(responseB.status).toBe(200)
      releaseA.resolve()
      const responseA = await pendingA
      await expectFixedRefusal(
        responseA,
        400,
        'INVALID_ARGUMENT',
        'Antigravity finished without any reply text.',
      )
      expect(order).toEqual(['A', 'A', 'B'])
    } finally {
      releaseA.resolve()
      await executor.dispose()
    }
  })
})

describe('createRequestExecutor retry contract', () => {
  it('tries the Antigravity endpoints in fallback order after a 404', async () => {
    const h = harness({
      respond: async (_call, index) =>
        index === 0 ? new Response('missing', { status: 404 }) : okJson(),
    })
    const executor = createRequestExecutor(h.deps)
    try {
      const response = await executor.execute(NON_STREAM_URL, CHAT_INIT())
      expect(response.status).toBe(200)
      expect(h.calls.map((call) => new URL(call.url).origin)).toEqual([
        ...ANTIGRAVITY_ENDPOINT_FALLBACKS,
      ])
    } finally {
      await executor.dispose()
    }
  })

  function capacityBody(attempt: number) {
    return {
      error: {
        code: 503,
        message: `No capacity available for model (attempt ${attempt})`,
        details: [{ reason: 'MODEL_CAPACITY_EXHAUSTED' }],
      },
    }
  }

  function capacityError(attempt: number): Response {
    return Response.json(capacityBody(attempt), { status: 503 })
  }

  function expectCapacityRefusal(response: Response) {
    return expectFixedRefusal(
      response,
      412,
      'FAILED_PRECONDITION',
      'Antigravity could not obtain capacity for this request.',
    )
  }

  function capacityHarness(
    count: number,
    respond: (call: TransportCall, index: number) => Promise<Response>,
  ): Harness {
    const pool = makePool(count)
    // Round-robin prefers accounts already used by this process. Seed every
    // row so selection can rotate even though capacity leaves the rows eligible.
    for (const account of pool.getAccounts())
      pool.recordSessionUsage(account.index)
    return harness({
      pool,
      config: {
        account_selection_strategy: 'round-robin',
        max_account_switches: 10,
      },
      refresh: async (auth) => ({
        ...auth,
        access: `access-${auth.refresh.split('|')[0]}`,
        expires: Date.now() + 3.6e6,
      }),
      respond,
    })
  }

  async function executeWithFastCapacityBackoff(
    executor: ReturnType<typeof createRequestExecutor>,
  ): Promise<Response> {
    const random = spyOn(Math, 'random').mockReturnValue(0.5)
    const clock = routedTime(1000, 2000)
    try {
      return await executor.execute(NON_STREAM_URL, CHAT_INIT())
    } finally {
      clock.restore()
      random.mockRestore()
    }
  }

  it('retries the same endpoint once after a capacity 503', async () => {
    const h = harness({
      respond: async (_call, index) =>
        index === 0 ? capacityError(1) : okJson(),
    })
    const executor = createRequestExecutor(h.deps)
    try {
      const response = await executeWithFastCapacityBackoff(executor)
      expect(response.status).toBe(200)
      expect(h.calls).toHaveLength(2)
      expect(h.calls[1]?.url).toBe(h.calls[0]?.url as string)
    } finally {
      await executor.dispose()
    }
  })

  it('stops after one account switch when capacity errors persist', async () => {
    const h = capacityHarness(3, async (_call, index) =>
      capacityError(index + 1),
    )
    const executor = createRequestExecutor(h.deps)
    try {
      const response = await executeWithFastCapacityBackoff(executor)
      expect(h.calls).toHaveLength(8)
      expect(wireBearers(h)).toEqual([
        ...Array(4).fill('Bearer access-refresh-0'),
        ...Array(4).fill('Bearer access-refresh-1'),
      ])
      await expectCapacityRefusal(response)
    } finally {
      await executor.dispose()
    }
  })

  it('can succeed on the next account after a capacity exhaustion', async () => {
    const h = capacityHarness(2, async (call, index) =>
      new Headers(call.init?.headers).get('authorization') ===
      'Bearer access-refresh-1'
        ? okJson()
        : capacityError(index + 1),
    )
    const executor = createRequestExecutor(h.deps)
    try {
      const response = await executeWithFastCapacityBackoff(executor)
      expect(h.calls).toHaveLength(5)
      expect(wireBearers(h)).toEqual([
        ...Array(4).fill('Bearer access-refresh-0'),
        'Bearer access-refresh-1',
      ])
      expect(response.status).toBe(200)
    } finally {
      await executor.dispose()
    }
  })

  it('returns the capacity refusal after four failed sends with only one account', async () => {
    const h = capacityHarness(1, async (_call, index) =>
      capacityError(index + 1),
    )
    const executor = createRequestExecutor(h.deps)
    try {
      const response = await executeWithFastCapacityBackoff(executor)
      expect(h.calls).toHaveLength(4)
      await expectCapacityRefusal(response)
    } finally {
      await executor.dispose()
    }
  })

  // With another account in the pool a failed refresh is retried through
  // selection; the only account's failed refresh is a reauthorization refusal
  // (see the test below).
  it('retries selection after a failed refresh and sends with the next grant', async () => {
    const h = harness({
      pool: makePool(2),
      refresh: async (auth, attempt) =>
        attempt === 1
          ? undefined
          : { ...auth, access: 'access-second', expires: Date.now() + 3.6e6 },
      respond: async () => okJson(),
    })
    const executor = createRequestExecutor(h.deps)
    try {
      const response = await executor.execute(NON_STREAM_URL, CHAT_INIT())
      expect(response.status).toBe(200)
      expect(h.refreshed).toHaveLength(2)
      expect(h.calls).toHaveLength(1)
      expect(new Headers(h.calls[0]?.init?.headers).get('authorization')).toBe(
        'Bearer access-second',
      )
    } finally {
      await executor.dispose()
    }
  })

  it('refuses a stale pool-file grant as unavailable without a physical send', async () => {
    const checked: string[] = []
    const h = harness({
      refresh: async (auth) => ({
        ...auth,
        access: 'access-stale',
        expires: Date.now() + 3.6e6,
      }),
      respond: async () => okJson(),
    })
    const executor = createRequestExecutor({
      ...h.deps,
      credentials: {
        ...(h.deps.credentials as LocalRequestCredentials<ManagedAccount>),
        captureGrant: ({ accessToken }) => ({
          source: 'pool-file',
          check() {
            checked.push(accessToken)
            throw new StaleLocalGrantError()
          },
        }),
      },
    })
    try {
      await expectStaleGrantRefusal(
        await executor.execute(NON_STREAM_URL, CHAT_INIT()),
      )
      expect(checked).toEqual(['access-stale'])
      expect(h.calls).toHaveLength(0)
    } finally {
      await executor.dispose()
    }
  })

  it('refuses a send once the row identity captured with the grant changes, even with the same bearer', async () => {
    const pool = makePool(1)
    const h = harness({
      pool,
      refresh: async (auth) => ({
        ...auth,
        access: 'access-kept',
        expires: Date.now() + 3.6e6,
      }),
      respond: async (_call, index) => {
        if (index === 0) {
          // After the grant was resolved and its first send went out, the
          // row now holds another credential; the bearer string is the same.
          const account = pool.getAccounts()[0] as ManagedAccount
          account.parts = { ...account.parts, refreshToken: 'replaced-row' }
          return new Response('missing', { status: 404 })
        }
        return okJson()
      },
    })
    const executor = createRequestExecutor(h.deps)
    try {
      // The stale grant blocks the fallback send. The prior unclassified
      // upstream failure is still the last physical result.
      const response = await executor.execute(NON_STREAM_URL, CHAT_INIT())
      await expectUpstreamHttpRefusal(response)
      expect(h.calls).toHaveLength(1)
      expect(h.checkedGrants.map((entry) => entry.accessToken)).toEqual([
        'access-kept',
        'access-kept',
      ])
    } finally {
      await executor.dispose()
    }
  })

  it('keeps the freshly resolved token when project resolution answers from an older cache entry', async () => {
    const h = harness({
      refresh: async (auth) => ({
        ...auth,
        access: 'access-fresh-grant',
        expires: Date.now() + 3.6e6,
      }),
      respond: async () => okJson(),
    })
    const executor = createRequestExecutor({
      ...h.deps,
      credentials: {
        ...(h.deps.credentials as LocalRequestCredentials<ManagedAccount>),
        // Deliberately return an older access token with the same refresh
        // token value and the managed-cached project packed into the record.
        // Project resolution must not replace the freshly resolved access token.
        ensureProject: async (auth) => ({
          auth: {
            ...auth,
            access: 'access-from-older-cache',
            refresh: `${auth.refresh}|managed-cached`,
          },
          effectiveProjectId: 'managed-cached',
        }),
      },
    })
    try {
      const response = await executor.execute(NON_STREAM_URL, CHAT_INIT())
      expect(response.status).toBe(200)
      expect(new Headers(h.calls[0]?.init?.headers).get('authorization')).toBe(
        'Bearer access-fresh-grant',
      )
      const account = h.pool.getAccounts()[0] as ManagedAccount
      expect(h.pool.toAuthDetails(account).access).toBe('access-fresh-grant')
      expect(h.checkedGrants.map((entry) => entry.accessToken)).toEqual([
        'access-fresh-grant',
      ])
    } finally {
      await executor.dispose()
    }
  })

  it('captures the grant before project resolution, so a row change during it is refused', async () => {
    const pool = makePool(1)
    let release: () => void = () => {}
    let projectStarted: () => void = () => {}
    const started = new Promise<void>((resolve) => {
      projectStarted = resolve
    })
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const h = harness({
      pool,
      refresh: async (auth) => ({
        ...auth,
        access: 'access-original',
        expires: Date.now() + 3.6e6,
      }),
      respond: async () => okJson(),
    })
    const executor = createRequestExecutor({
      ...h.deps,
      credentials: {
        ...(h.deps.credentials as LocalRequestCredentials<ManagedAccount>),
        ensureProject: async (auth) => {
          projectStarted()
          await gate
          return { auth, effectiveProjectId: 'project-effective' }
        },
      },
    })
    try {
      const pending = executor.execute(NON_STREAM_URL, CHAT_INIT())
      await started
      // While project resolution is held, the row now holds another
      // credential; the bearer string is unchanged.
      const account = pool.getAccounts()[0] as ManagedAccount
      account.parts = { ...account.parts, refreshToken: 'replaced-row' }
      release()
      await expectStaleGrantRefusal(await pending)
      expect(h.calls).toHaveLength(0)
    } finally {
      release()
      await executor.dispose()
    }
  })

  it("asks for reauthorization when the only account's refresh yields no credential", async () => {
    const h = harness({
      refresh: async () => undefined,
      respond: async () => okJson(),
      config: { max_rate_limit_wait_seconds: 1 },
    })
    const executor = createRequestExecutor(h.deps)
    try {
      const response = await executor.execute(NON_STREAM_URL, CHAT_INIT())
      await expectReauthorizationRefusal(response)
      expect(h.refreshed).toHaveLength(1)
      expect(h.calls).toHaveLength(0)
    } finally {
      await executor.dispose()
    }
  })

  it('removes an invalid_grant account and continues on the next one', async () => {
    const pool = makePool(2)
    const h = harness({
      pool,
      refresh: async (auth) => {
        if (auth.refresh.startsWith('refresh-0')) {
          throw new Error('invalid_grant')
        }
        return { ...auth, access: 'access-b', expires: Date.now() + 3.6e6 }
      },
      respond: async () => okJson(),
    })
    const executor = createRequestExecutor(h.deps)
    try {
      const response = await executor.execute(NON_STREAM_URL, CHAT_INIT())
      expect(response.status).toBe(200)
      expect(pool.getAccountCount()).toBe(1)
      expect(pool.getAccounts()[0]?.parts.refreshToken).toBe('refresh-1')
      expect(h.clearStoredAuth).not.toHaveBeenCalled()
    } finally {
      await executor.dispose()
    }
  })

  it('clears stored auth and returns the no-account 401 when the last grant is revoked', async () => {
    const h = harness({
      refresh: async () => {
        throw new Error('invalid_grant')
      },
    })
    const executor = createRequestExecutor(h.deps)
    try {
      const response = await executor.execute(NON_STREAM_URL, CHAT_INIT())
      expect(response.status).toBe(401)
      expect(response.headers.get('x-antigravity-error-type')).toBe(
        'no_accounts',
      )
      expect(h.clearStoredAuth).toHaveBeenCalledTimes(1)
      expect(h.calls).toHaveLength(0)
    } finally {
      await executor.dispose()
    }
  })

  it('returns the fixed transport refusal after every endpoint fails', async () => {
    const resetError = Object.assign(new Error('read ECONNRESET'), {
      code: 'ECONNRESET',
    })
    const h = harness({
      respond: async () => {
        throw resetError
      },
    })
    const executor = createRequestExecutor(h.deps)
    try {
      await expectTransportRefusal(
        await executor.execute(STREAM_URL, CHAT_INIT()),
      )
      expect(h.calls).toHaveLength(ANTIGRAVITY_ENDPOINT_FALLBACKS.length)
    } finally {
      await executor.dispose()
    }
  })

  it('redacts the actual local project-lookup bearer and project ID before cancellation returns its terminal failure', async () => {
    const opaque = 'opaque_project_lookup_748a'
    const projectId = 'project-0'
    const failure = Object.assign(
      new Error(`project lookup echo ${opaque} ${projectId}`),
      {
        code: 'PROJECT_LOOKUP_FAILED',
      },
    )
    const caller = new AbortController()
    const used: string[] = []
    const h = harness({
      refresh: async (auth) => ({
        ...auth,
        access: opaque,
        expires: Date.now() + 3_600_000,
      }),
      respond: async () => {
        throw new Error('main send must not run')
      },
    })
    const credentials = h.deps
      .credentials as LocalRequestCredentials<ManagedAccount>
    const executor = createRequestExecutor({
      ...h.deps,
      credentials: {
        ...credentials,
        ensureProject: async (auth) => {
          used.push(auth.access ?? '')
          caller.abort(failure)
          throw failure
        },
      },
    })
    try {
      const error = await executor
        .execute(NON_STREAM_URL, CHAT_INIT(caller.signal))
        .catch((error: unknown) => error)
      expect(used).toEqual([opaque])
      expect(h.calls).toHaveLength(0)
      expect(error).toBe(failure)
      expect(failure.code).toBe('PROJECT_LOOKUP_FAILED')
      expect(failure.message).toBe(
        'project lookup echo [credential] proj****ct-0',
      )
    } finally {
      await executor.dispose()
    }
  })

  it('vetoes project metadata persistence after public source authority changes during resolution', async () => {
    let local = true
    const h = harness({ respond: async () => okJson() })
    const credentials = h.deps
      .credentials as LocalRequestCredentials<ManagedAccount>
    const update = mock(credentials.updateFromAuth)
    const executor = createRequestExecutor({
      ...h.deps,
      assertAdmission: async () => {
        if (!local) throw new Error('authority changed')
      },
      credentials: {
        ...credentials,
        updateFromAuth: update,
        ensureProject: async (auth) => {
          local = false
          return {
            auth: { ...auth, refresh: 'new-project-metadata' },
            effectiveProjectId: 'new-project',
          }
        },
      },
    })
    try {
      await executor.execute(NON_STREAM_URL, CHAT_INIT()).catch(() => {})
      expect(
        update.mock.calls.filter(
          ([, auth]) => auth.refresh === 'new-project-metadata',
        ),
      ).toHaveLength(0)
      expect(h.calls).toHaveLength(0)
    } finally {
      await executor.dispose()
    }
  })

  it('refuses a physical send after authority changes during the final captured grant await', async () => {
    let local = true
    const h = harness({ respond: async () => okJson() })
    const credentials = h.deps
      .credentials as LocalRequestCredentials<ManagedAccount>
    const executor = createRequestExecutor({
      ...h.deps,
      assertAdmission: async () => {
        if (!local) throw new Error('authority changed')
      },
      credentials: {
        ...credentials,
        captureGrant: () => ({
          source: 'pool-file',
          check: async () => {
            local = false
          },
        }),
      },
    })
    try {
      await executor.execute(NON_STREAM_URL, CHAT_INIT()).catch(() => {})
      expect(h.calls).toHaveLength(0)
    } finally {
      await executor.dispose()
    }
  })

  function expectNoCredentialDiagnostic(text: string) {
    for (const value of [
      'access-fresh',
      'project-0',
      'another-token',
      'eyJ',
      '****',
      '[credential]',
    ]) {
      expect(text).not.toContain(value)
    }
  }

  async function expectEmbeddedRefusal(response: Response) {
    expect(response.status).toBe(200)
    const result = await response.text().catch((error: unknown) => error)
    expect(result).toHaveProperty('message', EMBEDDED_REFUSAL_TEXT)
    if (result instanceof Error) expectNoCredentialDiagnostic(result.message)
  }

  for (const source of ['transport', 'http', 'forbidden', 'sse'] as const) {
    it(`redacts selected credential in composed OpenCode ${source} errors`, async () => {
      const fromHttp = source === 'http' || source === 'forbidden'
      const status = source === 'forbidden' ? 403 : 400
      const rpcStatus =
        source === 'forbidden' ? 'PERMISSION_DENIED' : 'INVALID_ARGUMENT'
      const detail = `echo ${source === 'transport' ? '' : 'Bearer access-fresh '}access-fresh project: project-0 Bearer another-token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature`
      const failure = Object.assign(new Error(detail), {
        code: 'ECONNRESET',
        detail,
        cause: new Error(detail),
      })
      const h = harness({
        respond: async () => {
          if (source === 'transport') throw failure
          return new Response(
            fromHttp
              ? JSON.stringify({
                  error: {
                    code: status,
                    status: rpcStatus,
                    message: detail,
                  },
                })
              : `data: ${JSON.stringify({ response: { error: { code: 400, message: detail } } })}\n\n`,
            {
              status: fromHttp ? status : 200,
              headers: {
                'content-type': fromHttp
                  ? 'application/json'
                  : 'text/event-stream',
              },
            },
          )
        },
      })
      const logger = h.deps.logger
      const debug = spyOn(logger, 'debug')
      const executor = createRequestExecutor({
        ...h.deps,
        wire: createRequestWire(
          createRequestWireLocation({
            debug: createLocationDebug(h.deps.config),
            logger,
            signatures: {
              keepThinking: false,
              signatureStore: createSignatureStore(),
              cacheSignature: () => {},
              getCachedSignature: () => undefined,
            },
          }),
        ),
      })
      try {
        const response = await executor.execute(
          fromHttp ? NON_STREAM_URL : STREAM_URL,
          CHAT_INIT(),
        )
        if (source === 'sse') await expectEmbeddedRefusal(response)
        else
          expectNoCredentialDiagnostic(
            await (source === 'transport'
              ? expectTransportRefusal(response)
              : expectUpstreamHttpRefusal(response)),
          )
        const diagnostic = `echo ${source === 'transport' ? '' : 'Bearer [credential] '}[credential] project: proj****ct-0 [credential] [credential]`
        const logged = JSON.stringify(debug.mock.calls)
        expect(logged).toContain(diagnostic)
        for (const secret of [
          'access-fresh',
          'project-0',
          'another-token',
          'eyJ',
        ])
          expect(logged).not.toContain(secret)
        if (fromHttp)
          expect(
            debug.mock.calls.filter(
              ([message]) => message === 'Antigravity upstream refusal',
            ),
          ).toEqual([
            [
              'Antigravity upstream refusal',
              {
                status,
                message: JSON.stringify({
                  error: {
                    code: status,
                    status: rpcStatus,
                    message: diagnostic,
                  },
                }),
              },
            ],
          ])
      } finally {
        await executor.dispose()
      }
    })
  }

  it('redacts immutable terminal transport errors without losing their retry classification', async () => {
    const failure = Object.freeze(
      Object.assign(new Error('echo access-fresh'), {
        code: 'ECONNRESET',
        status: 503,
      }),
    )
    const h = harness({
      respond: async () => {
        throw failure
      },
    })
    const executor = createRequestExecutor(h.deps)
    try {
      expectNoCredentialDiagnostic(
        await expectTransportRefusal(
          await executor.execute(STREAM_URL, CHAT_INIT()),
        ),
      )
      expect(h.calls).toHaveLength(ANTIGRAVITY_ENDPOINT_FALLBACKS.length)
    } finally {
      await executor.dispose()
    }
  })

  for (const host of ['v1', 'ga'] as const) {
    it(`preserves transformed successful ${host} output bytes containing credentials and error-looking text`, async () => {
      const text =
        'access-fresh Bearer another-token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature {"error":"access-fresh"}'
      const h = harness({
        respond: async () =>
          new Response(
            `data: ${JSON.stringify({ response: { candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 } } })}\n\n`,
            { headers: { 'content-type': 'text/event-stream' } },
          ),
      })
      let transformed: Response | undefined
      const executor = createRequestExecutor({
        ...h.deps,
        wire: {
          ...WIRE,
          transformResponse: async (...args) => {
            const response = await WIRE.transformResponse(...args)
            transformed = response.clone()
            return response
          },
        },
      })
      const bridge =
        host === 'ga'
          ? await startGaLoopbackBridge({
              execute: createGaJobExecutor(executor),
              send: async () => {
                throw new Error('unused raw sender')
              },
            })
          : undefined
      try {
        const response = bridge
          ? await fetch(
              bridge.rewrite(
                new Request(STREAM_URL, CHAT_INIT()),
                {
                  sessionID: 'success-ga',
                  parentSessionID: null,
                  kind: 'primary',
                  modelID: 'gemini-3-flash',
                  variant: null,
                  url: STREAM_URL,
                  body: String(CHAT_INIT().body),
                },
                {
                  HTTP_PROXY: undefined,
                  HTTPS_PROXY: undefined,
                  ALL_PROXY: undefined,
                },
              ),
            )
          : await executor.execute(STREAM_URL, CHAT_INIT())
        if (!transformed)
          throw new Error('the host response was not transformed')
        const [before, after] = await Promise.all([
          transformed.arrayBuffer(),
          response.arrayBuffer(),
        ])
        expect(new Uint8Array(after)).toEqual(new Uint8Array(before))
        expect(new TextDecoder().decode(after)).toContain(
          text.replaceAll('"', '\\"'),
        )
        expect(response.status).toBe(transformed.status)
        expect(h.calls).toHaveLength(1)
      } finally {
        await bridge?.dispose()
        await executor.dispose()
      }
    })
  }

  for (const source of ['transport', 'http', 'sse'] as const) {
    it(`redacts selected credential through GA host bridge ${source}`, async () => {
      const detail =
        'echo access-fresh project-0 Bearer another-token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature'
      const h = harness({
        respond: async () => {
          if (source === 'transport') throw new Error(detail)
          return new Response(
            source === 'http'
              ? JSON.stringify({ error: { code: 400, message: detail } })
              : `data: ${JSON.stringify({ response: { error: { code: 400, message: detail } } })}\n\n`,
            {
              status: source === 'http' ? 400 : 200,
              headers: {
                'content-type':
                  source === 'http' ? 'application/json' : 'text/event-stream',
              },
            },
          )
        },
      })
      const executor = createRequestExecutor(h.deps)
      const bridge = await startGaLoopbackBridge({
        execute: createGaJobExecutor(executor),
        send: async () => {
          throw new Error('unused raw sender')
        },
      })
      try {
        const url = source === 'http' ? NON_STREAM_URL : STREAM_URL
        const request = new Request(url, CHAT_INIT())
        const rewritten = bridge.rewrite(
          request,
          {
            sessionID: 'redaction-ga',
            parentSessionID: null,
            kind: 'primary',
            modelID: 'gemini-3-flash',
            variant: null,
            url,
            body: String(CHAT_INIT().body),
          },
          {
            HTTP_PROXY: undefined,
            HTTPS_PROXY: undefined,
            ALL_PROXY: undefined,
          },
        )
        const response = await fetch(rewritten)
        if (source === 'sse') {
          const adapted = bridge.adaptResponse(rewritten, response)
          if (!adapted) throw new Error('The bridge did not adapt the response')
          expect(adapted.status).toBe(200)
          const refusal = await adapted.text()
          expect(refusal).toBe(
            'data: {"error":{"code":400,"status":"INVALID_ARGUMENT","message":"Antigravity returned an embedded error."}}\n\n',
          )
          expectNoCredentialDiagnostic(refusal)
          expect(h.calls).toHaveLength(1)
        } else {
          expectNoCredentialDiagnostic(
            await (source === 'transport'
              ? expectTransportRefusal(response)
              : expectUpstreamHttpRefusal(response)),
          )
        }
      } finally {
        await bridge.dispose()
        await executor.dispose()
      }
    })
  }

  it('asks for reauthorization when the only account is ineligible', async () => {
    const pool = makePool(1)
    const h = harness({
      pool,
      respond: async () =>
        new Response(
          JSON.stringify({
            error: {
              code: 403,
              status: 'PERMISSION_DENIED',
              message: 'ACCOUNT_INELIGIBLE',
              details: [{ reason: 'account_ineligible' }],
            },
          }),
          { status: 403, headers: { 'content-type': 'application/json' } },
        ),
    })
    const executor = createRequestExecutor(h.deps)
    try {
      const response = await executor.execute(CLAUDE_URL, CHAT_INIT())
      await expectReauthorizationRefusal(response)
      expect(h.calls).toHaveLength(1)
      expect(pool.getAccounts()[0]?.enabled).toBe(false)
    } finally {
      await executor.dispose()
    }
  })
})

describe('vault login condition bookkeeping', () => {
  const actionUrl = 'https://accounts.google.com/signin/continue?flow=verify'
  const messageUrl = 'https://accounts.google.com/signin/continue?plt=message'
  const refusal = (reason: string, url?: string) =>
    new Response(
      JSON.stringify({
        error: {
          code: 403,
          status: 'PERMISSION_DENIED',
          message: `${reason}: ${messageUrl}`,
          details: [
            { reason, ...(url && { metadata: { validation_url: url } }) },
          ],
        },
      }),
      { status: 403, headers: { 'content-type': 'application/json' } },
    )
  const afterBookkeeping = () =>
    new Promise<void>((resolve) => setImmediate(resolve))

  function fixture(options: {
    responses: Response[]
    local?: boolean
    report: () => Promise<VaultConditionOutcome>
    clear: () => Promise<VaultConditionOutcome>
  }) {
    const h = harness({
      pool: makePool(options.responses.length),
      respond: async (_call, index) => {
        const response = options.responses[index]
        if (!response) throw new Error('unexpected upstream attempt')
        return response
      },
      config: { max_account_switches: 2 },
    })
    const issued: RequestSendAdmission[] = []
    const reports: {
      admission: RequestSendAdmission
      input: VaultConditionInput
    }[] = []
    const clears: RequestSendAdmission[] = []
    const admit = mock(
      async (account: ManagedAccount): Promise<RequestSendAdmission> => {
        const admission: RequestSendAdmission = {
          ...routingAdmission(account),
          reportCondition(input) {
            reports.push({ admission: this, input })
            return options.report()
          },
          clearCondition() {
            clears.push(this)
            return options.clear()
          },
        }
        issued.push(admission)
        return admission
      },
    )
    const warn = mock((..._args: Parameters<typeof h.deps.logger.warn>) => {})
    const deps = options.local ? h.deps : vaultDeps(h, admit)
    const executor = createRequestExecutor({
      ...deps,
      logger: { ...deps.logger, warn },
    })
    return { executor, h, issued, reports, clears, admit, warn }
  }

  for (const [reason, mapped, structured] of [
    ['VALIDATION_REQUIRED', 'provider_verification_required', actionUrl],
    ['ACCOUNT_INELIGIBLE', 'provider_ineligible', undefined],
  ] as const) {
    it(`reports ${reason} once on the receipt that served it`, async () => {
      const h = fixture({
        responses: [refusal(reason, structured)],
        report: async () => 'reported',
        clear: async () => 'reported',
      })
      try {
        const reply = await publishResponse((onResponseHandoff) =>
          h.executor.execute(NON_STREAM_URL, CHAT_INIT(), {
            onResponseHandoff,
          }),
        )
        await expectReauthorizationRefusal(reply)
        await afterBookkeeping()
        expect(h.h.calls).toHaveLength(1)
        expect(wireBearers(h.h)).toEqual(['Bearer vault-token-0'])
        expect(h.reports).toHaveLength(1)
        expect(h.reports[0]?.admission).toBe(h.issued[0])
        expect(h.reports[0]?.input).toEqual({
          reason: mapped,
          providerStatus: 403,
          ...(structured && { actionUrl: structured }),
        })
        expect(h.clears).toEqual([])
      } finally {
        await h.executor.dispose()
      }
    })
  }

  it('reports a vault suspension once on the served receipt without an action URL', async () => {
    const h = fixture({
      responses: [suspension403()],
      report: async () => 'reported',
      clear: async () => 'reported',
    })
    try {
      const reply = await publishResponse((onResponseHandoff) =>
        h.executor.execute(NON_STREAM_URL, CHAT_INIT(), { onResponseHandoff }),
      )
      await expectSuspensionRefusal(reply)
      await afterBookkeeping()
      expect(wireBearers(h.h)).toEqual(['Bearer vault-token-0'])
      expect(h.reports).toHaveLength(1)
      expect(h.reports[0]?.admission).toBe(h.issued[0])
      expect(h.reports[0]?.input).toStrictEqual({
        reason: 'provider_suspended',
        providerStatus: 403,
      })
      expect(h.clears).toEqual([])
    } finally {
      await h.executor.dispose()
    }
  })

  it('does not write a vault condition for a local suspension', async () => {
    const h = fixture({
      responses: [suspension403()],
      local: true,
      report: async () => 'reported',
      clear: async () => 'reported',
    })
    try {
      const reply = await publishResponse((onResponseHandoff) =>
        h.executor.execute(NON_STREAM_URL, CHAT_INIT(), { onResponseHandoff }),
      )
      await expectSuspensionRefusal(reply)
      await afterBookkeeping()
      expect(h.h.calls).toHaveLength(1)
      expect(h.admit).not.toHaveBeenCalled()
      expect(h.reports).toEqual([])
      expect(h.clears).toEqual([])
    } finally {
      await h.executor.dispose()
    }
  })

  it('does not write a vault condition for a local verification refusal', async () => {
    const h = fixture({
      responses: [refusal('VALIDATION_REQUIRED', actionUrl)],
      local: true,
      report: async () => 'reported',
      clear: async () => 'reported',
    })
    try {
      const reply = await publishResponse((onResponseHandoff) =>
        h.executor.execute(NON_STREAM_URL, CHAT_INIT(), { onResponseHandoff }),
      )
      await expectReauthorizationRefusal(reply)
      await afterBookkeeping()
      expect(h.h.calls).toHaveLength(1)
      expect(h.admit).not.toHaveBeenCalled()
      expect(h.reports).toEqual([])
      expect(h.clears).toEqual([])
    } finally {
      await h.executor.dispose()
    }
  })

  it('hands back a successful failover reply before reporting and clearing on their own receipts', async () => {
    const condition = Promise.withResolvers<VaultConditionOutcome>()
    const h = fixture({
      responses: [refusal('VALIDATION_REQUIRED'), okJson()],
      report: () => condition.promise,
      clear: () => condition.promise,
    })
    try {
      let acknowledge: (() => void) | undefined
      const reply = await h.executor.execute(NON_STREAM_URL, CHAT_INIT(), {
        onResponseHandoff: (callback) => {
          acknowledge = callback
        },
      })
      expect(reply.status).toBe(200)
      expect(await reply.text()).toContain('hi')
      expect(wireBearers(h.h)).toEqual([
        'Bearer vault-token-0',
        'Bearer vault-token-1',
      ])
      expect(h.reports).toEqual([])
      expect(h.clears).toEqual([])
      expect(acknowledge).toBeDefined()
      acknowledge?.()
      await afterBookkeeping()
      expect(h.reports).toHaveLength(1)
      expect(h.reports[0]?.admission).toBe(h.issued[0])
      expect(h.clears).toHaveLength(1)
      expect(h.clears[0]).toBe(h.issued[1])
    } finally {
      condition.resolve('reported')
      await h.executor.dispose()
    }
  })

  for (const reject of [false, true]) {
    it(`does not change failover when condition operations ${reject ? 'reject no-receipt' : 'return failed and unsupported'}`, async () => {
      const noReceipt = () =>
        Object.assign(new Error('private receipt detail'), {
          kind: 'no-receipt',
        })
      const h = fixture({
        responses: [refusal('ACCOUNT_INELIGIBLE'), okJson()],
        report: async () => {
          if (reject) throw noReceipt()
          return 'failed'
        },
        clear: async () => {
          if (reject) throw noReceipt()
          return 'unsupported'
        },
      })
      try {
        const reply = await publishResponse((onResponseHandoff) =>
          h.executor.execute(NON_STREAM_URL, CHAT_INIT(), {
            onResponseHandoff,
          }),
        )
        expect(reply.status).toBe(200)
        expect(await reply.text()).toContain('hi')
        expect(wireBearers(h.h)).toEqual([
          'Bearer vault-token-0',
          'Bearer vault-token-1',
        ])
        await afterBookkeeping()
        expect(h.reports).toHaveLength(1)
        expect(h.clears).toHaveLength(1)
        expect(h.warn.mock.calls).toEqual(
          reject ? [['vault-condition-no-receipt']] : [],
        )
      } finally {
        await h.executor.dispose()
      }
    })
  }
})

// Google answers a model the account cannot use with HTTP 404 and the
// structured status NOT_FOUND. That account is skipped for the rest of the
// request: no prod send, no rate limit or cooldown, rotation to the next
// account, and a non-retryable 412 once no account has the model.
describe('createRequestExecutor model unavailable (404 NOT_FOUND)', () => {
  const DAILY = ANTIGRAVITY_ENDPOINT_FALLBACKS[0]
  const PROD = ANTIGRAVITY_ENDPOINT_FALLBACKS[1]
  const MODEL_UNAVAILABLE_412 = {
    error: {
      code: 412,
      status: 'FAILED_PRECONDITION',
      message:
        'The requested Antigravity model was not found for the configured accounts. Choose another model.',
    },
  }

  function modelNotFound(): Response {
    return new Response(
      JSON.stringify({
        error: {
          code: 404,
          message: 'Requested entity was not found.',
          status: 'NOT_FOUND',
        },
      }),
      { status: 404, headers: { 'content-type': 'application/json' } },
    )
  }

  /** One bearer per account row, so each send names the account it used. */
  const perAccountRefresh = async (auth: OAuthAuthDetails) => ({
    ...auth,
    access: `access-${auth.refresh.split('|')[0]}`,
    expires: Date.now() + 3.6e6,
  })

  function bearer(call: TransportCall): string | null {
    return new Headers(call.init?.headers).get('authorization')
  }

  function sends(h: Harness): Array<[string, string | null]> {
    return h.calls.map((call) => [new URL(call.url).origin, bearer(call)])
  }

  function accountState(pool: CoreAccountManager) {
    return pool.getAccounts().map((account) => ({
      rateLimitResetTimes: { ...account.rateLimitResetTimes },
      coolingDownUntil: account.coolingDownUntil,
      cooldownReason: account.cooldownReason,
      consecutiveFailures: account.consecutiveFailures,
      enabled: account.enabled,
    }))
  }

  function penaltySpies(h: Harness) {
    return {
      markRateLimited: spyOn(h.pool, 'markRateLimited'),
      markRateLimitedWithReason: spyOn(h.pool, 'markRateLimitedWithReason'),
      markAccountCoolingDown: spyOn(h.pool, 'markAccountCoolingDown'),
      recordRateLimit: spyOn(h.deps.trackers.health, 'recordRateLimit'),
      recordFailure: spyOn(h.deps.trackers.health, 'recordFailure'),
    }
  }

  function expectNoPenalty(spies: ReturnType<typeof penaltySpies>) {
    for (const spy of Object.values(spies)) expect(spy).not.toHaveBeenCalled()
  }

  const LIMITED_MODEL = 'gemini-4-hydrogen-low'
  const LIMITED_URL = modelUrl(LIMITED_MODEL, 'generateContent')
  const OTHER_MODEL = 'gemini-4-neon-low'
  const OTHER_URL = modelUrl(OTHER_MODEL, 'generateContent')

  function memoryHarness(count = 1) {
    return harness({
      pool: makePool(count),
      refresh: perAccountRefresh,
      respond: async (call) =>
        bearer(call) === 'Bearer access-refresh-0' &&
        JSON.parse(String(call.init?.body)).model.startsWith(
          'gemini-4-hydrogen-',
        )
          ? modelNotFound()
          : okJson(),
    })
  }

  async function consume(
    executor: ReturnType<typeof createRequestExecutor>,
    url = LIMITED_URL,
  ) {
    const response = await executor.execute(url, CHAT_INIT())
    await response.text()
    return response
  }

  function chooseFree(h: Harness) {
    h.pool.getCurrentOrNextForFamily(
      'gemini',
      OTHER_MODEL,
      'sticky',
      false,
      100,
      600_000,
      undefined,
      new Set([1]),
    )
  }

  it('memory: two consecutive requests do not repeat the free account NOT_FOUND', async () => {
    const h = memoryHarness(2)
    const free = h.pool.getAccounts()[0]!
    free.lastUsed = Date.now()
    // Keep an existing session pinned to its account until this model fails.
    const session = { sessionId: 'reporter', parentSessionId: null }
    h.pool.getCurrentOrNextForFamily(
      'gemini',
      OTHER_MODEL,
      'sticky',
      false,
      100,
      600_000,
      { id: session.sessionId },
    )
    const executor = createRequestExecutor(h.deps)
    try {
      const first = await executor.execute(LIMITED_URL, CHAT_INIT(), {
        session,
      })
      expect(first.status).toBe(200)
      await first.text()
      expect(h.calls.map(bearer)).toEqual([
        'Bearer access-refresh-0',
        'Bearer access-refresh-1',
      ])
      chooseFree(h)
      const other = { sessionId: 'another-session', parentSessionId: null }
      h.pool.getCurrentOrNextForFamily(
        'gemini',
        OTHER_MODEL,
        'sticky',
        false,
        100,
        600_000,
        { id: other.sessionId },
        new Set([1]),
      )
      const second = await executor.execute(LIMITED_URL, CHAT_INIT(), {
        session: other,
      })
      expect(second.status).toBe(200)
      await second.text()
      expect(h.calls.map(bearer)).toEqual([
        'Bearer access-refresh-0',
        'Bearer access-refresh-1',
        'Bearer access-refresh-1',
      ])
    } finally {
      await executor.dispose()
    }
  })

  it('memory: exact model scope leaves another family and tier selectable', async () => {
    const h = memoryHarness()
    const executor = createRequestExecutor(h.deps)
    try {
      expect((await consume(executor)).status).toBe(412)
      expect((await consume(executor)).status).toBe(412)
      expect(h.calls).toHaveLength(1)
      expect((await consume(executor, OTHER_URL)).status).toBe(200)
      expect(
        (
          await consume(
            executor,
            modelUrl('gemini-4-hydrogen-high', 'generateContent'),
          )
        ).status,
      ).toBe(412)
      expect(h.calls).toHaveLength(3)
    } finally {
      await executor.dispose()
    }
  })

  it('memory: expiry retries the account at one hour using an injected clock', async () => {
    const h = memoryHarness()
    let now = FIXED_NOW
    Object.assign(h.deps, { modelAvailabilityNow: () => now })
    const executor = createRequestExecutor(h.deps)
    try {
      await consume(executor)
      now += 3_600_000 - 1
      await consume(executor)
      expect(h.calls).toHaveLength(1)
      now += 1
      await consume(executor)
      expect(h.calls).toHaveLength(2)
    } finally {
      await executor.dispose()
    }
  })

  for (const change of [
    'quota-reading',
    'tier-changed',
    'identity-replaced',
    're-login',
  ] as const) {
    it(`memory: ${change} drops the negative entry`, async () => {
      const h = memoryHarness()
      const account = h.pool.getAccounts()[0]!
      account.cachedQuotaUpdatedAt = FIXED_NOW
      if (change === 'identity-replaced')
        account.ref = { id: 'stable-row', credentialEpoch: 1 }
      const logger = spyOn(h.deps.logger, 'debug')
      const executor = createRequestExecutor(h.deps)
      try {
        await consume(executor)
        await consume(executor)
        expect(h.calls).toHaveLength(1)
        if (change === 'quota-reading')
          account.cachedQuotaUpdatedAt = FIXED_NOW + 1
        if (change === 'tier-changed') account.capturedTierId = 'pro'
        if (change === 'identity-replaced')
          account.ref = { id: 'stable-row', credentialEpoch: 2 }
        if (change === 're-login')
          account.parts.refreshToken = 'replacement-login'
        await consume(executor)
        expect(h.calls).toHaveLength(2)
        expect(logger).toHaveBeenCalledWith('model-unavailable-memory-drop', {
          account: 'Account 1',
          model: LIMITED_MODEL,
          cause: change === 're-login' ? 'identity-replaced' : change,
        })
      } finally {
        await executor.dispose()
      }
    })
  }

  it('memory: all remembered accounts refuse immediately without sends, waits, or penalties', async () => {
    const h = harness({
      pool: makePool(2),
      refresh: perAccountRefresh,
      config: { account_selection_strategy: 'hybrid' },
      respond: async () => modelNotFound(),
    })
    const token = new TokenBucketTracker()
    const before = accountState(h.pool)
    const tokens = [token.getTokens(0), token.getTokens(1)]
    const spies = penaltySpies(h)
    const wait = spyOn(h.pool, 'getMinWaitTimeForFamily')
    const executor = createRequestExecutor({
      ...h.deps,
      trackers: { ...h.deps.trackers, token },
    })
    try {
      await consume(executor)
      expect(h.calls).toHaveLength(2)
      h.calls.length = 0
      const response = await executor.execute(LIMITED_URL, CHAT_INIT())
      expect(response.status).toBe(412)
      expect(response.headers.get('retry-after')).toBeNull()
      expect(await response.json()).toEqual(MODEL_UNAVAILABLE_412)
      expect(h.calls).toHaveLength(0)
      expect(wait).not.toHaveBeenCalled()
      expectNoPenalty(spies)
      expect(accountState(h.pool)).toEqual(before)
      expect([token.getTokens(0), token.getTokens(1)]).toEqual(tokens)
    } finally {
      await executor.dispose()
    }
  })

  it('memory: dispose drops all entries without logging account emails', async () => {
    const h = memoryHarness()
    const logger = spyOn(h.deps.logger, 'debug')
    const executor = createRequestExecutor(h.deps)
    await consume(executor)
    await consume(executor)
    expect(h.calls).toHaveLength(1)
    await executor.dispose()
    expect(logger).toHaveBeenCalledWith('model-unavailable-memory-drop', {
      account: 'Account 1',
      model: LIMITED_MODEL,
      cause: 'disposed',
    })
    const memoryLogs = logger.mock.calls.filter(([message]) =>
      String(message).startsWith('model-unavailable-memory-'),
    )
    expect(memoryLogs).toHaveLength(2)
    expect(JSON.stringify(memoryLogs)).not.toContain(
      h.pool.getAccounts()[0]!.email!,
    )
    const next = createRequestExecutor(h.deps)
    try {
      await consume(next)
      expect(h.calls).toHaveLength(2)
    } finally {
      await next.dispose()
    }
  })

  it('memory: vault entries follow the vault identity, not the local row or index', async () => {
    const h = harness({ respond: async () => modelNotFound() })
    const row = h.pool.getAccounts()[0]!
    const route = {
      routeId: 'route-a',
      credentialId: 'credential-a',
      accountIdentity: 'vault-a',
    }
    Object.assign(row, { route })
    const deps = vaultDeps(h, async () => ({
      ...route,
      recordVersion: 1,
      accessToken: 'vault-access',
      projectId: 'vault-project',
      report401: async () => {},
    }))
    const executor = createRequestExecutor(deps)
    try {
      await consume(executor)
      row.ref = { id: 'irrelevant-local-id', credentialEpoch: 2 }
      Object.assign(row, { route: { ...route } })
      await consume(executor)
      expect(h.calls).toHaveLength(1)
      route.accountIdentity = 'vault-b'
      Object.assign(row, { route })
      await consume(executor)
      expect(h.calls).toHaveLength(2)
    } finally {
      await executor.dispose()
    }
  })

  it('skips an account without the model and serves from the next account on daily only', async () => {
    const h = harness({
      pool: makePool(2),
      refresh: perAccountRefresh,
      respond: async (call) =>
        bearer(call) === 'Bearer access-refresh-0' ? modelNotFound() : okJson(),
    })
    const before = accountState(h.pool)
    const spies = penaltySpies(h)
    const executor = createRequestExecutor(h.deps)
    try {
      const response = await executor.execute(CLAUDE_URL, CHAT_INIT())
      expect(response.status).toBe(200)
      expect(await response.text()).toContain('hi')
      expect(sends(h)).toEqual([
        [DAILY, 'Bearer access-refresh-0'],
        [DAILY, 'Bearer access-refresh-1'],
      ])
      expectNoPenalty(spies)
      expect(accountState(h.pool)[0]).toEqual(before[0]!)
    } finally {
      await executor.dispose()
    }
  })

  it('ends with a non-retryable 412 when no account has the model', async () => {
    const h = harness({
      pool: makePool(3),
      refresh: perAccountRefresh,
      // Hybrid selection consumes a token bucket per send; the skip must
      // give it back. Three accounts also exceed max_account_switches (1),
      // which a model-unavailable skip does not count against.
      config: { account_selection_strategy: 'hybrid' },
      respond: async () => modelNotFound(),
    })
    const token = new TokenBucketTracker()
    const tokensBefore = [0, 1, 2].map((index) => token.getTokens(index))
    const before = accountState(h.pool)
    const spies = penaltySpies(h)
    const executor = createRequestExecutor({
      ...h.deps,
      trackers: { ...h.deps.trackers, token },
    })
    try {
      const response = await executor.execute(CLAUDE_URL, CHAT_INIT())
      expect(response.status).toBe(412)
      expect([...response.headers]).toEqual([
        ['content-type', 'application/json'],
      ])
      const text = await response.text()
      expect(JSON.parse(text)).toEqual(MODEL_UNAVAILABLE_412)
      expect(text).not.toMatch(/claude|account-|refresh-/i)
      expect(h.calls.map((call) => new URL(call.url).origin)).toEqual([
        DAILY,
        DAILY,
        DAILY,
      ])
      expect(new Set(h.calls.map(bearer))).toEqual(
        new Set([
          'Bearer access-refresh-0',
          'Bearer access-refresh-1',
          'Bearer access-refresh-2',
        ]),
      )
      expectNoPenalty(spies)
      expect(accountState(h.pool)).toEqual(before)
      for (const [index, tokens] of tokensBefore.entries()) {
        expect(token.getTokens(index)).toBeCloseTo(tokens, 1)
      }
    } finally {
      await executor.dispose()
    }
  })

  for (const [label, notFound] of [
    ['a non-JSON body', () => new Response('missing', { status: 404 })],
    [
      'another structured status',
      () =>
        new Response(
          JSON.stringify({
            error: { code: 404, status: 'UNIMPLEMENTED', message: 'x' },
          }),
          { status: 404, headers: { 'content-type': 'application/json' } },
        ),
    ],
  ] as const) {
    it(`keeps the prod fallback for a 404 with ${label}, then returns the generic refusal without rotating`, async () => {
      const h = harness({
        pool: makePool(2),
        refresh: perAccountRefresh,
        respond: async () => notFound(),
      })
      const before = accountState(h.pool)
      const spies = penaltySpies(h)
      const executor = createRequestExecutor(h.deps)
      try {
        const response = await executor.execute(CLAUDE_URL, CHAT_INIT())
        await expectUpstreamHttpRefusal(response)
        expect(sends(h)).toEqual([
          [DAILY, 'Bearer access-refresh-0'],
          [PROD, 'Bearer access-refresh-0'],
        ])
        expectNoPenalty(spies)
        expect(accountState(h.pool)).toEqual(before)
      } finally {
        await executor.dispose()
      }
    })
  }

  it('still rate-limits and rotates after a daily 429', async () => {
    const h = harness({
      pool: makePool(2),
      refresh: perAccountRefresh,
      respond: async (call) =>
        bearer(call) === 'Bearer access-refresh-0'
          ? new Response(
              JSON.stringify({
                error: {
                  code: 429,
                  status: 'RESOURCE_EXHAUSTED',
                  message: 'quota exhausted',
                  details: [
                    {
                      '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
                      reason: 'QUOTA_EXHAUSTED',
                    },
                  ],
                },
              }),
              {
                status: 429,
                headers: {
                  'content-type': 'application/json',
                  'retry-after': '3600',
                },
              },
            )
          : okJson(),
    })
    const spies = penaltySpies(h)
    const executor = createRequestExecutor(h.deps)
    try {
      const response = await executor.execute(CLAUDE_URL, CHAT_INIT())
      expect(response.status).toBe(200)
      expect(sends(h)).toEqual([
        [DAILY, 'Bearer access-refresh-0'],
        [DAILY, 'Bearer access-refresh-1'],
      ])
      expect(spies.markRateLimitedWithReason).toHaveBeenCalledTimes(1)
      expect(spies.recordRateLimit).toHaveBeenCalledWith(0)
      const first = h.pool.getAccounts()[0]!
      expect(
        h.pool.isRateLimited(first, 'claude', 'claude-sonnet-5-5-low'),
      ).toBe(true)
    } finally {
      await executor.dispose()
    }
  })

  for (const { shape, message, details } of [
    {
      shape: 'an unclassified permission denial',
      message: 'The caller does not have permission',
    },
    {
      shape: 'an untyped suspension reason',
      message: 'TOS_VIOLATION',
      details: [{ reason: 'TOS_VIOLATION' }],
    },
  ]) {
    it(`handles a daily 403 with ${shape} without reauthorization or a prod send`, async () => {
      const h = harness({
        pool: makePool(2),
        refresh: perAccountRefresh,
        respond: async () =>
          Response.json(
            {
              error: {
                code: 403,
                status: 'PERMISSION_DENIED',
                message,
                details,
              },
            },
            { status: 403 },
          ),
      })
      const before = accountState(h.pool)
      const spies = penaltySpies(h)
      const reauthorize = mock(
        () => new EngineRefusalError('account_reauthorize'),
      )
      const executor = createRequestExecutor({ ...h.deps, reauthorize })
      try {
        const response = await executor.execute(CLAUDE_URL, CHAT_INIT())
        await expectUpstreamHttpRefusal(response)
        expect(reauthorize).not.toHaveBeenCalled()
        expect(sends(h)).toEqual([[DAILY, 'Bearer access-refresh-0']])
        expectNoPenalty(spies)
        expect(accountState(h.pool)).toEqual(before)
      } finally {
        await executor.dispose()
      }
    })
  }

  it('switches after a suspension and keeps the account out of later local requests', async () => {
    const h = harness({
      pool: makePool(2),
      refresh: perAccountRefresh,
      respond: async (call) =>
        bearer(call) === 'Bearer access-refresh-0' ? suspension403() : okJson(),
    })
    const reauthorize = mock(
      () => new EngineRefusalError('account_reauthorize'),
    )
    const executor = createRequestExecutor({ ...h.deps, reauthorize })
    try {
      const first = await executor.execute(CLAUDE_URL, CHAT_INIT())
      expect(first.status).toBe(200)
      expect(await first.text()).toContain('hi')
      expect(h.pool.getAccounts()[0]).toMatchObject({
        enabled: false,
        accountIneligible: true,
        accountIneligibleReason:
          'Google suspended Antigravity access for this account.',
      })
      const next = await executor.execute(
        CLAUDE_URL,
        CHAT_INIT(),
        routingSession('local-suspension-next'),
      )
      expect(next.status).toBe(200)
      expect(await next.text()).toContain('hi')
      expect(sends(h)).toEqual([
        [DAILY, 'Bearer access-refresh-0'],
        [DAILY, 'Bearer access-refresh-1'],
        [DAILY, 'Bearer access-refresh-1'],
      ])
      expect(reauthorize).not.toHaveBeenCalled()
    } finally {
      await executor.dispose()
    }
  })

  for (const count of [1, 2]) {
    it(`keeps the fixed refusal without reauthorization when all ${count} local accounts are suspended`, async () => {
      const h = harness({
        pool: makePool(count),
        refresh: perAccountRefresh,
        config: { max_account_switches: 2 },
        respond: async () => suspension403(),
      })
      const reauthorize = mock(
        () => new EngineRefusalError('account_reauthorize'),
      )
      const executor = createRequestExecutor({ ...h.deps, reauthorize })
      try {
        await expectSuspensionRefusal(
          await executor.execute(CLAUDE_URL, CHAT_INIT()),
        )
        await expectSuspensionRefusal(
          await executor.execute(CLAUDE_URL, CHAT_INIT()),
        )
        expect(sends(h)).toEqual(
          Array.from({ length: count }, (_, i) => [
            DAILY,
            `Bearer access-refresh-${i}`,
          ]),
        )
        expect(reauthorize).not.toHaveBeenCalled()
      } finally {
        await executor.dispose()
      }
    })
  }

  it('still falls back to prod after a daily 500', async () => {
    const h = harness({
      pool: makePool(2),
      refresh: perAccountRefresh,
      respond: async (call) =>
        new URL(call.url).origin === DAILY
          ? new Response('internal', { status: 500 })
          : okJson(),
    })
    const executor = createRequestExecutor(h.deps)
    try {
      const response = await executor.execute(CLAUDE_URL, CHAT_INIT())
      expect(response.status).toBe(200)
      expect(sends(h)).toEqual([
        [DAILY, 'Bearer access-refresh-0'],
        [PROD, 'Bearer access-refresh-0'],
      ])
    } finally {
      await executor.dispose()
    }
  })

  it('GA executor skips the account without a prod send', async () => {
    const h = harness({
      pool: makePool(2),
      refresh: perAccountRefresh,
      respond: async (call) =>
        bearer(call) === 'Bearer access-refresh-0' ? modelNotFound() : okJson(),
    })
    const spies = penaltySpies(h)
    const executor = createRequestExecutor(h.deps)
    const bridge = await startGaLoopbackBridge({
      execute: createGaJobExecutor(executor),
      send: async () => {
        throw new Error('unused raw sender')
      },
    })
    try {
      const response = await fetch(
        bridge.rewrite(
          new Request(CLAUDE_URL, CHAT_INIT()),
          {
            sessionID: 'model-unavailable-ga',
            parentSessionID: null,
            kind: 'primary',
            modelID: 'claude-sonnet-5-5-low',
            variant: null,
            url: CLAUDE_URL,
            body: String(CHAT_INIT().body),
          },
          {
            HTTP_PROXY: undefined,
            HTTPS_PROXY: undefined,
            ALL_PROXY: undefined,
          },
        ),
      )
      expect(response.status).toBe(200)
      expect(await response.text()).toContain('hi')
      expect(sends(h)).toEqual([
        [DAILY, 'Bearer access-refresh-0'],
        [DAILY, 'Bearer access-refresh-1'],
      ])
      expectNoPenalty(spies)
    } finally {
      await bridge.dispose()
      await executor.dispose()
    }
  })
})

function observeAccountFailures<T>(create: () => T) {
  const state = retryState.createRetryState()
  const trackFailure = spyOn(state, 'trackAccountFailure')
  const factory = spyOn(retryState, 'createRetryState').mockReturnValue(state)
  try {
    return { executor: create(), trackFailure }
  } finally {
    factory.mockRestore()
  }
}

describe('createRequestExecutor vault admissions', () => {
  it('scrubs distinct auxiliary vault bearers before cache-warmup diagnostics reach the sink', async () => {
    const mainToken = 'opaque_primary_vault_24a'
    const auxiliaryToken = 'opaque_auxiliary_vault_95b'
    let admissions = 0
    const diagnostics: string[] = []
    const h = harness({
      pool: makePool(2),
      config: {
        cache_warmup_on_switch: true,
        switch_on_first_rate_limit: true,
        max_rate_limit_wait_seconds: 0,
      },
      respond: async (call, index) => {
        const bearer = new Headers(call.init?.headers).get('authorization')
        if (bearer === `Bearer ${auxiliaryToken}`) {
          call.options?.onDebug?.(`auxiliary-trace echo ${auxiliaryToken}`)
          throw new Error(`echo ${auxiliaryToken}`)
        }
        expect(bearer).toBe(`Bearer ${mainToken}`)
        if (index === 0)
          return new Response(
            JSON.stringify({
              error: {
                code: 429,
                status: 'RESOURCE_EXHAUSTED',
                message: 'rate limit exceeded',
              },
            }),
            {
              status: 429,
              headers: {
                'retry-after': '3600',
                'content-type': 'application/json',
              },
            },
          )
        return okJson()
      },
    })
    const dependencies = vaultDeps(h, async (account) => ({
      credentialId: `credential-${account.index}`,
      accountIdentity: `identity-${account.index}`,
      recordVersion: 1,
      accessToken: admissions++ === 2 ? auxiliaryToken : mainToken,
      projectId: 'project-effective',
      report401: async () => {},
    }))
    const executor = createRequestExecutor({
      ...dependencies,
      debug: { ...dependencies.debug, isDebugEnabled: () => true },
      wire: {
        ...WIRE,
        transformResponse: async (...args) => {
          diagnostics.push(...(args[10] ?? []))
          return WIRE.transformResponse(...args)
        },
      },
    })
    try {
      const response = await executor.execute(NON_STREAM_URL, CHAT_INIT())
      expect(response.status).toBe(200)
      expect(await response.text()).toBe(
        JSON.stringify({
          candidates: [{ content: { role: 'model', parts: [{ text: 'hi' }] } }],
        }),
      )
      expect(admissions).toBe(3)
      expect(h.calls).toHaveLength(3)
      expect(diagnostics.join('\n')).toContain(
        'cache-warmup-probe: failed echo [credential]',
      )
      expect(diagnostics.join('\n')).toContain(
        'auxiliary-trace echo [credential]',
      )
      expect(diagnostics.join('\n')).not.toContain(auxiliaryToken)
      expect(diagnostics.join('\n')).not.toContain(mainToken)
    } finally {
      await executor.dispose()
    }
  })

  it('admits every physical send and sends with that admission only', async () => {
    const admitted: number[] = []
    const h = harness({
      refresh: async () => {
        throw new Error('vault sends must not refresh')
      },
      respond: async (_call, index) =>
        index === 0 ? new Response('missing', { status: 404 }) : okJson(),
    })
    const executor = createRequestExecutor(
      vaultDeps(h, async (account) => {
        const n = admitted.length
        admitted.push(account.index)
        return {
          credentialId: 'credential-a',
          accountIdentity: 'identity-a',
          recordVersion: 1,
          accessToken: `admission-${n}`,
          projectId: `admission-project-${n}`,
          report401: async () => {},
        }
      }),
    )
    try {
      const response = await executor.execute(NON_STREAM_URL, CHAT_INIT())
      expect(response.status).toBe(200)
      expect(admitted).toEqual([0, 0])
      expect(
        h.calls.map((call) =>
          new Headers(call.init?.headers).get('authorization'),
        ),
      ).toEqual(['Bearer admission-0', 'Bearer admission-1'])
      expect(
        h.calls.map(
          (call) =>
            (JSON.parse(String(call.init?.body)) as { project: string })
              .project,
        ),
      ).toEqual(['admission-project-0', 'admission-project-1'])
      expect(h.refreshed).toEqual([])
      // No admission is written into the pool's stored credential fields.
      expect(h.pool.getAccounts()[0]?.access).toBeUndefined()
      expect(h.pool.getAccounts()[0]?.parts.refreshToken).toBe('refresh-0')
    } finally {
      await executor.dispose()
    }
  })

  it('reports a 401 against its admission and keeps it when the vault serves no newer version', async () => {
    const reports: Array<{ admission: string; status: number }> = []
    let issued = 0
    const h = harness({
      respond: async () =>
        new Response('{"error":{"code":401}}', { status: 401 }),
    })
    const executor = createRequestExecutor(
      vaultDeps(h, async () => {
        const admission = `admission-${issued++}`
        return {
          credentialId: 'credential-a',
          accountIdentity: 'identity-a',
          recordVersion: 1,
          accessToken: admission,
          projectId: 'admission-project',
          report401: async (status) => {
            reports.push({ admission, status })
          },
        }
      }),
    )
    try {
      const response = await executor.execute(NON_STREAM_URL, CHAT_INIT())
      expect(response.status).toBe(401)
      await Promise.resolve()
      await Promise.resolve()
      expect(reports).toEqual([{ admission: 'admission-0', status: 401 }])
      expect(h.calls).toHaveLength(1)
      expect(issued).toBe(2)
    } finally {
      await executor.dispose()
    }
  })
})

describe('createRequestExecutor vault 401 rotation', () => {
  it('cancels after successful fresh 401 re-admission before retry selection', async () => {
    const controller = new AbortController()
    const reason = new Error('cancelled after vault re-admission')
    const entered = Promise.withResolvers<void>()
    const readmitted = Promise.withResolvers<RequestSendAdmission>()
    const report401 = mock(async () => {})
    const retryAfter401 = mock(() => false)
    let admissions = 0
    const admission = (version: number): RequestSendAdmission => ({
      credentialId: 'credential-a',
      accountIdentity: 'identity-a',
      recordVersion: version,
      accessToken: `token-v${version}`,
      projectId: 'admission-project',
      report401,
    })
    const h = harness({
      refresh: async () => {
        throw new Error('vault sends must not refresh')
      },
      respond: async () => new Response('unauthorized', { status: 401 }),
    })
    const executor = createRequestExecutor({
      ...h.deps,
      credentials: {
        domain: 'vault',
        admit: () => {
          admissions += 1
          if (admissions === 1) return Promise.resolve(admission(1))
          entered.resolve()
          return readmitted.promise
        },
        retryAfter401,
      },
    })
    try {
      const pending = executor.execute(
        NON_STREAM_URL,
        CHAT_INIT(controller.signal),
      )
      void pending.catch(() => {})
      await entered.promise
      readmitted.resolve(admission(2))
      // Advance the resolved admission through the deadline wrapper's final abort check.
      // Four microtask turns stop before the executor resumes to select a retry.
      for (let turn = 0; turn < 4; turn++) await Promise.resolve()
      controller.abort(reason)
      await expect(pending).rejects.toBe(reason)
      expect(admissions).toBe(2)
      expect(retryAfter401).not.toHaveBeenCalled()
      expect(report401).not.toHaveBeenCalled()
      expect(h.calls).toHaveLength(1)
      expect(h.refreshed).toEqual([])
    } finally {
      await executor.dispose()
    }
  })

  it('retries the same endpoint once with a newer version of the same credential', async () => {
    const reports: Array<{ version: number; status: number }> = []
    const versions = [1, 2]
    const h = harness({
      respond: async (_call, index) =>
        index === 0
          ? new Response('{"error":{"code":401}}', { status: 401 })
          : okJson(),
    })
    const executor = createRequestExecutor(
      vaultDeps(h, async () => {
        const version = versions.shift() ?? 99
        return {
          credentialId: 'credential-a',
          accountIdentity: 'identity-a',
          recordVersion: version,
          accessToken: `token-v${version}`,
          projectId: 'admission-project',
          report401: async (status) => {
            reports.push({ version, status })
          },
        }
      }),
    )
    try {
      const response = await executor.execute(NON_STREAM_URL, CHAT_INIT())
      expect(response.status).toBe(200)
      expect(reports).toEqual([])
      expect(
        h.calls.map((call) =>
          new Headers(call.init?.headers).get('authorization'),
        ),
      ).toEqual(['Bearer token-v1', 'Bearer token-v2'])
      expect(h.calls[1]?.url).toBe(h.calls[0]?.url as string)
    } finally {
      await executor.dispose()
    }
  })

  it('does not retry a 401 on a rotated admission for another account', async () => {
    const identities = ['identity-a', 'identity-b']
    let version = 0
    const h = harness({
      respond: async () =>
        new Response('{"error":{"code":401}}', { status: 401 }),
    })
    const executor = createRequestExecutor(
      vaultDeps(h, async () => {
        version += 1
        return {
          credentialId: 'credential-a',
          accountIdentity: identities.shift() ?? 'identity-z',
          recordVersion: version,
          accessToken: `token-v${version}`,
          projectId: 'admission-project',
          report401: async () => {},
        }
      }),
    )
    try {
      const response = await executor.execute(NON_STREAM_URL, CHAT_INIT())
      expect(response.status).toBe(401)
      expect(h.calls).toHaveLength(1)
    } finally {
      await executor.dispose()
    }
  })
})

describe('createRequestExecutor local refresh attribution', () => {
  it('refreshes exactly the selected row when two rows share a refresh token, and sends its successor', async () => {
    const pool = new CoreAccountManager(
      undefined,
      {
        ...storedAccounts(2),
        // Two distinct rows with the same refresh token and projects.
        accounts: storedAccounts(2).accounts.map((account) => ({
          ...account,
          refreshToken: 'refresh-duplicated',
          projectId: 'project-shared',
          managedProjectId: 'managed-shared',
        })),
      },
      {
        store: memoryStore(),
        storagePath: join(testRoot(), 'memory-accounts.json'),
      },
    )
    managers.push(pool)
    // Row 0 is ineligible, so selection lands on row 1; a lookup by refresh
    // token would find row 0 instead.
    pool.markAccountIneligible(0, 'test: not selectable')
    const h = harness({
      pool,
      refresh: async (auth) => ({
        ...auth,
        access: 'access-rotated',
        expires: Date.now() + 3.6e6,
      }),
      respond: async () => okJson(),
    })
    const executor = createRequestExecutor(h.deps)
    try {
      const response = await executor.execute(NON_STREAM_URL, CHAT_INIT())
      expect(response.status).toBe(200)
      const selectedRow = pool.getAccounts()[1]
      expect(h.refreshedAccounts).toHaveLength(1)
      expect(h.refreshedAccounts[0]).toBe(selectedRow as ManagedAccount)
      expect(h.checkedGrants).toEqual([
        {
          account: selectedRow as ManagedAccount,
          accessToken: 'access-rotated',
        },
      ])
      expect(new Headers(h.calls[0]?.init?.headers).get('authorization')).toBe(
        'Bearer access-rotated',
      )
    } finally {
      await executor.dispose()
    }
  })
})

describe('createRequestExecutor request kinds', () => {
  it('routes unknown title models to the live Gemini 4 Neon low route', async () => {
    expect(TITLE_FALLBACK_MODEL).toBe('gemini-4-neon-low')
    expect(getAgyNativeModel(TITLE_FALLBACK_MODEL)).toBeDefined()
    expect(isRetiredAgyModel(TITLE_FALLBACK_MODEL)).toBe(false)
    expect(routeTitleModel(modelUrl('some-host-model'))).toBe(
      modelUrl('gemini-4-neon-low'),
    )
    const h = harness({ respond: async () => okJson() })
    const executor = createRequestExecutor(h.deps)
    try {
      await executor.execute(modelUrl('some-host-model'), CHAT_INIT(), {
        kind: 'title',
      })
      expect(h.calls).toHaveLength(1)
      const body = JSON.parse(String(h.calls[0]?.init?.body))
      expect(body.model).toBe('gemini-4-neon-low')
      expect(body.request.labels.model_enum).toBe('MODEL_PLACEHOLDER_M534')
      expect(body.request.generationConfig).toMatchObject({
        maxOutputTokens: 262144,
        thinkingConfig: { includeThoughts: true, thinkingLevel: 'LOW' },
      })
      expect(body.request.generationConfig.thinkingConfig).not.toHaveProperty(
        'thinkingBudget',
      )
    } finally {
      await executor.dispose()
    }
  })

  it('sends a title on an unregistered model to the title fallback model', async () => {
    const h = harness({ respond: async () => okJson() })
    const executor = createRequestExecutor(h.deps)
    try {
      await executor.execute(
        modelUrl('some-host-model', 'generateContent'),
        CHAT_INIT(),
        { kind: 'title' },
      )
      expect(h.calls).toHaveLength(1)
      const envelope = JSON.parse(String(h.calls[0]?.init?.body)) as {
        model: string
      }
      expect(envelope.model).toBe(
        prepareAntigravityRequest(
          modelUrl(TITLE_FALLBACK_MODEL, 'generateContent'),
          CHAT_INIT(),
          'token',
          'project',
        ).effectiveModel as string,
      )
    } finally {
      await executor.dispose()
    }
  })

  it('keeps a registered text model for a title request', () => {
    const url = modelUrl('antigravity-gemini-4-neon', 'generateContent')
    expect(routeTitleModel(url)).toBe(url)
  })

  it('keeps Carbon text selectors for titles without changing the fallback model', () => {
    expect(TITLE_FALLBACK_MODEL).toBe('gemini-4-neon-low')
    for (const model of [
      'antigravity-gemini-4-carbon',
      'gemini-4-carbon-low',
      'gemini-4-carbon-medium',
      'gemini-4-carbon-high',
    ]) {
      const url = modelUrl(model, 'generateContent')
      expect(routeTitleModel(url)).toBe(url)
    }
  })

  it('keeps title metadata out of the primary conversation step sequence', async () => {
    const h = harness({ respond: async () => okJson() })
    const executor = createRequestExecutor(h.deps)
    const withTitle = { sessionId: 'kind-session-a', parentSessionId: null }
    const control = { sessionId: 'kind-session-b', parentSessionId: null }
    // requestId is agent/<conversation>/<timestamp>/<trajectory>/<step>.
    const requestId = (index: number) =>
      (
        JSON.parse(String(h.calls[index]?.init?.body)) as { requestId: string }
      ).requestId.split('/')
    try {
      const send = (session: typeof withTitle, kind: 'primary' | 'title') =>
        executor.execute(NON_STREAM_URL, CHAT_INIT(), { session, kind })
      await send(withTitle, 'primary')
      await send(withTitle, 'title')
      await send(withTitle, 'primary')
      await send(control, 'primary')
      await send(control, 'primary')
      const [a1, title, a2, b1, b2] = [0, 1, 2, 3, 4].map(requestId)
      expect(a2?.[3]).toBe(a1?.[3] as string)
      expect(title?.[3]).not.toBe(a1?.[3] as string)
      // The primary step advances by the same amount with or without a
      // title request in between.
      expect(Number(a2?.[4]) - Number(a1?.[4])).toBe(
        Number(b2?.[4]) - Number(b1?.[4]),
      )
    } finally {
      await executor.dispose()
    }
  })
})

const REPLAY_SIGNATURE = 'x'.repeat(64)

describe('createRequestWire location state', () => {
  function locationWire(keepThinking: boolean) {
    const location = createRequestWireLocation({
      signatures: {
        keepThinking,
        signatureStore: createSignatureStore(),
        cacheSignature: () => {},
        // Every thought is known to this location's cache under its signature.
        getCachedSignature: () => REPLAY_SIGNATURE,
      },
      debug: createLocationDebug({ ...DEFAULT_CONFIG, debug: false }),
      logger: createLocationLogger({ sinkEnabled: () => false }).createLogger(
        'wire-test',
      ),
    })
    return { location, wire: createRequestWire(location) }
  }

  it('records prompt-cache statistics only in the location that saw them', async () => {
    const a = locationWire(false)
    const b = locationWire(false)
    const openCode1Before = getLastCacheStats()
    const sse = `data: ${JSON.stringify({
      response: {
        candidates: [
          {
            content: { role: 'model', parts: [{ text: 'hi' }] },
            finishReason: 'STOP',
          },
        ],
        usageMetadata: {
          promptTokenCount: 100,
          cachedContentTokenCount: 40,
          totalTokenCount: 120,
        },
      },
    })}\n\n`
    const response = await a.wire.transformResponse(
      new Response(sse, { headers: { 'content-type': 'text/event-stream' } }),
      true,
      null,
      'gemini-3-flash',
      'project',
      ANTIGRAVITY_ENDPOINT_FALLBACKS[0],
      'gemini-3-flash',
      'session',
    )
    await response.text()
    expect(a.wire.getLastCacheStats()).toMatchObject({
      model: 'gemini-3-flash',
      read: 40,
      total: 100,
    })
    expect(b.wire.getLastCacheStats()).toBeNull()
    expect(getLastCacheStats()).toBe(openCode1Before)
  })
})

// These policies are Antigravity-owned and deliberately not delegated to the
// common-auth routing admission: its gates refuse a row with no quota reading
// and keep one rate-limit mark per row, where Antigravity selection fails open
// on missing quota and keeps marks per quota key (family, model, header style).
describe('Antigravity-owned selection policy', () => {
  const killswitchOn = {
    get: () => ({
      killswitch: { enabled: true, minimum_remaining_percent: 50 },
      log_level: 'info' as const,
    }),
  }

  it('dispatches on an account with no quota reading while the killswitch is on', async () => {
    const h = harness({ respond: async () => okJson() })
    const executor = createRequestExecutor({
      ...h.deps,
      operatorSettings: killswitchOn,
    })
    try {
      const response = await executor.execute(NON_STREAM_URL, CHAT_INIT())
      expect(response.status).toBe(200)
      expect(h.calls).toHaveLength(1)
    } finally {
      await executor.dispose()
    }
  })

  it('refuses with a native 412 once a fresh reading is below the floor', async () => {
    const pool = makePool(1)
    const h = harness({ pool, respond: async () => okJson() })
    pool.updateQuotaCache(
      0,
      {
        gemini: {
          remainingFraction: 0.1,
          resetTime: new Date(Date.now() + 3_600_000).toISOString(),
          modelCount: 1,
        },
      },
      pool.getAccounts()[0]?.parts.refreshToken,
    )
    const executor = createRequestExecutor({
      ...h.deps,
      operatorSettings: killswitchOn,
    })
    try {
      const response = await executor.execute(NON_STREAM_URL, CHAT_INIT())
      expect(response.status).toBe(412)
      expect(h.calls).toHaveLength(0)
    } finally {
      await executor.dispose()
    }
  })

  it('keeps a Claude rate-limit mark from blocking a Gemini request on the same account', async () => {
    const pool = makePool(1)
    const h = harness({
      pool,
      respond: async () => okJson(),
      config: { max_rate_limit_wait_seconds: 1 },
    })
    const account = pool.getAccounts()[0] as ManagedAccount
    pool.markRateLimited(account, 600_000, 'claude', 'claude-sonnet-5-5-low')
    const executor = createRequestExecutor(h.deps)
    try {
      const gemini = await executor.execute(NON_STREAM_URL, CHAT_INIT())
      expect(gemini.status).toBe(200)
      expect(h.calls).toHaveLength(1)

      const claude = await executor.execute(CLAUDE_URL, CHAT_INIT())
      expect(claude.status).toBe(412)
      expect(h.calls).toHaveLength(1)
    } finally {
      await executor.dispose()
    }
  })
})

describe('createRequestExecutor eligible-pool soft quota', () => {
  const killswitch10 = {
    get: () => ({
      killswitch: { enabled: true, minimum_remaining_percent: 10 },
      log_level: 'info' as const,
    }),
  }

  it('keeps the single-account soft-quota exemption with a killswitched alternative', async () => {
    const date = spyOn(Date, 'now').mockReturnValue(FIXED_NOW)
    const pool = makePool(2)
    for (const [index, remainingFraction] of [0.15, 0.05].entries()) {
      pool.updateQuotaCache(
        index,
        {
          gemini: {
            remainingFraction,
            resetTime: new Date(FIXED_NOW + 8_000).toISOString(),
            modelCount: 1,
          },
        },
        pool.getAccounts()[index]?.parts.refreshToken,
      )
    }
    const h = harness({
      pool,
      respond: async () => okJson(),
      config: {
        soft_quota_threshold_percent: 80,
        max_rate_limit_wait_seconds: 1,
      },
    })
    const executor = createRequestExecutor({
      ...h.deps,
      operatorSettings: killswitch10,
    })
    try {
      const response = await executor.execute(NON_STREAM_URL, CHAT_INIT())
      expect(response.status).toBe(200)
      expect(h.calls).toHaveLength(1)
      expect(h.refreshedAccounts.map((account) => account.index)).toEqual([0])
    } finally {
      await executor.dispose()
      date.mockRestore()
    }
  })

  it('blocks two permitted over-threshold accounts and reports only the eligible pool reset', async () => {
    const date = spyOn(Date, 'now').mockReturnValue(FIXED_NOW)
    const pool = makePool(3)
    const readings = [
      { remainingFraction: 0.15, resetAfterMs: 8_000 },
      { remainingFraction: 0.12, resetAfterMs: 10_000 },
      { remainingFraction: 0.05, resetAfterMs: 2_000 },
    ]
    for (const [index, reading] of readings.entries()) {
      pool.updateQuotaCache(
        index,
        {
          gemini: {
            remainingFraction: reading.remainingFraction,
            resetTime: new Date(FIXED_NOW + reading.resetAfterMs).toISOString(),
            modelCount: 1,
          },
        },
        pool.getAccounts()[index]?.parts.refreshToken,
      )
    }
    const h = harness({
      pool,
      respond: async () => okJson(),
      config: {
        soft_quota_threshold_percent: 80,
        max_rate_limit_wait_seconds: 1,
      },
    })
    const executor = createRequestExecutor({
      ...h.deps,
      operatorSettings: killswitch10,
    })
    try {
      const response = await executor.execute(NON_STREAM_URL, CHAT_INIT())
      expect(response.status).toBe(412)
      expect(response.headers.get('Retry-After')).toBe('8')
      expect(await response.json()).toEqual({
        error: {
          code: 412,
          status: 'FAILED_PRECONDITION',
          message:
            'Antigravity account pool is blocked by quota protection. Add accounts, wait for quota reset, or turn off soft quota protection with `"soft_quota_threshold_percent": 100` in antigravity-auth.jsonc. Quota resets in 8s.',
        },
      })
      expect(h.calls).toHaveLength(0)
      expect(h.refreshedAccounts).toHaveLength(0)
    } finally {
      await executor.dispose()
      date.mockRestore()
    }
  })
})

describe('createRequestExecutor refusal reset countdown', () => {
  for (const blocker of ['hard', 'soft'] as const) {
    it(`${blocker}-quota refusals count the reset down across a three-second notification`, async () => {
      let wall = FIXED_NOW
      const date = spyOn(Date, 'now').mockImplementation(() => wall)
      const pool = makePool(2)
      for (const account of pool.getAccounts()) {
        if (blocker === 'hard') {
          pool.markRateLimited(account, 10_000, 'gemini', 'gemini-3-flash')
        } else {
          pool.updateQuotaCache(
            account.index,
            {
              gemini: {
                remainingFraction: 0.1,
                resetTime: new Date(wall + 10_000).toISOString(),
                modelCount: 1,
              },
            },
            account.parts.refreshToken,
          )
        }
      }
      const h = harness({
        pool,
        respond: async () => okJson(),
        config: {
          quiet_mode: false,
          max_rate_limit_wait_seconds: 1,
          soft_quota_threshold_percent: 80,
        },
        notify: async () => {
          wall += 3_000
        },
      })
      const executor = createRequestExecutor(h.deps)
      try {
        const response = await executor.execute(NON_STREAM_URL, CHAT_INIT())
        expect(response.status).toBe(412)
        expect(h.calls).toHaveLength(0)
        expect(wall).toBe(FIXED_NOW + 3_000)
        expect(response.headers.get('Retry-After')).toBe('7')
        const body = (await response.json()) as { error: { message: string } }
        expect(body.error.message).toContain('Quota resets in 7s.')
      } finally {
        await executor.dispose()
        date.mockRestore()
      }
    })
  }
})

describe('createRequestExecutor eligible-pool wait calculation', () => {
  const killswitch50 = {
    get: () => ({
      killswitch: { enabled: true, minimum_remaining_percent: 50 },
      log_level: 'info' as const,
    }),
  }

  it('excludes killswitched short-timer account and refuses based on allowed longer-timer exceeding max_rate_limit_wait_seconds', async () => {
    const wall = FIXED_NOW
    const date = spyOn(Date, 'now').mockImplementation(() => wall)
    const pool = makePool(2)
    const [account0, account1] = pool.getAccounts() as [
      ManagedAccount,
      ManagedAccount,
    ]
    // Account 0: short wait (2s), but killswitched (10% remaining vs 50% threshold)
    pool.markRateLimited(account0, 2_000, 'gemini', 'gemini-3-flash')
    pool.updateQuotaCache(
      0,
      {
        gemini: {
          remainingFraction: 0.1,
          resetTime: new Date(wall + 3_600_000).toISOString(),
          modelCount: 1,
        },
      },
      account0.parts.refreshToken,
    )
    // Account 1: longer wait (10s), allowed by killswitch (80% remaining)
    pool.markRateLimited(account1, 10_000, 'gemini', 'gemini-3-flash')
    pool.updateQuotaCache(
      1,
      {
        gemini: {
          remainingFraction: 0.8,
          resetTime: new Date(wall + 3_600_000).toISOString(),
          modelCount: 1,
        },
      },
      account1.parts.refreshToken,
    )

    const h = harness({
      pool,
      respond: async () => okJson(),
      config: { max_rate_limit_wait_seconds: 5 },
    })
    const executor = createRequestExecutor({
      ...h.deps,
      operatorSettings: killswitch50,
    })
    try {
      // If account 0 were considered, wait would be 2s <= 5s (wait permitted).
      // Since account 0 is killswitch-excluded, eligible pool wait is 10s > 5s (refused).
      const response = await executor.execute(NON_STREAM_URL, CHAT_INIT())
      expect(response.status).toBe(412)
      expect(response.headers.get('Retry-After')).toBe('10')
      const body = (await response.json()) as {
        error: { message: string; status: string }
      }
      expect(body.error.status).toBe('FAILED_PRECONDITION')
      expect(body.error.message).toContain('Quota resets in 10s.')
      expect(h.calls).toHaveLength(0)
    } finally {
      date.mockRestore()
      await executor.dispose()
    }
  })

  it('excludes killswitched short-timer account and performs actual wait for allowed longer-timer', async () => {
    let wall = FIXED_NOW
    const date = spyOn(Date, 'now').mockImplementation(() => wall)
    const clock = deadlineClock()
    const pool = makePool(2)
    const [account0, account1] = pool.getAccounts() as [
      ManagedAccount,
      ManagedAccount,
    ]
    pool.markRateLimited(account0, 2_000, 'gemini', 'gemini-3-flash')
    pool.updateQuotaCache(
      0,
      {
        gemini: {
          remainingFraction: 0.1,
          resetTime: new Date(wall + 3_600_000).toISOString(),
          modelCount: 1,
        },
      },
      account0.parts.refreshToken,
    )
    pool.markRateLimited(account1, 6_000, 'gemini', 'gemini-3-flash')

    const delays: number[] = []
    const real = globalThis.setTimeout
    const timer = spyOn(globalThis, 'setTimeout').mockImplementation(((
      callback: () => void,
      delay: number,
    ) => {
      const handle = real(() => {}, 2 ** 30)
      handle.unref()
      queueMicrotask(() => {
        clearTimeout(handle)
        delays.push(delay)
        wall += delay
        clock.advance(delay)
        callback()
      })
      return handle
    }) as typeof setTimeout)

    const h = harness({
      pool,
      respond: async () => okJson(),
      config: { max_rate_limit_wait_seconds: 10 },
    })
    Object.assign(h.deps, { preResponseClock: clock })
    const save = spyOn(h.pool, 'requestSaveToDisk').mockImplementation(() => {})
    const executor = createRequestExecutor({
      ...h.deps,
      operatorSettings: killswitch50,
    })
    try {
      // Waiting is allowed (6s <= 10s). The actual wait performed must be 6s, not 2s.
      const response = await executor.execute(NON_STREAM_URL, CHAT_INIT())
      expect(response.status).toBe(200)
      expect(delays).toEqual([6_000])
      expect(h.calls).toHaveLength(1)
    } finally {
      save.mockRestore()
      timer.mockRestore()
      date.mockRestore()
      await executor.dispose()
    }
  })

  it('excludes model-unavailable short-timer account from pool wait and refuses on allowed longer-timer', async () => {
    const wall = FIXED_NOW
    const date = spyOn(Date, 'now').mockImplementation(() => wall)
    const pool = makePool(2)
    const [account0, account1] = pool.getAccounts() as [
      ManagedAccount,
      ManagedAccount,
    ]
    // Account 1 rate limited for 10s
    pool.markRateLimited(account1, 10_000, 'gemini', 'gemini-3-flash')

    const h = harness({
      pool,
      respond: async (_call, index) => {
        if (index === 0) {
          // Account 0 returns model unavailable (NOT_FOUND 404) on its first attempt,
          // then gets marked with a short 2s rate limit
          pool.markRateLimited(account0, 2_000, 'gemini', 'gemini-3-flash')
          return new Response(
            JSON.stringify({ error: { status: 'NOT_FOUND' } }),
            { status: 404, headers: { 'Content-Type': 'application/json' } },
          )
        }
        return okJson()
      },
      config: { max_rate_limit_wait_seconds: 5 },
    })
    const executor = createRequestExecutor(h.deps)
    try {
      // First attempt on account 0 marks it model-unavailable for this request.
      // Account 0 also has a 2s rate-limit. Account 1 has a 10s rate-limit.
      // The pool wait calculation must exclude account 0 (model-unavailable for this request)
      // and base min wait on account 1 (10s > 5s max wait -> 412 refusal).
      const response = await executor.execute(NON_STREAM_URL, CHAT_INIT())
      expect(response.status).toBe(412)
      expect(response.headers.get('Retry-After')).toBe('10')
      const body = (await response.json()) as { error: { message: string } }
      expect(body.error.message).toContain('Quota resets in 10s.')
    } finally {
      date.mockRestore()
      await executor.dispose()
    }
  })

  it('factors in cooldown originating from another family or model into pool wait without inventing a quota reset on refusal', async () => {
    const wall = FIXED_NOW
    const date = spyOn(Date, 'now').mockImplementation(() => wall)
    const pool = makePool(1)
    const [account] = pool.getAccounts() as [ManagedAccount]
    // Account has no quota rate limits on gemini, but is cooling down from a previous network error / Claude failure
    pool.markAccountCoolingDown(account, 8_000, 'network-error')

    const h = harness({
      pool,
      respond: async () => okJson(),
      config: { max_rate_limit_wait_seconds: 4 },
    })
    const executor = createRequestExecutor(h.deps)
    try {
      // Request for gemini: wait is 8s > 4s max wait -> refused
      const response = await executor.execute(NON_STREAM_URL, CHAT_INIT())
      expect(response.status).toBe(412)
      // Cooldown is not quota: refusal must not invent a quota reset header or clause
      expect(response.headers.get('Retry-After')).toBeNull()
      const body = (await response.json()) as {
        error: { message: string; status: string }
      }
      expect(body.error.status).toBe('FAILED_PRECONDITION')
      expect(body.error.message).not.toContain('Quota resets in')

      // Cooldown wait is truthfully visible when querying cooldown-aware helper, but 0 on pure quota helper:
      expect(pool.getMinWaitTimeForFamily('gemini', null, null, true)).toBe(
        8_000,
      )
      expect(pool.getMinWaitTimeForFamily('gemini', null, null, false)).toBe(0)
    } finally {
      date.mockRestore()
      await executor.dispose()
    }
  })

  it('A under/hard10 B soft2 => 2s wait and succeeds upon refreshing quota observation at recovery', async () => {
    let wall = FIXED_NOW
    const date = spyOn(Date, 'now').mockImplementation(() => wall)
    const clock = deadlineClock()
    const pool = makePool(2)
    const [account0, account1] = pool.getAccounts() as [
      ManagedAccount,
      ManagedAccount,
    ]
    // Account 0: under soft quota, hard rate-limited for 10s
    pool.markRateLimited(account0, 10_000, 'gemini', 'gemini-3-flash')
    // Account 1: over soft quota (90% >= 80%), reset in 2s (2000ms), no hard timer
    pool.updateQuotaCache(
      1,
      {
        gemini: {
          remainingFraction: 0.1,
          resetTime: new Date(wall + 2_000).toISOString(),
          modelCount: 1,
        },
      },
      account1.parts.refreshToken,
    )

    const delays: number[] = []
    const real = globalThis.setTimeout
    const timer = spyOn(globalThis, 'setTimeout').mockImplementation(((
      callback: () => void,
      delay: number,
    ) => {
      const handle = real(() => {}, 2 ** 30)
      handle.unref()
      queueMicrotask(() => {
        clearTimeout(handle)
        delays.push(delay)
        wall += delay
        clock.advance(delay)
        // Refresh quota observation at recovery timestamp:
        pool.updateQuotaCache(
          1,
          {
            gemini: {
              remainingFraction: 1,
              modelCount: 1,
            },
          },
          account1.parts.refreshToken,
        )
        callback()
      })
      return handle
    }) as typeof setTimeout)

    const h = harness({
      pool,
      respond: async () => okJson(),
      config: {
        max_rate_limit_wait_seconds: 5,
        soft_quota_threshold_percent: 80,
      },
    })
    Object.assign(h.deps, { preResponseClock: clock })
    const save = spyOn(h.pool, 'requestSaveToDisk').mockImplementation(() => {})
    const executor = createRequestExecutor(h.deps)
    try {
      const response = await executor.execute(NON_STREAM_URL, CHAT_INIT())
      expect(response.status).toBe(200)
      expect(delays).toEqual([2_000])
      expect(h.calls).toHaveLength(1)
    } finally {
      save.mockRestore()
      timer.mockRestore()
      date.mockRestore()
      await executor.dispose()
    }
  })

  it('A hard10+soft1h B soft1 => 1s wait and succeeds', async () => {
    let wall = FIXED_NOW
    const date = spyOn(Date, 'now').mockImplementation(() => wall)
    const clock = deadlineClock()
    const pool = makePool(2)
    const [account0, account1] = pool.getAccounts() as [
      ManagedAccount,
      ManagedAccount,
    ]
    // Account 0: rate-limited for 10s AND soft reset in 1 hour
    pool.markRateLimited(account0, 10_000, 'gemini', 'gemini-3-flash')
    pool.updateQuotaCache(
      0,
      {
        gemini: {
          remainingFraction: 0.1,
          resetTime: new Date(wall + 3_600_000).toISOString(),
          modelCount: 1,
        },
      },
      account0.parts.refreshToken,
    )

    // Account 1: no hard rate-limit, over soft quota with reset in 1s (1000ms)
    pool.updateQuotaCache(
      1,
      {
        gemini: {
          remainingFraction: 0.1,
          resetTime: new Date(wall + 1_000).toISOString(),
          modelCount: 1,
        },
      },
      account1.parts.refreshToken,
    )

    const delays: number[] = []
    const real = globalThis.setTimeout
    const timer = spyOn(globalThis, 'setTimeout').mockImplementation(((
      callback: () => void,
      delay: number,
    ) => {
      const handle = real(() => {}, 2 ** 30)
      handle.unref()
      queueMicrotask(() => {
        clearTimeout(handle)
        delays.push(delay)
        wall += delay
        clock.advance(delay)
        // Refresh quota observation on account 1 at recovery timestamp:
        pool.updateQuotaCache(
          1,
          {
            gemini: {
              remainingFraction: 1,
              modelCount: 1,
            },
          },
          account1.parts.refreshToken,
        )
        callback()
      })
      return handle
    }) as typeof setTimeout)

    const h = harness({
      pool,
      respond: async () => okJson(),
      config: {
        max_rate_limit_wait_seconds: 5,
        soft_quota_threshold_percent: 80,
      },
    })
    Object.assign(h.deps, { preResponseClock: clock })
    const save = spyOn(h.pool, 'requestSaveToDisk').mockImplementation(() => {})
    const executor = createRequestExecutor(h.deps)
    try {
      const response = await executor.execute(NON_STREAM_URL, CHAT_INIT())
      expect(response.status).toBe(200)
      expect(delays).toEqual([1_000])
      expect(h.calls).toHaveLength(1)
    } finally {
      save.mockRestore()
      timer.mockRestore()
      date.mockRestore()
      await executor.dispose()
    }
  })

  it('immediately refuses an all-soft-quota pool with cooldown beyond max wait, shows an unknown-reset error notice, and omits reset metadata', async () => {
    const wall = FIXED_NOW
    const date = spyOn(Date, 'now').mockImplementation(() => wall)
    const pool = makePool(2)
    const [account0, account1] = pool.getAccounts() as [
      ManagedAccount,
      ManagedAccount,
    ]
    // Account 0: over soft quota (reset in 2s), and active cooldown for 8s
    pool.markAccountCoolingDown(account0, 8_000, 'network-error')
    pool.updateQuotaCache(
      0,
      {
        gemini: {
          remainingFraction: 0.1,
          resetTime: new Date(wall + 2_000).toISOString(),
          modelCount: 1,
        },
      },
      account0.parts.refreshToken,
    )
    // Account 1: over soft quota (reset in 20s)
    pool.updateQuotaCache(
      1,
      {
        gemini: {
          remainingFraction: 0.1,
          resetTime: new Date(wall + 20_000).toISOString(),
          modelCount: 1,
        },
      },
      account1.parts.refreshToken,
    )

    const toasts: string[] = []
    const h = harness({
      pool,
      respond: async () => okJson(),
      config: {
        quiet_mode: false,
        max_rate_limit_wait_seconds: 4,
        soft_quota_threshold_percent: 80,
      },
      notify: async (msg) => {
        toasts.push(msg)
      },
    })
    const executor = createRequestExecutor(h.deps)
    try {
      // Combined delay is min(max(8s, 2s), 20s) = 8s. Max wait is 4s -> refused
      const response = await executor.execute(NON_STREAM_URL, CHAT_INIT())
      expect(response.status).toBe(412)
      expect(response.headers.get('Retry-After')).toBeNull()
      const body = (await response.json()) as {
        error: { message: string; status: string }
      }
      expect(body.error.status).toBe('FAILED_PRECONDITION')
      expect(body.error.message).not.toContain('Quota resets in')
      expect(toasts.some((t) => t.includes('Resets in unknown.'))).toBe(true)
    } finally {
      date.mockRestore()
      await executor.dispose()
    }
  })

  it('waits for combined 8s cooldown-maximized delay across accounts within max wait, shows waiting toast, and succeeds after quota refresh', async () => {
    let wall = FIXED_NOW
    const date = spyOn(Date, 'now').mockImplementation(() => wall)
    const clock = deadlineClock()
    const pool = makePool(2)
    const [account0, account1] = pool.getAccounts() as [
      ManagedAccount,
      ManagedAccount,
    ]
    // Account 0: over soft quota (reset in 2s), and active cooldown for 8s -> delay max(2s, 8s) = 8s
    pool.markAccountCoolingDown(account0, 8_000, 'network-error')
    pool.updateQuotaCache(
      0,
      {
        gemini: {
          remainingFraction: 0.1,
          resetTime: new Date(wall + 2_000).toISOString(),
          modelCount: 1,
        },
      },
      account0.parts.refreshToken,
    )
    // Account 1: over soft quota (reset in 20s) -> delay 20s
    pool.updateQuotaCache(
      1,
      {
        gemini: {
          remainingFraction: 0.1,
          resetTime: new Date(wall + 20_000).toISOString(),
          modelCount: 1,
        },
      },
      account1.parts.refreshToken,
    )
    // Combined pool wait: min(max(2s, 8s), 20s) = exact 8s

    const delays: number[] = []
    const toasts: string[] = []
    const real = globalThis.setTimeout
    const timer = spyOn(globalThis, 'setTimeout').mockImplementation(((
      callback: () => void,
      delay: number,
    ) => {
      const handle = real(() => {}, 2 ** 30)
      handle.unref()
      queueMicrotask(() => {
        clearTimeout(handle)
        delays.push(delay)
        wall += delay
        clock.advance(delay)
        // Refresh quota observation on recovering account at recovery timestamp:
        pool.updateQuotaCache(
          0,
          {
            gemini: {
              remainingFraction: 1,
              modelCount: 1,
            },
          },
          account0.parts.refreshToken,
        )
        callback()
      })
      return handle
    }) as typeof setTimeout)

    const h = harness({
      pool,
      respond: async () => okJson(),
      config: {
        quiet_mode: false,
        max_rate_limit_wait_seconds: 10,
        soft_quota_threshold_percent: 80,
        toast_scope: 'all',
      },
      notify: async (msg) => {
        toasts.push(msg)
      },
    })
    Object.assign(h.deps, { preResponseClock: clock })
    const save = spyOn(h.pool, 'requestSaveToDisk').mockImplementation(() => {})
    const executor = createRequestExecutor(h.deps)
    try {
      const response = await executor.execute(NON_STREAM_URL, CHAT_INIT())
      expect(response.status).toBe(200)
      expect(delays).toEqual([8_000])
      expect(toasts).toEqual([
        'Waiting 8s for an available Antigravity account.',
        'Using account 1 of 2.',
      ])
      expect(h.calls).toHaveLength(1)
    } finally {
      save.mockRestore()
      timer.mockRestore()
      date.mockRestore()
      await executor.dispose()
    }
  })

  it('under/cooldown8 vs soft1h => refused with NO 1h metadata', async () => {
    const wall = FIXED_NOW
    const date = spyOn(Date, 'now').mockImplementation(() => wall)
    const pool = makePool(2)
    const [account0, account1] = pool.getAccounts() as [
      ManagedAccount,
      ManagedAccount,
    ]
    // Account 0: under soft quota, cooling down for 8s
    pool.markAccountCoolingDown(account0, 8_000, 'network-error')
    // Account 1: over soft quota with reset in 1 hour
    pool.updateQuotaCache(
      1,
      {
        gemini: {
          remainingFraction: 0.1,
          resetTime: new Date(wall + 3_600_000).toISOString(),
          modelCount: 1,
        },
      },
      account1.parts.refreshToken,
    )

    const h = harness({
      pool,
      respond: async () => okJson(),
      config: {
        max_rate_limit_wait_seconds: 4,
        soft_quota_threshold_percent: 80,
      },
    })
    const executor = createRequestExecutor(h.deps)
    try {
      const response = await executor.execute(NON_STREAM_URL, CHAT_INIT())
      expect(response.status).toBe(412)
      expect(response.headers.get('Retry-After')).toBeNull()
      const body = (await response.json()) as {
        error: { message: string }
      }
      expect(body.error.message).not.toContain('Quota resets in')
    } finally {
      date.mockRestore()
      await executor.dispose()
    }
  })

  it('same account hard2+cooldown8 => refused with NO 2s metadata', async () => {
    const wall = FIXED_NOW
    const date = spyOn(Date, 'now').mockImplementation(() => wall)
    const pool = makePool(1)
    const [account0] = pool.getAccounts() as [ManagedAccount]
    pool.markRateLimited(account0, 2_000, 'gemini', 'gemini-3-flash')
    pool.markAccountCoolingDown(account0, 8_000, 'network-error')

    const h = harness({
      pool,
      respond: async () => okJson(),
      config: {
        max_rate_limit_wait_seconds: 1,
      },
    })
    const executor = createRequestExecutor(h.deps)
    try {
      const response = await executor.execute(NON_STREAM_URL, CHAT_INIT())
      expect(response.status).toBe(412)
      expect(response.headers.get('Retry-After')).toBeNull()
      const body = (await response.json()) as {
        error: { message: string }
      }
      expect(body.error.message).not.toContain('Quota resets in')
    } finally {
      date.mockRestore()
      await executor.dispose()
    }
  })

  it('performs actual wait for cooldown originating from another model or family when within max_rate_limit_wait_seconds', async () => {
    let wall = FIXED_NOW
    const date = spyOn(Date, 'now').mockImplementation(() => wall)
    const clock = deadlineClock()
    const pool = makePool(1)
    const [account] = pool.getAccounts() as [ManagedAccount]
    // Account has a 2s rate-limit on claude (another family) and a 6s cooldown
    pool.markRateLimited(account, 2_000, 'claude', 'claude-sonnet-4-5')
    pool.markAccountCoolingDown(account, 6_000, 'network-error')

    const delays: number[] = []
    const real = globalThis.setTimeout
    const timer = spyOn(globalThis, 'setTimeout').mockImplementation(((
      callback: () => void,
      delay: number,
    ) => {
      const handle = real(() => {}, 2 ** 30)
      handle.unref()
      queueMicrotask(() => {
        clearTimeout(handle)
        delays.push(delay)
        wall += delay
        clock.advance(delay)
        callback()
      })
      return handle
    }) as typeof setTimeout)

    const h = harness({
      pool,
      respond: async () => okJson(),
      config: { max_rate_limit_wait_seconds: 10 },
    })
    Object.assign(h.deps, { preResponseClock: clock })
    const save = spyOn(h.pool, 'requestSaveToDisk').mockImplementation(() => {})
    const executor = createRequestExecutor(h.deps)
    try {
      const response = await executor.execute(NON_STREAM_URL, CHAT_INIT())
      expect(response.status).toBe(200)
      expect(delays).toEqual([6_000])
      expect(h.calls).toHaveLength(1)
    } finally {
      save.mockRestore()
      timer.mockRestore()
      date.mockRestore()
      await executor.dispose()
    }
  })

  it('immediately refuses with 412 when all accounts in pool are excluded (empty eligible set)', async () => {
    const pool = makePool(1)
    const [account] = pool.getAccounts() as [ManagedAccount]
    account.accountIneligible = true

    const h = harness({ pool, respond: async () => okJson() })
    const executor = createRequestExecutor(h.deps)
    try {
      const response = await executor.execute(NON_STREAM_URL, CHAT_INIT())
      expect(response.status).toBe(412)
      expect(h.calls).toHaveLength(0)
    } finally {
      await executor.dispose()
    }
  })
})

describe('createRequestExecutor per-request sender', () => {
  it("sends through the request's own raw sender with request-specific cancellation", async () => {
    const controller = new AbortController()
    const h = harness({
      respond: async () => {
        throw new Error('location transport must not be used')
      },
    })
    const sent: TransportCall[] = []
    const executor = createRequestExecutor(h.deps)
    try {
      const response = await executor.execute(
        NON_STREAM_URL,
        CHAT_INIT(controller.signal),
        {
          session: { sessionId: 'ga-session', parentSessionId: null },
          transport: async (url, init, options) => {
            sent.push({ url, init, options })
            return okJson()
          },
        },
      )
      expect(response.status).toBe(200)
      expect(h.calls).toHaveLength(0)
      expect(sent).toHaveLength(1)
      expect(sent[0]?.options?.signal).toBeInstanceOf(AbortSignal)
      expect(sent[0]?.options?.signal?.aborted).toBe(false)
      await response.text()
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
      expect(new URL(sent[0]?.url ?? '').origin).toBe(
        ANTIGRAVITY_ENDPOINT_FALLBACKS[0],
      )
    } finally {
      await executor.dispose()
    }
  })
})

describe('createRequestExecutor cancellation and overflow', () => {
  it('propagates the caller exact abort reason to an admitted physical send', async () => {
    const controller = new AbortController()
    const reason = new Error('caller cancelled the physical send')
    let start: () => void = () => {}
    const started = new Promise<void>((resolve) => {
      start = resolve
    })
    let physicalReason: unknown
    const h = harness({
      respond: async (call) => {
        const signal = call.options?.signal
        if (!signal) throw new Error('Physical send requires a signal')
        start()
        return new Promise<Response>((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => {
              physicalReason = signal.reason
              reject(signal.reason)
            },
            { once: true },
          )
        })
      },
    })
    const executor = createRequestExecutor(h.deps)
    const outcome = executor
      .execute(NON_STREAM_URL, CHAT_INIT(controller.signal))
      .then(
        (value) => ({ kind: 'response' as const, value }),
        (error: unknown) => ({ kind: 'error' as const, error }),
      )
    try {
      await started
      controller.abort(reason)
      expect(physicalReason).toBe(reason)
      expect(await outcome).toEqual({ kind: 'error', error: reason })
      expect(h.calls).toHaveLength(1)
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
    } finally {
      await executor.dispose()
      await outcome
    }
  })

  it('final shutdown aborts physical I/O and waits for its cleanup', async () => {
    const controller = new AbortController()
    let start: () => void = () => {}
    let release: () => void = () => {}
    let aborted: () => void = () => {}
    const started = new Promise<void>((resolve) => {
      start = resolve
    })
    const heldCleanup = new Promise<void>((resolve) => {
      release = resolve
    })
    const shutdownObserved = new Promise<void>((resolve) => {
      aborted = resolve
    })
    let physicalReason: unknown
    let cleaned = false
    const h = harness({
      respond: async (call) => {
        const signal = call.options?.signal
        if (!signal) throw new Error('Physical send requires a signal')
        start()
        return new Promise<Response>((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => {
              physicalReason = signal.reason
              aborted()
              void heldCleanup.then(() => {
                cleaned = true
                reject(signal.reason)
              })
            },
            { once: true },
          )
        })
      },
    })
    const executor = createRequestExecutor(h.deps)
    const outcome = executor
      .execute(NON_STREAM_URL, CHAT_INIT(controller.signal))
      .then(
        (value) => ({ kind: 'response' as const, value }),
        (error: unknown) => ({ kind: 'error' as const, error }),
      )
    try {
      await started
      let closed = false
      const disposal = executor.dispose()
      void disposal.then(() => {
        closed = true
      })
      expect(physicalReason).toBeInstanceOf(Error)
      await shutdownObserved
      expect(physicalReason).toMatchObject({
        id: 'cancelled',
        message: 'Antigravity request cancelled.',
      })
      expect(controller.signal.aborted).toBe(false)
      expect(cleaned).toBe(false)
      expect(closed).toBe(false)
      release()
      await disposal
      expect(cleaned).toBe(true)
      expect(await outcome).toEqual({ kind: 'error', error: physicalReason })
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
    } finally {
      release()
      controller.abort(new Error('Test fixture cleanup'))
      await executor.dispose()
      await outcome
    }
  })

  it('retirement keeps an admitted send and its body, refuses new requests, and resolves after both finish', async () => {
    let start: () => void = () => {}
    const started = new Promise<void>((resolve) => {
      start = resolve
    })
    let respond: () => void = () => {}
    const responded = new Promise<void>((resolve) => {
      respond = resolve
    })
    const held = heldSse('retired-first', 'retired-last')
    let physicalAborted = false
    const h = harness({
      respond: async (call) => {
        call.options?.signal?.addEventListener('abort', () => {
          physicalAborted = true
        })
        start()
        await responded
        return held.response
      },
    })
    const executor = createRequestExecutor(h.deps)
    const outcome = executor.execute(STREAM_URL, CHAT_INIT()).then(
      (response) => ({ kind: 'response' as const, response }),
      (error: unknown) => ({ kind: 'error' as const, error }),
    )
    try {
      await started
      let retired = false
      const retirement = executor.retire()
      void retirement.then(() => {
        retired = true
      })
      // Observed rather than awaited: a request the retired executor wrongly
      // admitted would wait on the held send below.
      const refused = executor.execute(STREAM_URL, CHAT_INIT()).then(
        () => 'sent',
        (error: unknown) => (error instanceof Error ? error.message : error),
      )

      respond()
      expect(await refused).toBe('The Antigravity request executor is retired')
      const result = await outcome
      if (result.kind !== 'response') throw result.error
      expect(h.calls).toHaveLength(1)
      const reader = result.response.body?.getReader()
      if (!reader) throw new Error('The stream has no body')
      expect(await readFirstEvent(reader)).toContain('retired-first')
      expect(retired).toBe(false)
      held.finish()
      expect(await readRest(reader)).toContain('retired-last')
      await retirement
      expect(retired).toBe(true)
      expect(physicalAborted).toBe(false)
      expect(held.cancelled()).toBe(false)
    } finally {
      respond()
      held.finish()
      await executor.dispose()
      await outcome
    }
  })

  it('disposal after retirement aborts the retired body and ends the retirement', async () => {
    const held = heldSse('retired-first', 'never-sent')
    const h = harness({ respond: async () => held.response })
    const executor = createRequestExecutor(h.deps)
    try {
      const response = await executor.execute(STREAM_URL, CHAT_INIT())
      const reader = response.body?.getReader()
      if (!reader) throw new Error('The stream has no body')
      expect(await readFirstEvent(reader)).toContain('retired-first')
      const nextRead = observeRead(reader)
      let retired = false
      const retirement = executor.retire()
      void retirement.then(() => {
        retired = true
      })
      await Promise.resolve()
      expect(retired).toBe(false)

      await executor.dispose()
      expect(await nextRead).toMatchObject({
        kind: 'error',
        error: { id: 'cancelled', message: 'Antigravity request cancelled.' },
      })
      await retirement
      expect(retired).toBe(true)
      expect(held.cancelled()).toBe(true)
    } finally {
      held.finish()
      await executor.dispose()
    }
  })

  it('an authority transition does not abort the physical send but refuses its result and the next local request', async () => {
    const controller = new AbortController()
    let authority: 'local' | 'vault' = 'local'
    let start: () => void = () => {}
    let release: () => void = () => {}
    const started = new Promise<void>((resolve) => {
      start = resolve
    })
    const heldSend = new Promise<void>((resolve) => {
      release = resolve
    })
    const h = harness({
      respond: async () => {
        start()
        await heldSend
        return okJson()
      },
    })
    const executor = createRequestExecutor({
      ...h.deps,
      assertAdmission: async () => {
        if (authority !== 'local')
          throw new EngineRefusalError('authority_changed')
      },
    })
    const pending = executor.execute(
      NON_STREAM_URL,
      CHAT_INIT(controller.signal),
    )
    const outcome = pending.then(
      (value) => ({ kind: 'response' as const, value }),
      (error: unknown) => ({ kind: 'error' as const, error }),
    )
    try {
      await started
      authority = 'vault'
      expect(h.calls[0]?.options?.signal?.aborted).toBe(false)
      release()
      await expect(pending).rejects.toMatchObject({
        id: 'authority_changed',
        message:
          'Antigravity credential authority changed. No further local account operations were performed.',
      })
      await expect(
        executor.execute(NON_STREAM_URL, CHAT_INIT(controller.signal)),
      ).rejects.toMatchObject({
        id: 'authority_changed',
        message:
          'Antigravity credential authority changed. No further local account operations were performed.',
      })
      expect(h.calls).toHaveLength(1)
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
    } finally {
      release()
      await executor.dispose()
      await outcome
    }
  })

  // Cancellation during backoff must preserve the caller's reason and
  // prevent a later endpoint attempt from doing network I/O.
  it('rejects with the abort reason when cancelled during a retry wait', async () => {
    const controller = new AbortController()
    const reason = new Error('caller cancelled')
    const h = harness({
      respond: async (call) => {
        if (call.options?.signal?.aborted) throw call.options.signal.reason
        // Abort while the engine sleeps before the capacity retry.
        setTimeout(() => controller.abort(reason), 10)
        return new Response(
          JSON.stringify({
            error: {
              code: 503,
              message: 'No capacity available for model',
              details: [{ reason: 'MODEL_CAPACITY_EXHAUSTED' }],
            },
          }),
          { status: 503 },
        )
      },
    })
    const executor = createRequestExecutor(h.deps)
    try {
      await expect(
        executor.execute(NON_STREAM_URL, CHAT_INIT(controller.signal)),
      ).rejects.toBe(reason)
      expect(h.calls.length).toBeGreaterThanOrEqual(1)
      expect(h.calls.length).toBeLessThanOrEqual(
        ANTIGRAVITY_ENDPOINT_FALLBACKS.length,
      )
    } finally {
      await executor.dispose()
    }
  })

  it('returns a fixed context-overflow refusal without rotating', async () => {
    const pool = makePool(2)
    const payload =
      '{"error":{"code":400,"status":"INVALID_ARGUMENT","message":"Prompt is too long"}}'
    const original = new Response(payload, {
      status: 400,
      headers: { 'content-type': 'application/json', 'x-overflow': 'kept' },
    })
    const notices: string[] = []
    const h = harness({
      pool,
      respond: async () => original,
      notify: (message) => {
        notices.push(message)
        return undefined
      },
      config: { quiet_mode: false },
    })
    const executor = createRequestExecutor(h.deps)
    try {
      const response = await executor.execute(NON_STREAM_URL, CHAT_INIT())
      expect(response.headers.get('x-overflow')).toBeNull()
      await expectFixedRefusal(
        response,
        413,
        'INVALID_ARGUMENT',
        'Prompt is too long: context length exceeded.',
      )
      expect(h.calls).toHaveLength(1)
      expect(notices).toEqual([
        'Using account 1 of 2.',
        'Context too long - use /compact to reduce size',
      ])
      expect(pool.getAccounts().map((account) => account.enabled)).toEqual([
        true,
        true,
      ])
    } finally {
      await executor.dispose()
    }
  })
})

// =============================================================================
// OpenCode 1 runtime replacement
//
// The auth loader replaces its local request runtime after an account is added,
// on the first local requests after vault custody ends, and when the host runs
// the loader again. These cases compose the real loader with the real request
// executor over an owned account pool, so any abort they observe comes from the
// executor's own cancellation, not from a fixture.
// =============================================================================

type ReadOutcome =
  | { kind: 'chunk'; text: string }
  | { kind: 'done' }
  | { kind: 'error'; error: unknown }

const sseDecoder = new TextDecoder()

function sseEvent(text: string, finishReason?: 'STOP'): string {
  return `data: ${JSON.stringify({
    response: {
      candidates: [
        { content: { role: 'model', parts: [{ text }] }, finishReason },
      ],
    },
  })}\n\n`
}

/** An upstream SSE body that sends its first event and holds until `finish`. */
function heldSse(firstText: string, lastText: string) {
  let output: ReadableStreamDefaultController<Uint8Array> | undefined
  let cancelled = false
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      output = controller
      controller.enqueue(new TextEncoder().encode(sseEvent(firstText)))
    },
    cancel() {
      cancelled = true
    },
  })
  return {
    response: new Response(body, {
      headers: { 'content-type': 'text/event-stream' },
    }),
    /** Whether the reader of this upstream body cancelled it. */
    cancelled: () => cancelled,
    finish() {
      // A body the executor already cancelled refuses further events; the
      // test then reports what the reader observed instead.
      try {
        output?.enqueue(new TextEncoder().encode(sseEvent(lastText, 'STOP')))
        output?.close()
      } catch {}
    },
  }
}

function completeSse(text: string): Response {
  return new Response(sseEvent(text, 'STOP'), {
    headers: { 'content-type': 'text/event-stream' },
  })
}

function observeRead(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<ReadOutcome> {
  return reader.read().then(
    (next): ReadOutcome =>
      next.done
        ? { kind: 'done' }
        : { kind: 'chunk', text: sseDecoder.decode(next.value) },
    (error: unknown): ReadOutcome => ({ kind: 'error', error }),
  )
}

/**
 * Reads the transformed stream through the end of its first SSE event, so
 * the next read waits on the held upstream body.
 */
async function readFirstEvent(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<string> {
  let text = ''
  while (!text.endsWith('\n\n')) {
    const next = await reader.read()
    if (next.done) throw new Error(`The stream ended early after: ${text}`)
    text += sseDecoder.decode(next.value)
  }
  return text
}

async function readRest(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<string> {
  let text = ''
  for (;;) {
    const next = await reader.read()
    if (next.done) return text
    text += sseDecoder.decode(next.value)
  }
}

function chatInit(text: string): RequestInit {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text }] }] }),
  }
}

describe('OpenCode 1 runtime replacement with admitted streams', () => {
  const provider = {
    id: 'google',
    name: 'Google',
    source: 'custom',
    env: [],
    options: {},
    models: {},
  } as never
  const getAuth = (async () => ({
    type: 'oauth' as const,
    refresh: 'refresh-0|project-0|managed-0',
    access: 'access',
    expires: 100,
  })) as unknown as GetAuth

  type LoadedFetch = (
    input: RequestInfo | URL,
    init?: RequestInit,
  ) => Promise<Response>

  function runtimeLoader(options: {
    respond: (call: TransportCall) => Promise<Response>
    refresh?: (
      auth: OAuthAuthDetails,
      attempt: number,
    ) => Promise<OAuthAuthDetails | undefined>
    readAuthority?: () => Promise<EnrollmentAuthority>
    beforeLoad?: (loadNumber: number) => Promise<void>
    beforePublication?: () => Promise<void>
    quota?: (signal?: AbortSignal) => Promise<void>
    interceptor?: boolean
    config?: Partial<typeof DEFAULT_CONFIG>
    advisoryLogs?: string[]
  }) {
    const lifecycle = createPluginLifecycle({
      sessionRegistry: { clear() {} },
      shutdownDiskSignatureCache: async () => {},
      clearFetchState() {},
    })
    // Every loaded manager writes to one store, as the pool file is shared
    // by every manager loaded from it; each save is recorded in order.
    const store = memoryStore()
    const saves: Array<{ load: number; refreshTokens: string[] }> = []
    const events: string[] = []
    // Settles when the manager of each load (1-based) has been disposed.
    const disposed = new Map<number, Promise<void>>()
    let loadNumber = 0
    const loadAccountManager = mock(async () => {
      loadNumber += 1
      const load = loadNumber
      await options.beforeLoad?.(load)
      const pool = makePool(1, {
        ...store,
        saveMerged: async (path, next) => {
          saves.push({
            load,
            refreshTokens: next.accounts.map((entry) => entry.refreshToken),
          })
          return store.saveMerged(path, next)
        },
      })
      const dispose = pool.dispose.bind(pool)
      let markDisposed: () => void = () => {}
      disposed.set(
        load,
        new Promise<void>((resolve) => {
          markDisposed = resolve
        }),
      )
      pool.dispose = async () => {
        await dispose()
        events.push(`manager ${load} disposed`)
        markDisposed()
      }
      return pool as never
    })
    const runtimes: CoreAccountManager[] = []
    const loader = createAuthLoader({
      publishSidebar: async () => {},
      client: {
        auth: { set: mock(async () => {}) },
        tui: { showToast: mock(async () => {}) },
      } as never,
      providerId: 'google',
      config: { ...DEFAULT_CONFIG, proactive_token_refresh: false },
      lifecycle,
      ...(options.readAuthority && {
        readAuthority: options.readAuthority,
        createVaultFetch: async () => ({
          fetch: async () => new Response('vault-response'),
          dispose() {},
        }),
      }),
      createFetch: ({ accountManager }) => {
        runtimes.push(accountManager)
        const deps = harness({
          pool: accountManager,
          respond: options.respond,
          ...(options.refresh && { refresh: options.refresh }),
          config: {
            ...(options.quota ? { quota_refresh_interval_minutes: 1 } : {}),
            ...options.config,
          },
        }).deps
        const executor = createRequestExecutor({
          ...deps,
          logger: options.advisoryLogs
            ? {
                ...deps.logger,
                debug: (message) => {
                  options.advisoryLogs?.push(message)
                },
              }
            : deps.logger,
          credentials:
            deps.credentials.domain === 'local' && options.quota
              ? {
                  ...deps.credentials,
                  refreshQuotaAfterSuccess: (_account, _interval, signal) =>
                    options.quota!(signal),
                }
              : deps.credentials,
        })
        const quotaManager = createQuotaManager({
          keyOf: (account) => account.refreshToken,
          fetchAccountQuota: async (_account, signal) => {
            await options.quota?.(signal)
            return { index: 0, status: 'skipped' }
          },
        })
        if (options.interceptor) {
          for (const account of accountManager.getAccounts())
            accountManager.updateFromAuth(account, {
              type: 'oauth',
              access: 'access',
              refresh: `refresh-0|project-0|managed-0`,
              expires: Date.now() + 3_600_000,
            })
        }
        const interceptor = options.interceptor
          ? createFetchInterceptor({
              client: {
                auth: { set: async () => {} },
                tui: { showToast: async () => {} },
              } as never,
              directory: testRoot(),
              providerId: 'google',
              config: deps.config,
              accountManager: accountManager as never,
              accountSource: { kind: 'pool-file' },
              quotaManager,
              getAuth,
              agySessionRegistry: deps.sessions,
              agyTransport: async (url, init, transportOptions) =>
                options.respond({ url, init, options: transportOptions }),
              onRouting: () => {},
            })
          : undefined
        return {
          fetch: async (input, init, onResponseHandoff) => {
            const response = await (interceptor
              ? interceptor.fetch(input, init, onResponseHandoff)
              : executor.execute(input, init, { onResponseHandoff }))
            await options.beforePublication?.()
            return response
          },
          retire: () =>
            interceptor ? interceptor.retire() : executor.retire(),
          dispose: async () => {
            await interceptor?.dispose()
            await executor.dispose()
            await quotaManager.dispose()
          },
        }
      },
      dependencies: {
        openAccountStore: async () =>
          ({ status: 'initialization-required' }) as const,
        loadAccounts: async () => null,
        clearAccounts: async () => {},
        loadAccountManager,
      },
    })
    const load = async (): Promise<LoadedFetch> => {
      const loaded = await loader(getAuth, provider)
      if (!('fetch' in loaded) || typeof loaded.fetch !== 'function')
        throw new Error('The loader returned no fetch')
      return loaded.fetch as LoadedFetch
    }
    return {
      lifecycle,
      loader,
      load,
      loadAccountManager,
      runtimes,
      saves,
      events,
      disposed,
    }
  }

  it('starts V1 quota only after public fetch publication', async () => {
    const prepared = Promise.withResolvers<void>()
    const publication = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<void>()
    const events: string[] = []
    const h = runtimeLoader({
      interceptor: true,
      respond: async () => okJson(),
      beforePublication: async () => {
        prepared.resolve()
        await publication.promise
      },
      quota: async () => {
        events.push('quota')
        entered.resolve()
      },
    })
    try {
      const fetch = await h.load()
      const pending = fetch(NON_STREAM_URL, CHAT_INIT()).then((response) => {
        events.push('public')
        return response
      })
      await prepared.promise
      expect(events).toEqual([])
      publication.resolve()
      const response = await pending
      await entered.promise
      expect(events).toEqual(['public', 'quota'])
      expect(response.status).toBe(200)
      expect(await response.text()).toContain('hi')
    } finally {
      publication.resolve()
      await h.lifecycle.dispose()
    }
  })

  it('a retried 2xx starts quota only for the final published response', async () => {
    const retry = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    let sends = 0
    let quota = 0
    const h = runtimeLoader({
      interceptor: true,
      config: { empty_response_retry_delay_ms: 0 },
      respond: async () => {
        sends++
        if (sends === 1)
          return new Response('{"response":{"candidates":[]}}', {
            headers: { 'content-type': 'application/json' },
          })
        retry.resolve()
        await finish.promise
        return okJson()
      },
      quota: async () => {
        quota++
      },
    })
    try {
      const fetch = await h.load()
      const pending = fetch(NON_STREAM_URL, CHAT_INIT())
      await retry.promise
      expect(quota).toBe(0)
      finish.resolve()
      expect(await (await pending).text()).toContain('hi')
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(sends).toBe(2)
      expect(quota).toBe(1)
    } finally {
      finish.resolve()
      await h.lifecycle.dispose()
    }
  })

  for (const after of [false, true]) {
    it(`V1 cancellation ${after ? 'after' : 'before'} publication ${after ? 'aborts' : 'drops'} quota`, async () => {
      const prepared = Promise.withResolvers<void>()
      const publish = Promise.withResolvers<void>()
      const entered = Promise.withResolvers<void>()
      const aborted = Promise.withResolvers<void>()
      const controller = new AbortController()
      let entries = 0
      const h = runtimeLoader({
        interceptor: true,
        respond: async () => okJson(),
        beforePublication: async () => {
          prepared.resolve()
          await publish.promise
        },
        quota: async (signal) => {
          entries++
          entered.resolve()
          if (!signal) throw new Error('quota signal missing')
          if (signal.aborted) aborted.resolve()
          else
            signal.addEventListener('abort', () => aborted.resolve(), {
              once: true,
            })
          await aborted.promise
        },
      })
      try {
        const fetch = await h.load()
        // Use Request.signal, not only init.signal, to pin both fetch forms.
        const reply = fetch(
          new Request(NON_STREAM_URL, CHAT_INIT(controller.signal)),
        )
        await prepared.promise
        if (!after) controller.abort()
        publish.resolve()
        const response = await reply
        if (after) {
          await entered.promise
          expect(await response.text()).toContain('hi')
          controller.abort()
          await aborted.promise
        }
        await h.lifecycle.dispose()
        expect(entries).toBe(after ? 1 : 0)
      } finally {
        controller.abort()
        publish.resolve()
        await h.lifecycle.dispose()
      }
    })
  }

  for (const synchronous of [true, false]) {
    it(`absorbs ${synchronous ? 'throwing' : 'rejecting'} quota after V1 handoff without changing the reply`, async () => {
      const errors: unknown[] = []
      const onUnhandled = (error: unknown) => {
        errors.push(error)
      }
      process.on('unhandledRejection', onUnhandled)
      const entered = Promise.withResolvers<void>()
      const logs: string[] = []
      const h = runtimeLoader({
        respond: async () => okJson(),
        advisoryLogs: logs,
        quota: (signal) => {
          expect(signal?.aborted).toBe(false)
          entered.resolve()
          if (synchronous) throw new Error('private quota failure')
          return Promise.reject(new Error('private quota failure'))
        },
      })
      try {
        const fetch = await h.load()
        const response = await fetch(NON_STREAM_URL, CHAT_INIT())
        await entered.promise
        expect(response.status).toBe(200)
        expect(await response.text()).toContain('hi')
        await h.lifecycle.dispose()
        await new Promise<void>((resolve) => setImmediate(resolve))
        expect(errors).toEqual([])
        expect(
          logs.filter(
            (message) => message === 'post-response-advisory-work-failed',
          ),
        ).toHaveLength(1)
        expect(logs.join(' ')).not.toContain('private quota failure')
      } finally {
        await h.lifecycle.dispose()
        process.off('unhandledRejection', onUnhandled)
      }
    })
  }

  it('a reload keeps a stream admitted by the replaced runtime alive', async () => {
    const held = heldSse('first-part', 'last-part')
    let sends = 0
    const { lifecycle, loader, load, runtimes, events, disposed } =
      runtimeLoader({
        respond: async () =>
          sends++ === 0 ? held.response : completeSse('after-reload'),
      })
    try {
      const fetch = await load()
      const response = await fetch(STREAM_URL, chatInit('streaming'))
      const reader = response.body?.getReader()
      if (!reader) throw new Error('The stream has no body')
      expect(await readFirstEvent(reader)).toContain('first-part')
      let pendingRead: ReadOutcome | undefined
      const nextRead = observeRead(reader)
      void nextRead.then((outcome) => {
        pendingRead = outcome
      })

      // What the OAuth add flow does once the new account is persisted.
      await loader.reload(getAuth)
      expect(runtimes).toHaveLength(2)
      const fresh = await fetch(STREAM_URL, chatInit('after reload'))
      expect(await fresh.text()).toContain('after-reload')
      expect(sends).toBe(2)

      // The replaced manager stays open while its admitted stream is held.
      expect(pendingRead).toBeUndefined()
      expect(events).toEqual([])
      held.finish()
      expect(await nextRead).toMatchObject({
        kind: 'chunk',
        text: expect.stringContaining('last-part'),
      })
      // The stream then ends normally; the engine closes it with a usage
      // summary rather than an error.
      const rest = await readRest(reader)
      expect(rest).not.toContain('error')
      expect(held.cancelled()).toBe(false)

      // Only once that stream has finished is the replaced manager disposed;
      // the live one is not.
      await disposed.get(1)
      expect(events).toEqual(['manager 1 disposed'])
    } finally {
      held.finish()
      await lifecycle.dispose()
    }
    expect(events).toEqual(['manager 1 disposed', 'manager 2 disposed'])
  })

  it('a reload keeps a request admitted during its token refresh, then saves and sends the successor token', async () => {
    let releaseRefresh: () => void = () => {}
    const refreshHeld = new Promise<void>((resolve) => {
      releaseRefresh = resolve
    })
    let markRefreshStarted: () => void = () => {}
    const refreshStarted = new Promise<void>((resolve) => {
      markRefreshStarted = resolve
    })
    const sent: Array<{ prompt: string; authorization: string | null }> = []
    const { lifecycle, loader, load, saves, events, disposed } = runtimeLoader({
      refresh: async (auth, attempt) => {
        if (attempt > 1)
          return { ...auth, access: 'access-fresh', expires: FIXED_NOW * 2 }
        markRefreshStarted()
        await refreshHeld
        return {
          ...auth,
          refresh: 'refresh-0-successor|project-0|managed-0',
          access: 'access-successor',
          expires: FIXED_NOW * 2,
        }
      },
      respond: async (call) => {
        sent.push({
          prompt: String(call.init?.body).includes('during refresh')
            ? 'during refresh'
            : 'other',
          authorization: new Headers(call.init?.headers).get('authorization'),
        })
        return completeSse('refreshed-answer')
      },
    })
    try {
      const fetch = await load()
      const outcome = fetch(STREAM_URL, chatInit('during refresh')).then(
        async (response) => ({
          kind: 'response' as const,
          text: await response.text(),
        }),
        (error: unknown) => ({ kind: 'error' as const, error }),
      )
      await refreshStarted
      await loader.reload(getAuth)
      expect(events).toEqual([])

      releaseRefresh()
      expect(await outcome).toMatchObject({
        kind: 'response',
        text: expect.stringContaining('refreshed-answer'),
      })
      expect(sent).toEqual([
        { prompt: 'during refresh', authorization: 'Bearer access-successor' },
      ])
      await disposed.get(1)
      // The replaced manager saved the successor token of its admitted
      // request before it was disposed.
      expect(
        saves.some(
          (save) =>
            save.load === 1 &&
            save.refreshTokens.includes('refresh-0-successor'),
        ),
      ).toBe(true)
      expect(events).toEqual(['manager 1 disposed'])
    } finally {
      releaseRefresh()
      await lifecycle.dispose()
    }
  })

  it('two concurrent first local requests after vault custody reload the local runtime once', async () => {
    let authority: EnrollmentAuthority = 'vault'
    const held = heldSse('first-request-part', 'first-request-last')
    let releaseSecondLoad: () => void = () => {}
    const secondLoad = new Promise<void>((resolve) => {
      releaseSecondLoad = resolve
    })
    const { lifecycle, load, loadAccountManager, runtimes } = runtimeLoader({
      readAuthority: async () => authority,
      // A second load, if one happens, waits until the first request is
      // streaming, so the run shows what a second install does to it.
      beforeLoad: async (loadNumber) => {
        if (loadNumber > 1) await secondLoad
      },
      respond: async (call) =>
        String(call.init?.body).includes('first request')
          ? held.response
          : completeSse('second-request-answer'),
    })
    try {
      const fetch = await load()
      expect(
        await (await fetch(STREAM_URL, chatInit('under vault'))).text(),
      ).toBe('vault-response')

      authority = 'local'
      const first = fetch(STREAM_URL, chatInit('first request'))
      const second = fetch(STREAM_URL, chatInit('second request')).then(
        async (response) => ({
          kind: 'response' as const,
          text: await response.text(),
        }),
        (error: unknown) => ({ kind: 'error' as const, error }),
      )
      const response = await first
      const reader = response.body?.getReader()
      if (!reader) throw new Error('The stream has no body')
      expect(await readFirstEvent(reader)).toContain('first-request-part')
      let pendingRead: ReadOutcome | undefined
      const nextRead = observeRead(reader)
      void nextRead.then((outcome) => {
        pendingRead = outcome
      })

      releaseSecondLoad()
      expect(await second).toMatchObject({
        kind: 'response',
        text: expect.stringContaining('second-request-answer'),
      })
      const observed = {
        loads: loadAccountManager.mock.calls.length,
        runtimes: runtimes.length,
        firstStream: pendingRead,
      }
      expect(observed).toEqual({
        loads: 1,
        runtimes: 1,
        firstStream: undefined,
      })
      held.finish()
      expect(await nextRead).toMatchObject({
        kind: 'chunk',
        text: expect.stringContaining('first-request-last'),
      })
    } finally {
      releaseSecondLoad()
      held.finish()
      await lifecycle.dispose()
    }
  })

  it('final shutdown aborts a stream still held by a replaced runtime and waits for it', async () => {
    const held = heldSse('first-part', 'never-sent')
    let sends = 0
    const { lifecycle, loader, load, events } = runtimeLoader({
      respond: async () =>
        sends++ === 0 ? held.response : completeSse('after-reload'),
    })
    try {
      const fetch = await load()
      const response = await fetch(STREAM_URL, chatInit('streaming'))
      const reader = response.body?.getReader()
      if (!reader) throw new Error('The stream has no body')
      expect(await readFirstEvent(reader)).toContain('first-part')
      let pendingRead: ReadOutcome | undefined
      const nextRead = observeRead(reader)
      void nextRead.then((outcome) => {
        pendingRead = outcome
        events.push('stream settled')
      })
      await loader.reload(getAuth)
      expect(pendingRead).toBeUndefined()
      expect(held.cancelled()).toBe(false)

      await lifecycle.dispose()
      expect(pendingRead).toMatchObject({
        kind: 'error',
        error: { id: 'cancelled', message: 'Antigravity request cancelled.' },
      })
      // Shutdown cancelled the physical upstream body and waited for the
      // stream before disposing the manager it used, then the live one.
      expect(held.cancelled()).toBe(true)
      expect(events).toEqual([
        'stream settled',
        'manager 1 disposed',
        'manager 2 disposed',
      ])
      await expect(
        fetch(STREAM_URL, chatInit('after shutdown')),
      ).rejects.toThrow('The account loader is disposed')
      expect(sends).toBe(1)
    } finally {
      held.finish()
      await lifecycle.dispose()
    }
  })

  it('a replaced manager drains an admitted proactive refresh without saving after its queue stops', async () => {
    const lifecycle = createPluginLifecycle({
      sessionRegistry: { clear() {} },
      shutdownDiskSignatureCache: async () => {},
      clearFetchState() {},
    })
    const events: string[] = []
    const store = memoryStore()
    // A manager whose saves and disposal are recorded in `events`.
    const recordedPool = (name: string) => {
      const pool = makePool(1, {
        ...store,
        saveMerged: async (path, next) => {
          events.push(
            `${name} saved ${next.accounts.map((entry) => entry.refreshToken).join(',')}`,
          )
          return store.saveMerged(path, next)
        },
      })
      const dispose = pool.dispose.bind(pool)
      let markDisposed: () => void = () => {}
      const disposed = new Promise<void>((resolve) => {
        markDisposed = resolve
      })
      pool.dispose = async () => {
        await dispose()
        events.push(`${name} disposed`)
        markDisposed()
      }
      return { pool, disposed }
    }
    const first = recordedPool('manager 1')
    const second = recordedPool('manager 2')
    // The account's token expires within the queue's refresh window.
    const account = first.pool.getAccounts()[0]
    if (!account) throw new Error('The pool has no account')
    first.pool.updateFromAuth(account, {
      ...first.pool.toAuthDetails(account),
      access: 'access-expiring',
      expires: Date.now() + 60_000,
    })
    let releaseRefresh: () => void = () => {}
    const refreshHeld = new Promise<void>((resolve) => {
      releaseRefresh = resolve
    })
    let markRefreshStarted: () => void = () => {}
    const refreshStarted = new Promise<void>((resolve) => {
      markRefreshStarted = resolve
    })
    const queue = createLocationProactiveRefreshQueue(
      {
        logger: createLocationLogger({
          sinkEnabled: () => false,
        }).createLogger('proactive-refresh-test'),
        refreshToken: async (auth) => {
          markRefreshStarted()
          await refreshHeld
          return {
            ...auth,
            refresh: 'refresh-0-proactive|project-0|managed-0',
            access: 'access-proactive',
            expires: Date.now() + 3_600_000,
          }
        },
      },
      { enabled: true, bufferSeconds: 3600, checkIntervalSeconds: 0.001 },
    )
    queue.setAccountManager(first.pool)
    const firstExecutor = createRequestExecutor(
      harness({ pool: first.pool }).deps,
    )
    const secondExecutor = createRequestExecutor(
      harness({ pool: second.pool }).deps,
    )
    let firstRetirement: Promise<void> | undefined
    try {
      expect(
        await lifecycle.replaceAccountRuntime(first.pool as never, queue, {
          retire: () => {
            firstRetirement = firstExecutor.retire()
            return firstRetirement
          },
          dispose: () => firstExecutor.dispose(),
        }),
      ).toBe(true)
      queue.start()
      await refreshStarted

      // The replacement retires the first runtime, which has no admitted
      // request, while its queue is still inside the proactive refresh.
      const replaced = lifecycle.replaceAccountRuntime(
        second.pool as never,
        null,
        {
          retire: () => secondExecutor.retire(),
          dispose: () => secondExecutor.dispose(),
        },
      )
      await firstRetirement
      // Let a manager disposal that followed the request retirement alone
      // run before the refresh is released.
      await new Promise((resolve) => setTimeout(resolve, 0))
      const beforeRelease = [...events]

      releaseRefresh()
      expect(await replaced).toBe(true)
      await first.disposed
      expect({ beforeRelease, events }).toEqual({
        beforeRelease: [],
        events: ['manager 1 disposed'],
      })
    } finally {
      releaseRefresh()
      await queue.dispose()
      await lifecycle.dispose()
    }
  })
})

describe('retired Claude admission', () => {
  for (const model of [
    'antigravity-gemini-3.5-flash',
    'gemini-3-flash-agent',
    'gemini-3.5-flash-low',
    'gemini-3.5-flash-extra-low',
  ]) {
    it(`refuses retired Gemini 3.5 selection ${model} before any send`, async () => {
      const h = harness({
        config: { thinking_warmup: true, cache_warmup_on_switch: true },
        respond: async () => okJson(),
      })
      const executor = createRequestExecutor(h.deps)
      try {
        for (const options of [{}, { kind: 'primary' as const }]) {
          const response = await executor.execute(
            modelUrl(model),
            CHAT_INIT(),
            options,
          )
          expect(h.calls).toHaveLength(0)
          expect(h.refreshed).toHaveLength(0)
          expect(h.checkedGrants).toHaveLength(0)
          expect(response.status).toBe(412)
          const body = await response.json()
          expect(body).toEqual({
            error: {
              code: 412,
              status: 'FAILED_PRECONDITION',
              message:
                'This Antigravity model is no longer offered. Use Gemini 4 Neon (antigravity-gemini-4-neon), or Claude Sonnet 5.5 or Opus 5.5.',
            },
          })
          expect(
            body.error.message.replace(
              /Gemini 4 Neon \(antigravity-gemini-4-neon\)|Claude Sonnet 5\.5|Opus 5\.5/g,
              '',
            ),
          ).not.toMatch(/\d/)
          expect(JSON.stringify(body)).not.toMatch(/429|500|502|503|504|524/)
        }
      } finally {
        await executor.dispose()
      }
    })
  }

  it('refuses user selections before selection, refresh, warmup or physical send', async () => {
    const h = harness({
      config: { thinking_warmup: true, cache_warmup_on_switch: true },
      respond: async () => okJson(),
    })
    const executor = createRequestExecutor(h.deps)
    try {
      for (const model of [
        'claude-sonnet-4-6',
        'antigravity-claude-opus-4-6-thinking-high',
        'gemini-claude-sonnet-4-6-thinking',
        'gemini-3.1-pro',
        'gemini-3.1-pro-low',
        'gemini-3.1-pro-high',
        'gemini-pro-agent',
        'antigravity-gemini-3.1-pro',
        'antigravity-gemini-3.6-flash',
        'gemini-3.6-flash-low',
        'gemini-3.6-flash-medium',
        'gemini-3.6-flash-high',
        'antigravity-gemini-3.7-flash',
        'gemini-3.7-flash-low',
        'gemini-3.7-flash-medium',
        'gemini-3.7-flash-high',
      ]) {
        const response = await executor.execute(modelUrl(model), CHAT_INIT(), {
          kind: 'primary',
        })
        expect(response.status).toBe(412)
        const body = await response.text()
        expect(JSON.parse(body)).toEqual({
          error: {
            code: 412,
            status: 'FAILED_PRECONDITION',
            message:
              'This Antigravity model is no longer offered. Use Gemini 4 Neon (antigravity-gemini-4-neon), or Claude Sonnet 5.5 or Opus 5.5.',
          },
        })
        expect(body).not.toMatch(/429|500|502|503|504|524/)
      }
      expect(h.calls).toHaveLength(0)
      expect(h.refreshed).toHaveLength(0)
      expect(h.checkedGrants).toHaveLength(0)
    } finally {
      await executor.dispose()
    }
  })
})

describe('shared executor tool schema normalization', () => {
  it('sanitizes tool declarations on the GA send path', async () => {
    const h = harness({ respond: async () => okJson() })
    const executor = createRequestExecutor(h.deps)
    try {
      const response = await executor.execute(
        modelUrl('antigravity-gemini-4-neon-low', 'generateContent'),
        {
          method: 'POST',
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: 'Use the tool' }] }],
            tools: [
              {
                functionDeclarations: [
                  {
                    name: 'report_tool',
                    parameters: {
                      type: 'object',
                      readOnly: true,
                      title: 'Ordered input',
                      propertyOrdering: ['count', 'label'],
                      example: { count: 3, label: 'x' },
                      properties: {
                        label: {
                          type: 'string',
                          format: 'date-time',
                          pattern: '^x',
                          title: 'Label',
                          nullable: true,
                          example: 'x',
                        },
                        count: {
                          type: 'integer',
                          const: 3,
                          exclusiveMinimum: 0,
                          vendorExtension: true,
                        },
                      },
                    },
                  },
                ],
              },
            ],
          }),
        },
      )
      expect(response.status).toBe(200)
      expect(h.calls).toHaveLength(1)
      const body = JSON.parse(String(h.calls[0]?.init?.body))
      expect(body.request.tools[0].functionDeclarations[0].parameters).toEqual({
        type: 'OBJECT',
        title: 'Ordered input',
        propertyOrdering: ['count', 'label'],
        example: { count: 3, label: 'x' },
        properties: {
          label: {
            type: 'STRING',
            format: 'date-time',
            pattern: '^x',
            title: 'Label',
            nullable: true,
            example: 'x',
          },
          count: { type: 'INTEGER', minimum: 1, description: 'Must be 3.' },
        },
      })
    } finally {
      await executor.dispose()
    }
  })
})

describe('single Antigravity request path', () => {
  it('legacy CLI routing config sends Gemini through Antigravity only', async () => {
    const directory = join(testRoot(), 'legacy-routing')
    mkdirSync(join(directory, '.opencode'), { recursive: true })
    const path = join(directory, '.opencode', 'antigravity.json')
    const raw = {
      cli_first: true,
      quota_fallback: true,
      quota_style_fallback: true,
      operator: {
        routing: { cli_first: true, quota_style_fallback: true },
        log_level: 'debug',
      },
      keep_thinking: true,
      account_selection_strategy: 'round-robin',
    }
    const bytes = JSON.stringify(raw)
    writeFileSync(path, bytes)
    const warn = mock(() => {})
    const { config } = createLocationConfig(directory, { logger: { warn } })
    expect(warn).not.toHaveBeenCalled()
    expect(config.keep_thinking).toBe(true)
    expect(config.account_selection_strategy).toBe('round-robin')
    expect(config.operator?.log_level).toBe('debug')
    for (const key of ['cli_first', 'quota_fallback', 'quota_style_fallback']) {
      expect(config).not.toHaveProperty(key)
    }
    expect(config.operator).not.toHaveProperty('routing')
    expect(readFileSync(path, 'utf8')).toBe(bytes)
    const h = harness({
      config: {
        ...config,
        cache_warmup_on_switch: false,
        thinking_warmup: false,
      },
      respond: async () => okJson(),
    })
    const executor = createRequestExecutor(h.deps)
    try {
      const response = await executor.execute(
        modelUrl('gemini-4-hydrogen-medium', 'generateContent'),
        {
          ...CHAT_INIT(),
          headers: {
            'X-Goog-Api-Client': 'legacy-client',
            'Client-Metadata': 'legacy-metadata',
            'User-Agent': 'GeminiCLI/retired',
          },
        },
      )
      expect(response.status).toBe(200)
      expect(h.calls).toHaveLength(1)
      const call = h.calls[0]!
      expect(call.url).toStartWith(`${ANTIGRAVITY_ENDPOINT_FALLBACKS[0]}/`)
      const headers = new Headers(call.init?.headers)
      expect(headers.get('User-Agent')).toMatch(/^antigravity\/cli\//)
      expect(headers.has('X-Goog-Api-Client')).toBe(false)
      expect(headers.has('Client-Metadata')).toBe(false)
      const body = JSON.parse(call.init?.body as string)
      expect(body.userAgent).toBe('antigravity')
      expect(body.requestType).toBe('agent')
      expect(body.model).toBe('gemini-4-hydrogen-medium')
    } finally {
      await executor.dispose()
    }
  })
})

describe('createRequestExecutor optional vault routing', () => {
  const symbol = Symbol.for('cortexkit.routing')
  const session = routingSession
  const admission = routingAdmission
  type RoutingAsk = {
    provider: string
    modelId: string
    refusals?: boolean
    waits_for_capacity?: boolean
    waits_for_selection?: boolean
    mode?: 'continue'
    request_id?: string
    hold_wait_max_s?: number
    candidates?: {
      accounts: { account_id: string; credential_id: string }[]
      view_digest: string
    }
    exhausted?: unknown
  }
  async function routing(
    run: (state: {
      asks: [RoutingAsk, unknown][]
      reports: unknown[]
      events: string[]
    }) => Promise<void>,
    answer: (
      ask: RoutingAsk,
      askCount: number,
    ) => Promise<unknown> = async () => undefined,
    present = true,
  ) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, symbol)
    const state = {
      asks: [] as [RoutingAsk, unknown][],
      reports: [] as unknown[],
      events: [] as string[],
    }
    if (present)
      Object.defineProperty(globalThis, symbol, {
        configurable: true,
        value: () => ({
          accountFor: (...args: [RoutingAsk, unknown]) => {
            state.asks.push(args)
            state.events.push(args[0].mode ?? 'ask')
            return answer(args[0], state.asks.length)
          },
          report: (input: unknown) => {
            // These assertions cover routing observations, not the separate billing records.
            const { kind, outcome } = input as {
              kind?: string
              outcome?: string
            }
            if (kind !== 'billing') {
              state.reports.push(input)
              state.events.push(kind ?? outcome ?? 'report')
            }
          },
        }),
      })
    else Reflect.deleteProperty(globalThis, symbol)
    try {
      await run(state)
    } finally {
      if (previous) Object.defineProperty(globalThis, symbol, previous)
      else Reflect.deleteProperty(globalThis, symbol)
    }
  }

  const secondAccountAnswer = async () => ({
    account_id: 'identity-1',
    credential_id: 'credential-1',
  })
  const firstAccountAnswer = {
    account_id: 'identity-0',
    credential_id: 'credential-0',
  }

  for (const { name, accounts, error, refusal, routed } of [
    {
      name: 'unrouted vault is unreachable',
      accounts: 1,
      error: new ClaustrumUnreachableError(),
      refusal: expectVaultUnreachableRefusal,
    },
    {
      name: 'unrouted vault denies the grant',
      accounts: 1,
      error: new ClaustrumCredentialError('grant_denied', 'permanent', 'gone'),
      refusal: (response: Response) =>
        expectFixedRefusal(
          response,
          412,
          'FAILED_PRECONDITION',
          'The Claustrum vault has not granted this account to Antigravity. No request was sent.',
        ),
    },
    {
      name: 'unrouted vault is unreachable with two accounts',
      accounts: 2,
      error: new ClaustrumUnreachableError(),
      refusal: expectVaultUnreachableRefusal,
    },
    {
      name: 'routed vault is unreachable',
      accounts: 2,
      routed: true,
      error: new ClaustrumUnreachableError(),
      refusal: expectVaultUnreachableRefusal,
    },
  ]) {
    it(`pre-send vault refusal: ${name}`, async () =>
      routing(
        async ({ asks }) => {
          const h = harness({ pool: makePool(accounts) })
          const admitted: number[] = []
          const { executor, trackFailure } = observeAccountFailures(() =>
            createRequestExecutor(
              vaultDeps(h, async (account) => {
                admitted.push(account.index)
                throw error
              }),
            ),
          )
          const select = spyOn(h.pool, 'getCurrentOrNextForFamily')
          const useRouted = spyOn(h.pool, 'useRoutedAccount')
          const cooldown = spyOn(h.pool, 'markAccountCoolingDown')
          const rateLimit = spyOn(h.pool, 'markRateLimited')
          const report = spyOn(openCodeRouting, 'report')
          try {
            const response = await executor.execute(
              NON_STREAM_URL,
              CHAT_INIT(),
              session('vault-admission-refusal'),
            )
            expect(trackFailure).not.toHaveBeenCalled()
            expect(cooldown).not.toHaveBeenCalled()
            expect(rateLimit).not.toHaveBeenCalled()
            // A routed first placement waits for routing's pick, so it makes
            // no local pick of its own.
            expect(select).toHaveBeenCalledTimes(routed ? 0 : 1)
            expect(useRouted).toHaveBeenCalledTimes(routed ? 1 : 0)
            expect(asks).toHaveLength(routed ? 1 : 0)
            expect(admitted).toEqual([routed ? 1 : 0])
            expect(h.calls).toHaveLength(0)
            expect(report).not.toHaveBeenCalled()
            await refusal(response)
          } finally {
            report.mockRestore()
            await executor.dispose()
          }
        },
        secondAccountAnswer,
        routed ?? false,
      ))
  }

  it('pre-send vault refusal control: network failure before headers still retries and penalizes the account', async () =>
    routing(
      async () => {
        const reset = Object.assign(new Error('read ECONNRESET'), {
          code: 'ECONNRESET',
        })
        const h = harness({
          respond: async () => {
            throw reset
          },
        })
        const { executor, trackFailure } = observeAccountFailures(() =>
          createRequestExecutor(vaultDeps(h, async (row) => admission(row))),
        )
        const cooldown = spyOn(h.pool, 'markAccountCoolingDown')
        const rateLimit = spyOn(h.pool, 'markRateLimited')
        try {
          for (let failure = 0; failure < 5; failure++) {
            await expectTransportRefusal(
              await executor.execute(NON_STREAM_URL, CHAT_INIT()),
            )
          }
          expect(h.calls.map(({ url }) => new URL(url).origin)).toEqual(
            Array.from({ length: 5 }, () =>
              ANTIGRAVITY_ENDPOINT_FALLBACKS.map((url) => new URL(url).origin),
            ).flat(),
          )
          expect(trackFailure.mock.calls).toEqual([[0], [0], [0], [0], [0]])
          expect(cooldown).toHaveBeenCalledTimes(1)
          expect(cooldown).toHaveBeenCalledWith(
            h.pool.getAccounts()[0],
            30_000,
            'network-error',
          )
          expect(rateLimit).toHaveBeenCalledTimes(1)
          expect(rateLimit.mock.calls[0]?.[0].index).toBe(0)
        } finally {
          await executor.dispose()
        }
      },
      undefined,
      false,
    ))

  for (const mode of ['routed vault', 'unrouted vault', 'local'] as const) {
    const routed = mode === 'routed vault'
    const depsFor = (h: Harness) =>
      mode === 'local'
        ? h.deps
        : vaultDeps(h, async (account) => admission(account))
    const bearer = (index: number) =>
      `Bearer ${mode === 'local' ? 'access-refresh' : 'vault-token'}-${index}`

    for (const kind of ['generate', 'compaction'] as const) {
      it(`routing placement: ${mode} ${kind} then primary in one Claude session`, async () =>
        routing(
          async ({ asks }) => {
            const h = placementHarness()
            const executor = createRequestExecutor(depsFor(h))
            const id = `welcome-${kind}`
            const expected = routed ? 1 : 0
            try {
              await (
                await executor.execute(
                  CLAUDE_URL,
                  CHAT_INIT(),
                  session(id, kind),
                )
              ).text()
              expect(asks).toHaveLength(Number(routed))
              expect(wireBearers(h)).toEqual([bearer(expected)])
              expect(
                h.pool.getCurrentAccountForFamily('claude', { id })?.index,
              ).toBe(expected)
              await (
                await executor.execute(CLAUDE_URL, CHAT_INIT(), session(id))
              ).text()
              expect(asks).toHaveLength(Number(routed))
              expect(wireBearers(h)).toEqual([
                bearer(expected),
                bearer(expected),
              ])
            } finally {
              await executor.dispose()
            }
          },
          secondAccountAnswer,
          mode !== 'unrouted vault',
        ))
    }

    it(`routing placement: ${mode} title with and without a pin`, async () =>
      routing(
        async ({ asks }) => {
          const h = placementHarness()
          const executor = createRequestExecutor(depsFor(h))
          const id = 'title-then-turn'
          const pin = () => h.pool.getCurrentAccountForFamily('gemini', { id })
          const send = async (kind: 'title' | 'primary') =>
            (
              await executor.execute(
                NON_STREAM_URL,
                CHAT_INIT(),
                session(id, kind),
              )
            ).text()
          try {
            await send('title')
            expect(asks).toHaveLength(Number(routed))
            expect(wireBearers(h)).toEqual([bearer(routed ? 1 : 0)])
            expect(pin()).toBe(routed ? null : h.pool.getAccounts()[0]!)
            await send('primary')
            expect(asks).toHaveLength(routed ? 2 : 0)
            const pinned = h.pool.getAccounts()[routed ? 1 : 0]!
            expect(pin()).toBe(pinned)
            await send('title')
            expect(asks).toHaveLength(routed ? 2 : 0)
            expect(wireBearers(h)).toEqual(Array(3).fill(bearer(pinned.index)))
            expect(pin()).toBe(pinned)

            h.pool.markAccountCoolingDown(pinned, 60_000, 'network-error')
            await send('title')
            const alternate = h.pool.getAccounts()[1 - pinned.index]!
            expect(wireBearers(h).at(-1)).toBe(
              bearer(routed ? pinned.index : alternate.index),
            )
            expect(pin()).toBe(routed ? pinned : alternate)
            expect(asks).toHaveLength(routed ? 2 : 0)
          } finally {
            await executor.dispose()
          }
        },
        secondAccountAnswer,
        mode !== 'unrouted vault',
      ))

    it(`routing placement: ${mode} success with a low quota pin`, async () =>
      routing(
        async ({ asks }) => {
          const pool = makePool(2)
          const first = routed ? 1 : 0
          pool.getAccounts()[first]!.cachedQuota = {
            gemini: { modelCount: 1, remainingFraction: 0.1 },
          }
          pool.getAccounts()[first]!.cachedQuotaUpdatedAt = Date.now()
          const h = placementHarness({
            pool,
            config: { proactive_rotation_threshold_percent: 20 },
          })
          const executor = createRequestExecutor(depsFor(h))
          const id = 'low-quota-pin'
          const send = async () =>
            (
              await executor.execute(NON_STREAM_URL, CHAT_INIT(), session(id))
            ).text()
          try {
            await send()
            const next = routed ? first : 1
            expect(wireBearers(h)).toEqual([bearer(first)])
            expect(
              pool.getCurrentAccountForFamily('gemini', { id })?.index,
            ).toBe(next)
            await send()
            expect(wireBearers(h)).toEqual([bearer(first), bearer(next)])
            expect(asks).toHaveLength(Number(routed))
          } finally {
            await executor.dispose()
          }
        },
        secondAccountAnswer,
        mode !== 'unrouted vault',
      ))

    it(`routing placement: ${mode} thinking warmup uses the main account without another ask`, async () =>
      routing(
        async ({ asks }) => {
          const h = placementHarness({
            config: { thinking_warmup: true },
          })
          const executor = createRequestExecutor({
            ...depsFor(h),
            wire: {
              ...WIRE,
              prepare: (...args: Parameters<RequestWire['prepare']>) => ({
                ...WIRE.prepare(...args),
                needsSignedThinkingWarmup: true,
                sessionId: 'placement-warmup',
              }),
              buildThinkingWarmupBody: () => 'warmup',
            },
          })
          try {
            await (
              await executor.execute(
                NON_STREAM_URL,
                CHAT_INIT(),
                session('placement-warmup', 'generate'),
              )
            ).text()
            expect(h.calls[0]?.init?.body).toBe('warmup')
            const expected = bearer(routed ? 1 : 0)
            expect(wireBearers(h)).toEqual([expected, expected])
            expect(asks).toHaveLength(Number(routed))
          } finally {
            await executor.dispose()
          }
        },
        secondAccountAnswer,
        mode !== 'unrouted vault',
      ))

    it(`routing placement: ${mode} cache probe uses the post-switch account without asking`, async () =>
      routing(
        async ({ asks }) => {
          const h = placementHarness({
            config: { cache_warmup_on_switch: true },
            respond: async (_call, index) =>
              index === 0 ? new Response('fixture', { status: 403 }) : okJson(),
          })
          const executor = createRequestExecutor({
            ...depsFor(h),
            classifyAccessError: () => ({
              accountIneligible: true,
              validationRequired: false,
            }),
          })
          const first = routed ? 1 : 0
          try {
            await (
              await executor.execute(
                NON_STREAM_URL,
                CHAT_INIT(),
                session('cache-probe'),
              )
            ).text()
            expect(wireBearers(h)).toEqual([
              bearer(first),
              bearer(1 - first),
              bearer(1 - first),
            ])
            // The classified refusal can re-ask; the cache probe never does.
            expect(asks).toHaveLength(routed ? 2 : 0)
          } finally {
            await executor.dispose()
          }
        },
        async (_ask, count) =>
          count === 1 ? secondAccountAnswer() : firstAccountAnswer,
        mode !== 'unrouted vault',
      ))
  }

  for (const scenario of [
    'moves',
    'leaves',
    'changes account ID',
    'cools down',
  ] as const) {
    it(`routing placement: the answered credential ${scenario} during the ask`, async () => {
      const pool = makePool(scenario === 'cools down' ? 2 : 3)
      const rows = pool.getAccounts()
      const first = rows[0]!
      const target = rows[1]!
      const identities = new Map(rows.map((row) => [row, admission(row)]))
      await routing(
        async ({ asks, reports }) => {
          const h = harness({ pool, respond: async () => okJson() })
          const deps = vaultDeps(h, async (row) => identities.get(row)!)
          if (deps.credentials.domain !== 'vault')
            throw new Error('expected vault')
          deps.credentials.routingCandidate = (row) => {
            const { accountIdentity, credentialId } = identities.get(row)!
            return { accountId: accountIdentity, credentialId }
          }
          const executor = createRequestExecutor(deps)
          const id = `roster-${scenario}`
          try {
            const result = await executor.execute(
              NON_STREAM_URL,
              CHAT_INIT(),
              session(id),
            )
            await result.text()
            const expected = scenario === 'moves' ? target : first
            const receipt = identities.get(expected)!
            expect(asks).toHaveLength(1)
            if (scenario === 'leaves' || scenario === 'changes account ID') {
              expect(result.status).toBe(412)
              expect(wireBearers(h)).toEqual([])
              expect(reports).toEqual([])
              return
            }
            expect(wireBearers(h)).toEqual([`Bearer ${receipt.accessToken}`])
            expect(pool.getCurrentAccountForFamily('gemini', { id })).toBe(
              expected,
            )
            expect(reports).toEqual([
              expect.objectContaining({
                outcome: 'served',
                account_id: receipt.accountIdentity,
                credential_id: receipt.credentialId,
              }),
            ])
          } finally {
            await executor.dispose()
          }
        },
        async () => {
          if (scenario === 'cools down') {
            pool.markAccountCoolingDown(first, 60_000, 'network-error')
            return { account_id: 'identity-0', credential_id: 'credential-0' }
          }
          if (scenario === 'changes account ID') {
            identities.set(target, {
              ...identities.get(target)!,
              accountIdentity: 'changed-account',
            })
          } else {
            pool.removeAccount(scenario === 'moves' ? first : target)
          }
          return secondAccountAnswer()
        },
      )
    })
  }

  it('routing phase 2: the wire candidates omit policy and model facts, not local marks', async () => {
    await routing(
      async (state) => {
        const pool = makePool(8)
        pool.markRateLimited(
          pool.getAccounts()[1]!,
          60_000,
          'gemini',
          'gemini-3-flash',
        )
        pool.markAccountCoolingDown(
          pool.getAccounts()[2]!,
          60_000,
          'network-error',
        )
        pool.getAccounts()[3]!.cachedQuota = {
          gemini: { modelCount: 1, remainingFraction: 0.01 },
        }
        pool.getAccounts()[3]!.cachedQuotaUpdatedAt = Date.now()
        pool.getAccounts()[4]!.enabled = false
        pool.getAccounts()[6]!.ref = {
          id: 'explicit-model-list',
          credentialEpoch: 1,
        }
        const h = harness({
          pool,
          config: { soft_quota_threshold_percent: 90 },
          respond: async (_call, index) =>
            index === 0
              ? new Response(
                  JSON.stringify({ error: { status: 'NOT_FOUND' } }),
                  { status: 404 },
                )
              : okJson(),
        })
        const deps = vaultDeps(h, async (account) => admission(account))
        const executor = createRequestExecutor({
          ...deps,
          modelAccess: () => ({ allows: (id) => id !== 'explicit-model-list' }),
        })
        try {
          // Let a request without a session teach the engine which account lacks the model.
          await (await executor.execute(NON_STREAM_URL, CHAT_INIT())).text()
          expect(wireBearers(h)[0]).toBe('Bearer vault-token-0')
          await (
            await executor.execute(
              NON_STREAM_URL,
              CHAT_INIT(),
              session('first'),
            )
          ).text()
          expect(state.asks).toEqual([
            [
              {
                provider: 'antigravity',
                modelId: 'gemini-3-flash',
                refusals: true,
                waits_for_capacity: true,
                // A first placement waits for routing's own pick.
                waits_for_selection: true,
                request_id: expect.any(String),
                candidates: {
                  accounts: [1, 2, 5, 7].map((index) => ({
                    account_id: `identity-${index}`,
                    credential_id: `credential-${index}`,
                  })),
                  view_digest:
                    '2f2356140c2cd8af8736936b20bd139c2476755cde212f6342705c48d57e2b6e',
                },
              },
              { deadlineMs: 2000, signal: expect.any(AbortSignal) },
            ],
          ])
          expect(wireBearers(h).at(-1)).toBe('Bearer vault-token-2')
          await (
            await executor.execute(
              NON_STREAM_URL,
              CHAT_INIT(),
              session('first'),
            )
          ).text()
          expect(state.asks).toHaveLength(1)
          expect(wireBearers(h).at(-1)).toBe('Bearer vault-token-2')
          expect(state.reports).toHaveLength(2)
          expect(state.reports[0]).toMatchObject({
            account_id: 'identity-2',
            credential_id: 'credential-2',
            outcome: 'served',
          })
        } finally {
          await executor.dispose()
        }
      },
      async () => ({ account_id: 'identity-2', credential_id: 'credential-2' }),
    )
  })

  it('routing phase 2: asks and sends even when every local choice is blocked', async () => {
    await routing(async ({ asks }) => {
      const pool = makePool(2)
      pool.markAccountCoolingDown(
        pool.getAccounts()[0]!,
        60_000,
        'network-error',
      )
      pool.markRateLimited(
        pool.getAccounts()[1]!,
        60_000,
        'gemini',
        'gemini-3-flash',
      )
      const h = placementHarness({
        pool,
        config: { max_rate_limit_wait_seconds: 1 },
      })
      const executor = createRequestExecutor(
        vaultDeps(h, async (row) => admission(row)),
      )
      try {
        const response = await executor.execute(
          NON_STREAM_URL,
          CHAT_INIT(),
          session('all-locally-marked'),
        )
        await response.text()
        expect(asks).toHaveLength(1)
        expect(wireBearers(h)).toEqual(['Bearer vault-token-1'])
      } finally {
        await executor.dispose()
      }
    }, secondAccountAnswer)
  })

  it('routing phase 2: an unanswered ask leaves a pin subject to local marks', async () => {
    await routing(async ({ asks }) => {
      const h = placementHarness()
      const executor = createRequestExecutor(
        vaultDeps(h, async (row) => admission(row)),
      )
      const send = async () =>
        (
          await executor.execute(
            NON_STREAM_URL,
            CHAT_INIT(),
            session('local-fallback'),
          )
        ).text()
      try {
        await send()
        h.pool.markAccountCoolingDown(
          h.pool.getAccounts()[0]!,
          60_000,
          'network-error',
        )
        await send()
        expect(asks).toHaveLength(1)
        expect(wireBearers(h)).toEqual([
          'Bearer vault-token-0',
          'Bearer vault-token-1',
        ])
      } finally {
        await executor.dispose()
      }
    })
  })

  for (const shape of ['oversize', 'stalled'] as const) {
    it(`routing audit: ${shape} 429 body cannot prove exhaustion`, async () =>
      routing(
        async (state) => {
          const clock = routedTime(2000)
          const pool = makePool(2)
          quotaReading(pool)
          let cancelled = false
          const h = placementHarness({
            pool,
            config: { max_rate_limit_wait_seconds: 1 },
            respond: async (_call, n) =>
              n === 0
                ? new Response(
                    new ReadableStream({
                      start(controller) {
                        const proof = new TextEncoder().encode(
                          JSON.stringify({
                            error: { details: [QUOTA_ERROR_INFO] },
                          }),
                        )
                        controller.enqueue(proof)
                        if (shape === 'oversize') {
                          controller.enqueue(
                            new TextEncoder().encode(' '.repeat(64 * 1024)),
                          )
                          controller.close()
                        }
                      },
                      cancel() {
                        cancelled = true
                      },
                    }),
                    { status: 429, headers: { 'Retry-After': '8' } },
                  )
                : okJson(),
          })
          const cancel = new AbortController()
          const guard = AbortSignal.timeout(250)
          const executor = createRequestExecutor(
            vaultDeps(h, async (row) => admission(row)),
          )
          try {
            const response = await executor.execute(
              NON_STREAM_URL,
              {
                ...CHAT_INIT(),
                signal: AbortSignal.any([cancel.signal, guard]),
              },
              session(shape),
            )
            expect(response.status).toBe(412)
            await response.text()
            expect(wireBearers(h)).toEqual(['Bearer vault-token-0'])
            expect(state.events).toEqual(['ask', 'transient_backoff'])
            expect(state.reports).toEqual([
              {
                kind: 'transient_backoff',
                account_id: 'identity-0',
                credential_id: 'credential-0',
                retry_at_ms: FIXED_NOW + 8000,
              },
            ])
            if (shape === 'stalled') {
              expect(clock.delays).toEqual([2000])
              expect(cancelled).toBe(true)
            }
          } finally {
            cancel.abort()
            await executor.dispose()
            clock.restore()
          }
        },
        async () => firstAccountAnswer,
      ))
  }

  it('routing audit: unreadable 429 reports the fallback receipt without changing local rotation', async () =>
    routing(async (state) => {
      const h = placementHarness({
        respond: async (_call, n) =>
          n === 0
            ? new Response(' '.repeat(64 * 1024 + 1), { status: 429 })
            : okJson(),
      })
      const executor = createRequestExecutor(
        vaultDeps(h, async (row) => admission(row)),
      )
      try {
        const response = await executor.execute(
          NON_STREAM_URL,
          CHAT_INIT(),
          session('unreadable-fallback-limit'),
        )
        expect(response.status).toBe(200)
        await response.text()
        expect(wireBearers(h)).toEqual([
          'Bearer vault-token-0',
          'Bearer vault-token-1',
        ])
        expect(state.events).toEqual(['ask', 'transient_backoff', 'served'])
        expect(state.reports[0]).toMatchObject({
          kind: 'transient_backoff',
          account_id: 'identity-0',
          credential_id: 'credential-0',
        })
      } finally {
        await executor.dispose()
      }
    }))

  for (const phase of ['first', 'continue', 'continue-revalidate'] as const) {
    it(`routing audit: ${phase} failed pick cannot send on local order`, async () => {
      let disablePick: (() => void) | undefined
      await routing(
        async (state) => {
          const pool = makePool(3)
          const clock = routedTime()
          quotaReading(pool)
          let admissions = 0
          const h = placementHarness({
            pool,
            respond: async () =>
              phase === 'first' ? okJson() : quotaRefusal(),
          })
          const target = pool.getAccounts()[1]!
          disablePick = () => {
            target.enabled = false
          }
          const executor = createRequestExecutor(
            vaultDeps(h, async (row) => {
              admissions++
              if (row === target)
                throw Object.assign(new Error('vault grant refused'), {
                  status: 429,
                })
              return admission(row)
            }),
          )
          try {
            const response = await executor.execute(
              NON_STREAM_URL,
              CHAT_INIT(),
              session(phase),
            )
            expect(response.status).toBe(412)
            expect(await response.text()).not.toContain('vault grant refused')
            expect(wireBearers(h)).toEqual(
              phase === 'first' ? [] : ['Bearer vault-token-0'],
            )
            expect(admissions).toBe(phase === 'continue' ? 2 : 1)
            expect(state.asks).toHaveLength(phase === 'first' ? 1 : 2)
          } finally {
            await executor.dispose()
            clock.restore()
          }
        },
        async (_ask, count) => {
          if (phase === 'first') return secondAccountAnswer()
          if (count === 1) return firstAccountAnswer
          if (phase === 'continue-revalidate') disablePick?.()
          return secondAccountAnswer()
        },
      )
    })
  }

  for (const result of [
    'matching hold',
    'wrong hold',
    'over cap',
    'switch',
  ] as const) {
    it(`routing audit: second continuation uses the refused credential (${result})`, async () =>
      routing(
        async (state) => {
          const clock = routedTime(1500)
          const pool = makePool(4)
          quotaReading(pool)
          quotaReading(pool, 1)
          const h = placementHarness({
            pool,
            config: { max_account_switches: 2, max_rate_limit_wait_seconds: 2 },
            respond: async (_call, n) => (n < 2 ? quotaRefusal() : okJson()),
          })
          const executor = createRequestExecutor(
            vaultDeps(h, async (row) => admission(row)),
          )
          try {
            const response = await executor.execute(
              NON_STREAM_URL,
              CHAT_INIT(),
              session(result),
            )
            await response.text()
            const continued = state.asks[2]?.[0]
            expect(continued?.exhausted).toMatchObject({
              account: 'identity-1',
              credential_id: 'credential-1',
            })
            expect(response.status).toBe(
              result === 'wrong hold' || result === 'over cap' ? 412 : 200,
            )
            if (result === 'switch') {
              expect(
                continued?.candidates?.accounts.map((row) => row.account_id),
              ).toEqual(['identity-1', 'identity-2', 'identity-3'])
            } else {
              expect(continued?.hold_wait_max_s).toBe(2)
            }
            expect(clock.delays).toEqual(
              result === 'matching hold' ? [1500] : [],
            )
            expect(wireBearers(h)).toEqual([
              'Bearer vault-token-0',
              'Bearer vault-token-1',
              ...(result === 'matching hold'
                ? ['Bearer vault-token-1']
                : result === 'switch'
                  ? ['Bearer vault-token-2']
                  : []),
            ])
          } finally {
            await executor.dispose()
            clock.restore()
          }
        },
        async (_ask, count) =>
          count === 1
            ? firstAccountAnswer
            : count === 2
              ? secondAccountAnswer()
              : {
                  account_id:
                    result === 'matching hold' || result === 'over cap'
                      ? 'identity-1'
                      : 'identity-2',
                  ...(result === 'switch'
                    ? {}
                    : {
                        hold: {
                          retry_after_ms: result === 'over cap' ? 2500 : 1500,
                        },
                      }),
                },
      ))
  }

  it('routing audit: a status-only transport throw is not a provider refusal', async () =>
    routing(
      async (state) => {
        const failure = Object.assign(new Error('injected sender exception'), {
          status: 429,
        })
        const h = placementHarness({
          config: { max_account_switches: 0 },
          respond: async () => {
            throw failure
          },
        })
        const executor = createRequestExecutor(
          vaultDeps(h, async (row) => admission(row)),
        )
        try {
          await expectTransportRefusal(
            await executor.execute(
              NON_STREAM_URL,
              CHAT_INIT(),
              session('bare-transport-status'),
            ),
          )
          expect(state.asks).toHaveLength(1)
          expect(state.reports).toEqual([])
        } finally {
          await executor.dispose()
        }
      },
      async () => firstAccountAnswer,
    ))

  for (const status of [403, 404]) {
    it(`routing audit: a stalled ${status} keeps the HTTP path without a report`, async () =>
      routing(
        async (state) => {
          const clock = routedTime(2000)
          const h = placementHarness({
            respond: async (_call, n) => {
              if (n > 0) return okJson()
              const partial =
                status === 404
                  ? '{"error":{"status":"NOT_FOUND"}}'
                  : 'verification body'
              return new Response(
                new ReadableStream({
                  start(controller) {
                    controller.enqueue(new TextEncoder().encode(partial))
                  },
                }),
                { status },
              )
            },
          })
          const classifier = mock(() => ({
            accountIneligible: true,
            validationRequired: false,
          }))
          const executor = createRequestExecutor({
            ...vaultDeps(h, async (row) => admission(row)),
            classifyAccessError: classifier,
          })
          try {
            const response = await executor.execute(
              NON_STREAM_URL,
              { ...CHAT_INIT(), signal: AbortSignal.timeout(250) },
              session(`stalled-${status}`),
            )
            if (status === 403) await expectUpstreamHttpRefusal(response)
            else {
              expect(response.status).toBe(200)
              await response.text()
            }
            expect(wireBearers(h)).toEqual(
              Array(status === 403 ? 1 : 2).fill('Bearer vault-token-0'),
            )
            expect(classifier).not.toHaveBeenCalled()
            expect(state.events).toEqual(
              status === 403 ? ['ask'] : ['ask', 'served'],
            )
          } finally {
            await executor.dispose()
            clock.restore()
          }
        },
        async () => firstAccountAnswer,
      ))
  }

  it('routing audit: a quota hold can wake the same credential below the soft-quota threshold', async () =>
    routing(
      async (state) => {
        const clock = routedTime(1500)
        const pool = makePool(2)
        const h = placementHarness({
          pool,
          config: { soft_quota_threshold_percent: 90 },
          respond: async (_call, n) => {
            if (n > 0) return okJson()
            quotaReading(pool)
            pool.markAccountCoolingDown(
              pool.getAccounts()[0]!,
              60_000,
              'network-error',
            )
            return quotaRefusal()
          },
        })
        const executor = createRequestExecutor(
          vaultDeps(h, async (row) => admission(row)),
        )
        try {
          const response = await executor.execute(
            NON_STREAM_URL,
            CHAT_INIT(),
            session('offered-only-for-hold'),
          )
          expect(response.status).toBe(200)
          await response.text()
          expect(wireBearers(h)).toEqual([
            'Bearer vault-token-0',
            'Bearer vault-token-0',
          ])
          expect(
            state.asks[1]?.[0].candidates?.accounts.map(
              (row) => row.account_id,
            ),
          ).toEqual(['identity-0', 'identity-1'])
        } finally {
          await executor.dispose()
          clock.restore()
        }
      },
      async (_ask, count) =>
        count === 1
          ? firstAccountAnswer
          : { ...firstAccountAnswer, hold: { retry_after_ms: 1500 } },
    ))

  for (const scenario of [
    'retry header',
    'no retry hint',
    'quota without proof',
    'retry cap',
    'wait cap',
    'cumulative wait cap',
  ] as const) {
    it(`routing phase 2: transient backoff on the same credential (${scenario})`, async () =>
      routing(
        async (state) => {
          const delay = scenario === 'no retry hint' ? 5000 : 8000
          const clock = routedTime(delay)
          const h = placementHarness({
            config: {
              max_rate_limit_wait_seconds:
                scenario === 'wait cap'
                  ? 1
                  : scenario === 'cumulative wait cap'
                    ? 10
                    : 30,
            },
            respond: async (_call, index) => {
              state.events.push('send')
              if (scenario === 'quota without proof' && index === 0)
                return quotaRefusal()
              if (
                index === 0 ||
                scenario === 'retry cap' ||
                scenario === 'cumulative wait cap'
              )
                return new Response('{}', {
                  status: 429,
                  headers:
                    scenario === 'no retry hint' ? {} : { 'Retry-After': '8' },
                })
              return okJson()
            },
          })
          const executor = createRequestExecutor(
            vaultDeps(h, async (row) => admission(row)),
          )
          try {
            const result = await executor.execute(
              NON_STREAM_URL,
              CHAT_INIT(),
              session(scenario),
            )
            const refused = scenario.endsWith('cap')
            expect(result.status).toBe(refused ? 412 : 200)
            await result.text()
            const sends =
              scenario === 'retry cap' ? 3 : scenario === 'wait cap' ? 1 : 2
            expect(wireBearers(h)).toEqual(
              Array(sends).fill('Bearer vault-token-0'),
            )
            expect(state.asks.map(([ask]) => ask.mode)).toEqual([undefined])
            expect(clock.delays).toEqual(Array(sends - 1).fill(delay))
            expect(state.events.slice(0, 3)).toEqual([
              'ask',
              'send',
              'transient_backoff',
            ])
            const transients = state.reports.filter(
              (item) =>
                (item as { kind?: string }).kind === 'transient_backoff',
            )
            expect(transients).toEqual(
              Array.from(
                {
                  length:
                    scenario === 'retry cap'
                      ? 3
                      : scenario === 'cumulative wait cap'
                        ? 2
                        : 1,
                },
                (_, index) => ({
                  kind: 'transient_backoff',
                  account_id: 'identity-0',
                  credential_id: 'credential-0',
                  retry_at_ms: FIXED_NOW + delay * (index + 1),
                }),
              ),
            )
          } finally {
            await executor.dispose()
            clock.restore()
          }
        },
        async () => firstAccountAnswer,
      ))
  }

  it('routing phase 2: a classified limit keeps the quick retry delay before a routed hold', async () =>
    routing(
      async (state) => {
        const sendTimes: number[] = []
        const h = placementHarness({
          config: { switch_on_first_rate_limit: true },
          respond: async (_call, index) => {
            sendTimes.push(Date.now())
            return index === 0
              ? new Response(
                  JSON.stringify({
                    error: {
                      details: [
                        { ...QUOTA_ERROR_INFO, reason: 'RATE_LIMIT_EXCEEDED' },
                      ],
                    },
                  }),
                  { status: 429, headers: { 'Retry-After-Ms': '1750' } },
                )
              : okJson()
          },
        })
        const executor = createRequestExecutor(
          vaultDeps(h, async (row) => admission(row)),
        )
        try {
          const outcome = await executor.execute(
            NON_STREAM_URL,
            CHAT_INIT(),
            session('classified-short-limit'),
          )
          expect(outcome.status).toBe(200)
          await outcome.text()
          expect(wireBearers(h)).toEqual([
            'Bearer vault-token-0',
            'Bearer vault-token-0',
          ])
          expect(state.asks).toHaveLength(1)
          const backoff = state.reports.find(
            (report) =>
              (report as { kind?: string }).kind === 'transient_backoff',
          ) as {
            kind: string
            account_id: string
            credential_id: string
            retry_at_ms: number
          }
          expect(backoff).toEqual({
            kind: 'transient_backoff',
            account_id: 'identity-0',
            credential_id: 'credential-0',
            retry_at_ms: expect.any(Number),
          })
          expect(backoff.retry_at_ms - sendTimes[0]!).toBeGreaterThanOrEqual(
            1750,
          )
          expect(sendTimes[1]!).toBeGreaterThanOrEqual(backoff.retry_at_ms)
        } finally {
          await executor.dispose()
        }
      },
      async () => firstAccountAnswer,
    ))

  it('routing phase 2: an unexplained refusal with harness self-identification never reports or retries', async () =>
    routing(
      async (state) => {
        const h = placementHarness({
          respond: async () => new Response('{}', { status: 429 }),
        })
        const executor = createRequestExecutor({
          ...vaultDeps(h, async (row) => admission(row)),
          wire: {
            ...WIRE,
            prepare: (...args) => {
              const prepared = WIRE.prepare(...args)
              const body = JSON.parse(String(prepared.init.body))
              body.request.systemInstruction = {
                parts: [
                  {
                    text: 'You are a coding assistant running inside pi, a coding agent harness.',
                  },
                ],
              }
              return {
                ...prepared,
                init: { ...prepared.init, body: JSON.stringify(body) },
              }
            },
          },
        })
        try {
          const outcome = await executor.execute(
            NON_STREAM_URL,
            CHAT_INIT(),
            session('routed-harness-refusal'),
          )
          expect(outcome.status).toBe(412)
          expect(await outcome.text()).toContain(UNCONFIRMED_RATE_LIMIT_MESSAGE)
          expect(wireBearers(h)).toEqual(['Bearer vault-token-0'])
          expect(state.events).toEqual(['ask'])
        } finally {
          await executor.dispose()
        }
      },
      async () => firstAccountAnswer,
    ))

  for (const scenario of [
    'quota',
    'ineligible',
    'verification',
    'missing model',
    'generic limit',
  ] as const) {
    for (const present of [true, false]) {
      if (present && scenario === 'generic limit') continue
      it(`routing phase 2: ${scenario} with ${present ? 'routing' : 'no accessor'}`, async () =>
        routing(
          async (state) => {
            const clock = routedTime()
            const pool = makePool(3)
            const { observedAt, reset } =
              scenario === 'quota'
                ? quotaReading(pool)
                : { observedAt: FIXED_NOW, reset: undefined }
            const h = placementHarness({
              pool,
              respond: async (_call, index) => {
                state.events.push('send')
                if (index !== 0) return okJson()
                if (scenario === 'quota') return quotaRefusal()
                if (scenario === 'missing model')
                  return new Response(
                    JSON.stringify({ error: { status: 'NOT_FOUND' } }),
                    { status: 404 },
                  )
                if (scenario === 'generic limit')
                  return new Response('{}', { status: 429 })
                return new Response('{}', { status: 403 })
              },
            })
            // Differentiate the local selector's next account from routing's answer.
            pool.markAccountCoolingDown(
              pool.getAccounts()[2]!,
              60_000,
              'network-error',
            )
            const executor = createRequestExecutor({
              ...vaultDeps(h, async (row) => admission(row)),
              classifyAccessError: () => ({
                accountIneligible: scenario === 'ineligible',
                validationRequired: scenario === 'verification',
              }),
            })
            const id = `continue-${scenario}`
            try {
              const response = await executor.execute(
                NON_STREAM_URL,
                CHAT_INIT(),
                session(id),
              )
              expect(response.status).toBe(200)
              await response.text()
              const continued = present && scenario !== 'missing model'
              const expected = continued ? 2 : 1
              expect(wireBearers(h)).toEqual([
                'Bearer vault-token-0',
                `Bearer vault-token-${expected}`,
              ])
              expect(
                pool.getCurrentAccountForFamily('gemini', { id })?.index,
              ).toBe(expected)
              expect(state.asks.map(([ask]) => ask.mode)).toEqual(
                continued
                  ? [undefined, 'continue']
                  : present
                    ? [undefined]
                    : [],
              )
              if (continued) {
                expect(state.asks[1]?.[0]).not.toHaveProperty(
                  'waits_for_capacity',
                )
                expect(state.asks[1]?.[0].request_id).toMatch(/^[a-f\d-]{36}$/)
                expect(state.asks[1]?.[0].exhausted).toEqual(
                  scenario === 'quota'
                    ? {
                        account: 'identity-0',
                        credential_id: 'credential-0',
                        limit_window: 'five_hour',
                        pool: 'gemini',
                        observed_at_ms: observedAt,
                        resets_at_ms: reset,
                      }
                    : {
                        account: 'identity-0',
                        credential_id: 'credential-0',
                        limit_window: 'signed_out',
                        observed_at_ms: observedAt,
                      },
                )
                if (scenario !== 'quota')
                  expect(
                    state.asks[1]?.[0].candidates?.accounts.map(
                      (row) => row.account_id,
                    ),
                  ).toEqual(['identity-1', 'identity-2'])
              }
              expect(state.events).toEqual([
                ...(present ? ['ask'] : []),
                'send',
                ...(continued && scenario === 'quota' ? ['exhausted'] : []),
                ...(continued ? ['continue'] : []),
                'send',
                ...(present ? ['served'] : []),
              ])
            } finally {
              await executor.dispose()
              clock.restore()
            }
          },
          async (_ask, count) =>
            count === 1
              ? firstAccountAnswer
              : { account_id: 'identity-2', credential_id: 'credential-2' },
          present,
        ))
    }
  }

  for (const { count, maxSwitches } of [
    { count: 1, maxSwitches: 1 },
    { count: 2, maxSwitches: 1 },
    { count: 2, maxSwitches: 0 },
  ]) {
    const hasReplacement = count > 1 && maxSwitches > 0
    it(`routing phase 2: sends signed_out for a suspension with ${count} vault accounts and ${maxSwitches} switches allowed`, async () =>
      routing(
        async ({ asks }) => {
          const h = placementHarness({
            pool: makePool(count),
            config: { max_account_switches: maxSwitches },
            respond: async (_call, index) =>
              index === 0 ? suspension403() : okJson(),
          })
          const reportCondition = mock(async () => 'reported' as const)
          const reauthorize = mock(
            () => new EngineRefusalError('account_reauthorize'),
          )
          const executor = createRequestExecutor({
            ...vaultDeps(h, async (row) => ({
              ...admission(row),
              reportCondition,
            })),
            reauthorize,
          })
          try {
            const response = await publishResponse((onResponseHandoff) =>
              executor.execute(NON_STREAM_URL, CHAT_INIT(), {
                ...session('continue-suspension'),
                onResponseHandoff,
              }),
            )
            expect(asks.map(([ask]) => ask.mode)).toEqual([
              undefined,
              'continue',
            ])
            expect(asks[1]?.[0].exhausted).toEqual({
              account: 'identity-0',
              credential_id: 'credential-0',
              limit_window: 'signed_out',
              observed_at_ms: expect.any(Number),
            })
            expect(asks[1]?.[0].candidates?.accounts).toEqual(
              hasReplacement ? [await secondAccountAnswer()] : [],
            )
            if (!hasReplacement) {
              await expectSuspensionRefusal(response)
              expect(wireBearers(h)).toEqual(['Bearer vault-token-0'])
            } else {
              expect(response.status).toBe(200)
              expect(await response.text()).toContain('hi')
              expect(wireBearers(h)).toEqual([
                'Bearer vault-token-0',
                'Bearer vault-token-1',
              ])
            }
            await new Promise<void>((resolve) => setImmediate(resolve))
            expect(reportCondition).toHaveBeenCalledTimes(1)
            expect(reportCondition).toHaveBeenCalledWith({
              reason: 'provider_suspended',
              providerStatus: 403,
            })
            expect(reauthorize).not.toHaveBeenCalled()
          } finally {
            await executor.dispose()
          }
        },
        async (_ask, attempt) => {
          if (attempt === 1) return firstAccountAnswer
          if (hasReplacement) return secondAccountAnswer()
          return {
            refused: {
              code: 'account_selection_final',
              routing_code: 'auth_required',
            },
          }
        },
      ))
  }

  it('ends the invalid-output resend on a suspension without switching accounts', async () =>
    routing(
      async ({ asks }) => {
        const h = placementHarness({
          respond: async (_call, index) => {
            if (index === 0)
              return new Response(
                'data: {"response":{"candidates":[{"content":{"parts":[{"text":"thinking","thought":true}]},"finishReason":"STOP"}]}}\n\n',
                { headers: { 'content-type': 'text/event-stream' } },
              )
            return index === 1 ? suspension403() : okJson()
          },
        })
        const reauthorize = mock(
          () => new EngineRefusalError('account_reauthorize'),
        )
        const executor = createRequestExecutor({
          ...vaultDeps(h, async (row) => admission(row)),
          reauthorize,
        })
        try {
          const reply = await executor.execute(
            STREAM_URL,
            CHAT_INIT(),
            session('resend-suspension'),
          )
          expect(reply.status).toBe(200)
          await expect(reply.text()).rejects.toMatchObject({
            id: 'account_suspended',
            message:
              'Google has suspended Antigravity access for this account. See the antigravity-auth README for details.',
          })
          expect(wireBearers(h)).toEqual([
            'Bearer vault-token-0',
            'Bearer vault-token-0',
          ])
          expect(asks.map(([ask]) => ask.mode)).toEqual([undefined])
          expect(reauthorize).not.toHaveBeenCalled()
        } finally {
          await executor.dispose()
        }
      },
      async () => firstAccountAnswer,
    ))

  for (const scenario of ['timeout', 'refused', 'hold'] as const) {
    it(`routing phase 2: a continue answer can ${scenario}`, async () =>
      routing(
        async (state) => {
          const clock = routedTime(2500)
          const pool = makePool(2)
          quotaReading(pool)
          const h = placementHarness({
            pool,
            respond: async (_call, index) => {
              state.events.push('send')
              return index === 0 ? quotaRefusal() : okJson()
            },
          })
          const executor = createRequestExecutor(
            vaultDeps(h, async (row) => admission(row)),
          )
          try {
            const outcome = await executor.execute(
              NON_STREAM_URL,
              CHAT_INIT(),
              session(`continued-${scenario}`),
            )
            await outcome.text()
            expect(state.asks.map(([ask]) => ask.mode)).toEqual([
              undefined,
              'continue',
            ])
            expect(state.events.slice(0, 4)).toEqual([
              'ask',
              'send',
              'exhausted',
              'continue',
            ])
            expect(clock.delays).toEqual(scenario === 'hold' ? [2500] : [])
            if (scenario === 'refused') {
              expect(outcome.status).toBe(412)
              expect(outcome.headers.get('Retry-After')).toBe('30')
              expect(wireBearers(h)).toEqual(['Bearer vault-token-0'])
            } else {
              expect(outcome.status).toBe(200)
              expect(wireBearers(h)).toEqual([
                'Bearer vault-token-0',
                `Bearer vault-token-${scenario === 'hold' ? 0 : 1}`,
              ])
            }
          } finally {
            await executor.dispose()
            clock.restore()
          }
        },
        async (_ask, count) => {
          if (count === 1) return firstAccountAnswer
          if (scenario === 'hold')
            return { ...firstAccountAnswer, hold: { retry_after_ms: 2500 } }
          if (scenario === 'timeout') return new Promise(() => {})
          return {
            refused: {
              code: 'account_limit_exhausted',
              reason: 'pool.empty',
              retry_after_secs: 30,
            },
          }
        },
      ))
  }

  for (const policy of ['killswitch', 'soft quota'] as const) {
    it(`routing audit: synthetic ${policy} refusal produces no provider report`, async () =>
      routing(async ({ reports, asks }) => {
        const pool = makePool(2)
        for (const row of pool.getAccounts()) {
          row.cachedQuota = { gemini: { modelCount: 1, remainingFraction: 0 } }
          row.cachedQuotaUpdatedAt = Date.now()
        }
        const h = placementHarness({
          pool,
          config: {
            soft_quota_threshold_percent: policy === 'soft quota' ? 90 : 100,
          },
        })
        const executor = createRequestExecutor({
          ...vaultDeps(h, async (row) => admission(row)),
          operatorSettings: {
            get: () => ({
              killswitch: {
                enabled: policy === 'killswitch',
                minimum_remaining_percent: 50,
              },
              log_level: 'info',
            }),
          },
        })
        try {
          const response = await executor.execute(
            NON_STREAM_URL,
            CHAT_INIT(),
            session(policy),
          )
          expect(response.status).toBe(412)
          await response.text()
          expect(asks).toEqual([])
          expect(reports).toEqual([])
          expect(wireBearers(h)).toEqual([])
        } finally {
          await executor.dispose()
        }
      }))
  }

  it('routing candidates exclude the operator killswitch mask', async () =>
    routing(
      async (state) => {
        const pool = makePool(2)
        pool.getAccounts()[1]!.cachedQuota = {
          gemini: { modelCount: 1, remainingFraction: 0.25 },
        }
        pool.getAccounts()[1]!.cachedQuotaUpdatedAt = Date.now()
        const h = harness({ pool, respond: async () => okJson() })
        const deps = vaultDeps(h, async (account) => admission(account))
        const candidates: unknown[] = []
        if (deps.credentials.domain !== 'vault')
          throw new Error('expected vault')
        deps.credentials.routingCandidate = (account) => {
          const value = {
            accountId: `identity-${account.index}`,
            credentialId: `credential-${account.index}`,
          }
          candidates.push(value)
          return value
        }
        const executor = createRequestExecutor({
          ...deps,
          operatorSettings: {
            get: () => ({
              killswitch: { enabled: true, minimum_remaining_percent: 50 },
              log_level: 'info' as const,
            }),
          },
        })
        try {
          await (
            await executor.execute(
              NON_STREAM_URL,
              CHAT_INIT(),
              session('killswitch'),
            )
          ).text()
          expect(candidates).toEqual([
            { accountId: 'identity-0', credentialId: 'credential-0' },
          ])
          expect(state.asks).toHaveLength(1)
          expect(
            new Headers(h.calls[0]!.init?.headers).get('authorization'),
          ).toBe('Bearer vault-token-0')
        } finally {
          await executor.dispose()
        }
      },
      async () => ({ account_id: 'identity-1' }),
    ))

  it('routing absent takes three presence gates including billing and passes the transport body untouched to the wire', async () => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, symbol)
    let lookups = 0
    Object.defineProperty(globalThis, symbol, {
      configurable: true,
      get: () => {
        lookups++
        return undefined
      },
    })
    const original = new Response('data: {"text":"hi"}\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    })
    const body = original.body
    const h = harness({ respond: async () => original })
    const executor = createRequestExecutor({
      ...vaultDeps(h, async (account) => admission(account)),
      wire: {
        ...WIRE,
        transformResponse: async (response) => {
          expect(response.body).toBe(body)
          return response
        },
      },
    })
    try {
      const response = await executor.execute(
        STREAM_URL,
        CHAT_INIT(),
        session('absent'),
      )
      await response.text()
      expect(lookups).toBe(3)
    } finally {
      await executor.dispose()
      if (previous) Object.defineProperty(globalThis, symbol, previous)
      else Reflect.deleteProperty(globalThis, symbol)
    }
  })

  for (const failure of ['wrapped-error', 'json-error'] as const) {
    it(`routing never reports served when transformation hides ${failure}`, async () =>
      routing(async (state) => {
        const response =
          failure === 'json-error'
            ? new Response('{"response":{},"error":{"message":"failed"}}', {
                headers: { 'content-type': 'application/json' },
              })
            : new Response(
                'data: {"response":{"candidates":[]},"error":{"message":"failed"}}\n\n',
                { headers: { 'content-type': 'text/event-stream' } },
              )
        const h = harness({ respond: async () => response })
        const executor = createRequestExecutor(
          vaultDeps(h, async (account) => admission(account)),
        )
        try {
          const reply = await executor.execute(
            failure === 'json-error' ? NON_STREAM_URL : STREAM_URL,
            CHAT_INIT(),
            session(failure),
          )
          if (failure === 'wrapped-error') {
            expect(reply.status).toBe(200)
            await expect(reply.text()).rejects.toHaveProperty(
              'message',
              EMBEDDED_REFUSAL_TEXT,
            )
          } else {
            await reply.text()
          }
          expect(state.reports).toEqual([])
        } finally {
          await executor.dispose()
        }
      }))
  }

  for (const answer of ['unknown', 'undefined', 'timeout', 'outage'] as const) {
    it(`vault routing ${answer} answer falls back to the selector`, async () =>
      routing(
        async (state) => {
          const h = harness({
            pool: makePool(2),
            respond: async () => okJson(),
          })
          const executor = createRequestExecutor(
            vaultDeps(h, async (account) => admission(account)),
          )
          try {
            await (
              await executor.execute(
                NON_STREAM_URL,
                CHAT_INIT(),
                session(answer),
              )
            ).text()
            expect(state.asks).toHaveLength(1)
            expect(
              new Headers(h.calls[0]!.init?.headers).get('authorization'),
            ).toBe('Bearer vault-token-0')
          } finally {
            await executor.dispose()
          }
        },
        () =>
          answer === 'timeout'
            ? new Promise(() => {})
            : answer === 'outage'
              ? Promise.reject(new Error('routing bridge unreachable'))
              : Promise.resolve(
                  answer === 'unknown'
                    ? { account_id: 'not-eligible' }
                    : undefined,
                ),
      ))
  }

  it('routing placement: legacy title does not pin, and every first send asks even without a purpose header', async () =>
    routing(async ({ asks }) => {
      const { createVaultRoutingHeaders, VAULT_ROUTING_PURPOSE_HEADER } =
        await import('./vault-routing-purpose')
      const hook = createVaultRoutingHeaders('google')
      const h = placementHarness()
      const executor = createRequestExecutor(
        vaultDeps(h, async (account) => admission(account)),
      )
      try {
        for (const [index, agent] of [
          'title',
          'build',
          'compaction',
          'summary',
          'custom-unknown',
          undefined,
        ].entries()) {
          const id = index < 2 ? 'legacy-title-then-build' : `legacy-${agent}`
          const output = {
            headers: { 'x-session-affinity': id } as Record<string, string>,
          }
          if (agent !== undefined)
            await hook({ agent, model: { providerID: 'google' } }, output)
          await (
            await executor.execute(NON_STREAM_URL, {
              ...CHAT_INIT(),
              headers: output.headers,
            })
          ).text()
          expect(
            new Headers(h.calls.at(-1)!.init?.headers).has(
              VAULT_ROUTING_PURPOSE_HEADER,
            ),
          ).toBe(false)
          expect(asks).toHaveLength(index + 1)
          expect(wireBearers(h).at(-1)).toBe('Bearer vault-token-1')
          expect(h.pool.getCurrentAccountForFamily('gemini', { id })).toBe(
            agent === 'title' ? null : h.pool.getAccounts()[1]!,
          )
        }
      } finally {
        await executor.dispose()
      }
    }, secondAccountAnswer))

  for (const strategy of ['sticky', 'round-robin', 'hybrid'] as const) {
    for (const advice of ['silent', 'answered'] as const) {
      it(`concurrent cold ${strategy} sessions wait for ${advice} slow advice before sending`, async () => {
        const gate = Promise.withResolvers<void>()
        await routing(
          async (state) => {
            const h = harness({
              pool: makePool(3),
              config: { account_selection_strategy: strategy },
              respond: async () => okJson(),
            })
            const executor = createRequestExecutor(
              vaultDeps(h, async (account) => admission(account)),
            )
            try {
              const requests = ['a', 'b', 'c'].map((id) =>
                executor.execute(NON_STREAM_URL, CHAT_INIT(), session(id)),
              )
              while (state.asks.length < 3)
                await new Promise((resolve) => setTimeout(resolve, 1))
              expect(h.calls).toHaveLength(0)
              gate.resolve()
              await Promise.all(
                (await Promise.all(requests)).map((response) =>
                  response.text(),
                ),
              )
              const tokens = h.calls.map((call) =>
                new Headers(call.init?.headers).get('authorization'),
              )
              // A first placement picks locally only after routing stays
              // silent, which now happens only with an older routing bridge.
              // Each cold session's selector state starts from the same
              // cursor, so sticky and round-robin sessions may share an
              // account there. Routing's own picks still spread them.
              expect(new Set(tokens).size).toBe(
                advice === 'answered' || strategy === 'hybrid' ? 3 : 1,
              )
              const pin = h.pool.getCurrentAccountForFamily('gemini', {
                id: 'a',
              })
              await (
                await executor.execute(
                  NON_STREAM_URL,
                  CHAT_INIT(),
                  session('a'),
                )
              ).text()
              expect(
                new Headers(h.calls.at(-1)!.init?.headers).get('authorization'),
              ).toBe(`Bearer vault-token-${pin!.index}`)
              expect(state.asks).toHaveLength(3)
            } finally {
              gate.resolve()
              await executor.dispose()
            }
          },
          async (_ask, count) => {
            await gate.promise
            return advice === 'silent'
              ? undefined
              : {
                  account_id: `identity-${count - 1}`,
                  credential_id: `credential-${count - 1}`,
                }
          },
        )
      })
    }
  }

  for (const scenario of [
    'endpoint-fallback',
    'empty-resend',
    'rotation',
    'warmup',
  ] as const) {
    it(`does not ask again for ${scenario}`, async () =>
      routing(async (state) => {
        const h = harness({
          pool: makePool(2),
          config: {
            switch_on_first_rate_limit: true,
            max_rate_limit_wait_seconds: 0,
            empty_response_retry_delay_ms: 0,
            empty_response_max_attempts: 2,
            thinking_warmup: scenario === 'warmup',
          },
          respond: async (_call, index) => {
            if (index === 0 && scenario === 'endpoint-fallback')
              return new Response('missing endpoint', { status: 404 })
            if (index === 0 && scenario === 'empty-resend')
              return new Response('{"response":{"candidates":[]}}', {
                headers: { 'content-type': 'application/json' },
              })
            if (index === 0 && scenario === 'rotation')
              return new Response(
                JSON.stringify({
                  error: {
                    status: 'RESOURCE_EXHAUSTED',
                    message: 'rate limit exceeded',
                  },
                }),
                { status: 429, headers: { 'retry-after': '3600' } },
              )
            return okJson()
          },
        })
        const deps = vaultDeps(h, async (account) => admission(account))
        const executor = createRequestExecutor({
          ...deps,
          ...(scenario === 'warmup'
            ? {
                wire: {
                  ...WIRE,
                  prepare: (...args: Parameters<RequestWire['prepare']>) => ({
                    ...WIRE.prepare(...args),
                    needsSignedThinkingWarmup: true,
                    sessionId: 'warmup-session',
                  }),
                  buildThinkingWarmupBody: () => 'warmup',
                },
              }
            : {}),
        })
        try {
          await (
            await executor.execute(
              NON_STREAM_URL,
              CHAT_INIT(),
              session(scenario),
            )
          ).text()
          expect(h.calls.length).toBeGreaterThan(1)
          expect(state.asks).toHaveLength(1)
        } finally {
          await executor.dispose()
        }
      }))
  }

  for (const status of [401, 403, 404, 503, 429]) {
    const unexplained = status === 429
    const name = unexplained
      ? 'reports only a transient backoff for each unexplained 429 before terminal refusal'
      : `does not report a terminal ${status} refusal`
    it(name, async () =>
      routing(async (state) => {
        const clock = vaultWaitClock()
        const date = unexplained
          ? spyOn(Date, 'now').mockImplementation(clock.now)
          : undefined
        const timer = spyOn(globalThis, 'setTimeout').mockImplementation(
          clock.setTimeoutImpl as typeof setTimeout,
        )
        const clear = spyOn(globalThis, 'clearTimeout').mockImplementation(
          clock.clearTimeoutImpl as typeof clearTimeout,
        )
        const sendTimes: number[] = []
        const h = harness({
          config: { max_account_switches: 0, max_rate_limit_wait_seconds: 0 },
          respond: async () => {
            sendTimes.push(Date.now())
            return new Response(
              JSON.stringify({ error: { code: status, message: 'refused' } }),
              { status, headers: { 'retry-after': '1' } },
            )
          },
        })
        const executor = createRequestExecutor(
          vaultDeps(h, async (account) => admission(account)),
        )
        try {
          await (
            await clock.drive(
              executor.execute(
                NON_STREAM_URL,
                CHAT_INIT(),
                session(`refusal-${status}`),
              ),
            )
          ).text()
          if (unexplained) expect(sendTimes).toHaveLength(3)
          // Wait reports describe retries, not terminal routing outcomes.
          expect(
            state.reports.filter(
              (report) =>
                !report ||
                typeof report !== 'object' ||
                !('kind' in report) ||
                report.kind !== 'wait',
            ),
          ).toEqual(
            unexplained
              ? sendTimes.map((sentAt) => ({
                  kind: 'transient_backoff',
                  account_id: 'identity-0',
                  credential_id: 'credential-0',
                  retry_at_ms: sentAt + 1000,
                }))
              : [],
          )
        } finally {
          await executor.dispose()
          timer.mockRestore()
          clear.mockRestore()
          date?.mockRestore()
        }
      }),
    )
  }

  for (const [label, remainingFraction, expected] of [
    ['a dated 0% window reports that pool exhausted', 0, true],
    ['quota still left reports nothing', 0.4, false],
  ] as const) {
    it(`a 429 QUOTA_EXHAUSTED with ${label}`, async () =>
      routing(async (state) => {
        const pool = makePool(1)
        const resetsAt = Date.now() + 3_600_000
        const account = pool.getAccounts()[0]!
        account.cachedQuota = {
          gemini: {
            modelCount: 1,
            remainingFraction,
            windows: [
              {
                window: '5h',
                remainingFraction,
                resetTime: new Date(resetsAt).toISOString(),
              },
            ],
          },
        }
        account.cachedQuotaUpdatedAt = Date.now() - 1_000
        const h = harness({
          pool,
          config: { max_account_switches: 0, max_rate_limit_wait_seconds: 0 },
          respond: async () =>
            new Response(
              JSON.stringify({
                error: {
                  code: 429,
                  status: 'RESOURCE_EXHAUSTED',
                  message: 'quota exhausted',
                  details: [
                    {
                      '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
                      reason: 'QUOTA_EXHAUSTED',
                    },
                  ],
                },
              }),
              {
                status: 429,
                headers: {
                  'content-type': 'application/json',
                  'retry-after': '3600',
                },
              },
            ),
        })
        const executor = createRequestExecutor(
          vaultDeps(h, async (vaultAccount) => admission(vaultAccount)),
        )
        try {
          await (
            await executor.execute(
              NON_STREAM_URL,
              CHAT_INIT(),
              session(`exhausted-${remainingFraction}`),
            )
          ).text()
          expect(state.reports).toEqual(
            expected
              ? [
                  {
                    account_id: 'identity-0',
                    credential_id: 'credential-0',
                    outcome: 'exhausted',
                    window: '5h',
                    pool: 'gemini',
                    resets_at: resetsAt,
                  },
                ]
              : [],
          )
        } finally {
          await executor.dispose()
        }
      }))
  }

  it('routing advice is cancelled by the pre-response deadline without a transport or report', async () => {
    const clock = deadlineClock()
    await routing(
      async (state) => {
        const h = harness({ respond: async () => okJson() })
        const executor = createRequestExecutor({
          ...vaultDeps(h, async (account) => admission(account)),
          preResponseClock: clock,
        })
        try {
          const request = executor.execute(
            NON_STREAM_URL,
            CHAT_INIT(),
            session('deadline-routing'),
          )
          while (state.asks.length === 0)
            await new Promise((resolve) => setTimeout(resolve, 1))
          clock.advance(PRE_RESPONSE_DEADLINE_MS)
          const response = await request
          expect(response.status).toBe(412)
          expect(await response.text()).toContain(PRE_RESPONSE_TIMEOUT_MESSAGE)
          expect(h.calls).toEqual([])
          expect(state.reports).toEqual([])
        } finally {
          await executor.dispose()
        }
      },
      () => new Promise(() => {}),
    )
  })

  it('routing capacity waits for the reset and sends once on the admitted account', async () => {
    const waitMs = 2_501
    const resetsAtMs = FIXED_NOW + waitMs
    const time = routedTime(waitMs)
    const h = placementHarness()
    const answers: Array<{ at: number; sends: number }> = []
    try {
      await routing(
        async ({ asks }) => {
          const executor = createRequestExecutor(
            vaultDeps(h, async (account) => admission(account)),
          )
          try {
            const response = await executor.execute(
              NON_STREAM_URL,
              CHAT_INIT(),
              session('capacity-admit'),
            )
            await response.text()
            expect(wireBearers(h)).toEqual(['Bearer vault-token-1'])
            expect(response.status).toBe(200)
            expect(time.delays).toEqual([waitMs])
            expect(answers).toEqual([
              { at: FIXED_NOW, sends: 0 },
              { at: resetsAtMs, sends: 0 },
            ])
            expect(asks).toHaveLength(2)
            const firstAsk = asks[0]?.[0]
            expect(firstAsk).toMatchObject({
              request_id: expect.any(String),
              waits_for_capacity: true,
            })
            expect(asks[0]?.[1]).toEqual({
              deadlineMs: 2_000,
              signal: expect.any(AbortSignal),
            })
            expect(asks[1]).toEqual(asks[0])
          } finally {
            await executor.dispose()
          }
        },
        async (_ask, count) => {
          answers.push({ at: Date.now(), sends: h.calls.length })
          return count === 1
            ? {
                refused: { code: 'concurrency_full', resets_at_ms: resetsAtMs },
              }
            : secondAccountAnswer()
        },
      )
    } finally {
      time.restore()
    }
  })

  for (const stop of ['caller abort', 'pre-response deadline'] as const) {
    it(`routing capacity stops at ${stop} without another ask or a send`, async () => {
      const waitMs = 62_341
      const date = spyOn(Date, 'now').mockReturnValue(FIXED_NOW)
      const waiting = Promise.withResolvers<string>()
      const setTimer = globalThis.setTimeout
      let capacityTimer: ReturnType<typeof setTimeout> | undefined
      const timer = spyOn(globalThis, 'setTimeout').mockImplementation(((
        callback: () => void,
        delay: number,
      ) => {
        const handle = setTimer(callback, delay)
        if (delay === waitMs) {
          capacityTimer = handle
          waiting.resolve('waiting for capacity')
        }
        return handle
      }) as typeof setTimeout)
      const clearTimer = spyOn(globalThis, 'clearTimeout')
      const clock = deadlineClock()
      const caller = new AbortController()
      const reason = new Error('cancelled during capacity wait')
      try {
        await routing(
          async ({ asks, reports }) => {
            const h = placementHarness()
            const executor = createRequestExecutor({
              ...vaultDeps(h, async (account) => admission(account)),
              preResponseClock: clock,
            })
            try {
              const request = executor.execute(
                NON_STREAM_URL,
                CHAT_INIT(caller.signal),
                session(`capacity-stop-${stop}`),
              )
              expect(
                await Promise.race([
                  waiting.promise,
                  request.then((response) => `settled with ${response.status}`),
                ]),
              ).toBe('waiting for capacity')
              expect(h.calls).toEqual([])
              if (stop === 'caller abort') {
                caller.abort(reason)
                await expect(request).rejects.toBe(reason)
              } else {
                clock.advance(PRE_RESPONSE_DEADLINE_MS)
                const response = await request
                expect(response.status).toBe(412)
                expect(await response.text()).toContain(
                  PRE_RESPONSE_TIMEOUT_MESSAGE,
                )
              }
              expect(capacityTimer).toBeDefined()
              expect(clearTimer).toHaveBeenCalledWith(capacityTimer)
              expect(asks).toHaveLength(1)
              expect(h.calls).toEqual([])
              expect(reports).toEqual([])
            } finally {
              await executor.dispose()
            }
          },
          async () => ({
            refused: {
              code: 'concurrency_full',
              resets_at_ms: FIXED_NOW + waitMs,
            },
          }),
        )
      } finally {
        clearTimer.mockRestore()
        timer.mockRestore()
        date.mockRestore()
      }
    })
  }

  it('user cancel during a capacity wait ends the request in under a second without another ask', async () => {
    const waitMs = 10_321
    const date = spyOn(Date, 'now').mockReturnValue(FIXED_NOW)
    const waiting = Promise.withResolvers<void>()
    const setTimer = globalThis.setTimeout
    const timer = spyOn(globalThis, 'setTimeout').mockImplementation(((
      callback: () => void,
      delay: number,
    ) => {
      const handle = setTimer(callback, delay)
      if (delay === waitMs) waiting.resolve()
      return handle
    }) as typeof setTimeout)
    const caller = new AbortController()
    const reason = new Error('user cancelled')
    try {
      await routing(
        async ({ asks }) => {
          const h = placementHarness()
          const executor = createRequestExecutor(
            vaultDeps(h, async (account) => admission(account)),
          )
          try {
            const request = executor.execute(
              NON_STREAM_URL,
              CHAT_INIT(caller.signal),
              session('capacity-user-cancel'),
            )
            await Promise.race([
              waiting.promise,
              request.then(() => {
                throw new Error(
                  'request completed without waiting for capacity',
                )
              }),
            ])
            const start = performance.now()
            caller.abort(reason)
            await expect(request).rejects.toBe(reason)
            expect(performance.now() - start).toBeLessThan(1_000)
            expect(asks).toHaveLength(1)
            expect(h.calls).toEqual([])
          } finally {
            await executor.dispose()
          }
        },
        async () => ({
          refused: {
            code: 'concurrency_full',
            resets_at_ms: FIXED_NOW + waitMs,
          },
        }),
      )
    } finally {
      timer.mockRestore()
      date.mockRestore()
    }
  })

  const ROUTING_REFUSED_MESSAGE =
    'Routing has no Antigravity account available for this request right now. Wait before sending another request.'

  async function refusedRequest(
    refused: Record<string, unknown>,
    sessionId: string,
  ) {
    const records: Array<{
      level: string
      message: string
      extra?: Record<string, unknown>
    }> = []
    let result:
      | {
          response: Response
          text: string
          asks: number
          sends: number
          reports: unknown[]
          saves: number
          marked: boolean
          records: typeof records
          later?: { status: number; asks: number; bearer: string | null }
        }
      | undefined
    await routing(
      async (state) => {
        const pool = makePool(2)
        const h = harness({ pool, respond: async () => okJson() })
        const save = spyOn(pool, 'requestSaveToDisk')
        const logger = createLocationLogger({
          sinkEnabled: () => true,
          sink: (record) => {
            records.push(record)
          },
          level: 'info',
        }).createLogger('request')
        const executor = createRequestExecutor({
          ...vaultDeps(h, async (account) => admission(account)),
          logger,
        })
        try {
          const response = await executor.execute(
            NON_STREAM_URL,
            CHAT_INIT(),
            session(sessionId),
          )
          const text = await response.text()
          const sends = h.calls.length
          const asks = state.asks.length
          const reports = [...state.reports]
          const saves = save.mock.calls.length
          const marked = pool
            .getAccounts()
            .some(
              (row) =>
                pool.isRateLimited(row, 'gemini', 'gemini-3-flash') ||
                pool.isAccountCoolingDown(row),
            )
          // The session was already placed before routing answered, so the
          // next request in it does not ask and is served normally.
          const second = await executor.execute(
            NON_STREAM_URL,
            CHAT_INIT(),
            session(sessionId),
          )
          await second.text()
          result = {
            response,
            text,
            asks,
            sends,
            reports,
            saves,
            marked,
            records,
            later: {
              status: second.status,
              asks: state.asks.length,
              bearer: new Headers(h.calls[0]?.init?.headers).get(
                'authorization',
              ),
            },
          }
        } finally {
          await executor.dispose()
        }
      },
      async () => ({ refused }),
    )
    if (!result) throw new Error('refused request did not run')
    return result
  }

  for (const code of [
    'account_limit_exhausted',
    'account_selection_refused',
    'account_selection_final',
  ] as const) {
    it(`routing refusal ${code} sends nothing and returns the fixed 412 with routing's Retry-After`, async () => {
      const result = await refusedRequest(
        {
          code,
          routing_code: 'pool.empty',
          reason: 'vault.empty',
          retry_after_secs: 30,
          // Routing's own retry delay wins over a later reset instant.
          resets_at_ms: Date.now() + 3_600_000,
        },
        `refused-${code}`,
      )
      expect(result.asks).toBe(1)
      expect(result.sends).toBe(0)
      expect(result.reports).toEqual([])
      expect(result.response.status).toBe(412)
      expect(result.response.headers.get('Retry-After')).toBe('30')
      expect(JSON.parse(result.text)).toEqual({
        error: {
          code: 412,
          status: 'FAILED_PRECONDITION',
          message: ROUTING_REFUSED_MESSAGE,
        },
      })
      // OpenCode 1 retries any error whose text contains one of these runs;
      // the fixed sentence carries no digits at all.
      expect(ROUTING_REFUSED_MESSAGE).not.toMatch(/\d/)
      expect(result.text).not.toMatch(/429|500|502|503|504|524/)
      expect(result.text).not.toMatch(/identity-|credential-|Account \d/)
      expect(result.marked).toBe(false)
      expect(result.saves).toBe(0)
      const warns = result.records.filter((record) =>
        record.message.startsWith('routing-refused'),
      )
      // A refused selection is refused again on the session's next request.
      expect(warns).toHaveLength(code === 'account_selection_refused' ? 2 : 1)
      expect(warns[0]!.level).toBe('warn')
      const logged = JSON.stringify(warns)
      expect(logged).toContain(code)
      expect(logged).toContain('pool.empty')
      expect(logged).toContain('vault.empty')
      expect(logged).not.toMatch(/identity-|credential-|refused-/)
      expect(result.later).toEqual(
        code === 'account_selection_refused'
          ? // A refused selection leaves the session without an account, so
            // its next request asks routing again instead of a local pick.
            { status: 412, asks: 2, bearer: null }
          : { status: 200, asks: 1, bearer: 'Bearer vault-token-0' },
      )
    })
  }

  it('routing refusal rounds a fractional retry delay up to whole seconds', async () => {
    const result = await refusedRequest(
      { code: 'account_limit_exhausted', retry_after_secs: 1.2 },
      'refused-fraction',
    )
    expect(result.sends).toBe(0)
    expect(result.response.headers.get('Retry-After')).toBe('2')
  })

  it('routing refusal with only a reset instant sets Retry-After from the time left', async () => {
    const result = await refusedRequest(
      {
        code: 'account_limit_exhausted',
        resets_at_ms: Date.now() + 90_500,
      },
      'refused-reset',
    )
    expect(result.sends).toBe(0)
    expect(result.response.status).toBe(412)
    expect(result.response.headers.get('Retry-After')).toBe('91')
  })

  it('routing refusal without usable timing omits Retry-After', async () => {
    for (const [name, refused] of [
      ['none', { code: 'account_selection_final' }],
      [
        'zero-or-past',
        {
          code: 'account_selection_refused',
          retry_after_secs: 0,
          resets_at_ms: Date.now() - 1_000,
        },
      ],
    ] as const) {
      const result = await refusedRequest(refused, `refused-${name}`)
      expect(result.sends).toBe(0)
      expect(result.response.status).toBe(412)
      expect(result.response.headers.has('Retry-After')).toBe(false)
      expect(JSON.parse(result.text).error.message).toBe(
        ROUTING_REFUSED_MESSAGE,
      )
    }
  })
})

/**
 * The streaming transformer ends the reply right after the first event with a
 * finish reason, without waiting for the upstream response to close. These
 * cases run that real transformer behind the engine and check which replies
 * routing hears about as served.
 */
describe('createRequestExecutor vault routing served report for streamed replies', () => {
  const symbol = Symbol.for('cortexkit.routing')
  const encoder = new TextEncoder()
  const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`
  const content = frame({
    response: {
      candidates: [{ content: { role: 'model', parts: [{ text: 'hi' }] } }],
    },
  })
  const terminal = frame({
    response: {
      candidates: [
        {
          content: { role: 'model', parts: [{ text: ' there' }] },
          finishReason: 'STOP',
        },
      ],
      usageMetadata: {
        promptTokenCount: 3,
        candidatesTokenCount: 2,
        totalTokenCount: 5,
      },
    },
  })
  const servedReport = {
    account_id: 'identity-0',
    credential_id: 'credential-0',
    outcome: 'served',
    headers: { 'x-ratelimit-remaining': '9' },
  }

  /** An upstream SSE body that hands out one chunk per read, then ends as `end` says. */
  function upstream(chunks: string[], end: 'close' | 'open' | Error = 'close') {
    let next = 0
    return new Response(
      new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            const chunk = chunks[next++]
            if (chunk !== undefined) controller.enqueue(encoder.encode(chunk))
            else if (end === 'close') controller.close()
            else if (end instanceof Error) controller.error(end)
            // 'open' never enqueues again, like a server that keeps the response open.
          },
        },
        { highWaterMark: 0 },
      ),
      {
        headers: {
          'content-type': 'text/event-stream',
          'x-ratelimit-remaining': '9',
        },
      },
    )
  }

  async function run(
    respond: () => Response,
    consume: (response: Response, abort: AbortController) => Promise<void> = (
      response,
    ) => response.text().then(() => {}),
    url = STREAM_URL,
  ) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, symbol)
    const reports: unknown[] = []
    const sessions: string[] = []
    Object.defineProperty(globalThis, symbol, {
      configurable: true,
      value: (id: string) => ({
        accountFor: async () => undefined,
        report: (input: { kind?: string }) => {
          // Billing records travel the same accessor; only routing outcomes matter here.
          if (input.kind === 'billing') return
          reports.push(input)
          sessions.push(id)
        },
      }),
    })
    const abort = new AbortController()
    const h = harness({ respond: async () => respond() })
    const executor = createRequestExecutor(
      vaultDeps(h, async (account) => ({
        accountIdentity: `identity-${account.index}`,
        credentialId: `credential-${account.index}`,
        recordVersion: 1,
        accessToken: `vault-token-${account.index}`,
        projectId: 'vault-project',
        report401: async () => {},
      })),
    )
    try {
      const response = await executor.execute(url, CHAT_INIT(abort.signal), {
        session: { sessionId: 'stream-session', parentSessionId: null },
        kind: 'primary',
      })
      await consume(response, abort)
      // Let any late cancellation or report settle before reading the results.
      await new Promise((resolve) => setTimeout(resolve, 10))
      return { reports, sessions }
    } finally {
      await executor.dispose()
      if (previous) Object.defineProperty(globalThis, symbol, previous)
      else Reflect.deleteProperty(globalThis, symbol)
    }
  }

  const servedShapes: Array<[string, () => Response]> = [
    [
      'more upstream bytes follow the terminal frame',
      () => upstream([content, terminal, content]),
    ],
    [
      'the upstream response stays open after the terminal frame',
      () => upstream([content, terminal], 'open'),
    ],
    [
      'the upstream ends exactly at the terminal frame',
      () => upstream([content, terminal]),
    ],
    [
      'the terminal frame shares one chunk with the content before it',
      () => upstream([content + terminal]),
    ],
    [
      'the terminal event is the last line with no trailing newline',
      () => upstream([content, terminal.trimEnd()]),
    ],
    [
      // The transformer never forwards anything after the terminal frame, so
      // a later error cannot change the reply the caller received.
      'an error event arrives after the terminal frame',
      () =>
        upstream([
          content,
          `${terminal}event: error\ndata: {"error":{"message":"late"}}\n\n`,
        ]),
    ],
  ]
  for (const [shape, respond] of servedShapes) {
    it(`reports served exactly once when ${shape}`, async () => {
      const { reports, sessions } = await run(respond)
      expect(reports).toEqual([servedReport])
      expect(sessions).toEqual(['stream-session'])
    })
  }

  it('still reports a non-streaming reply as served once', async () => {
    const { reports, sessions } = await run(
      () => okJson(),
      undefined,
      NON_STREAM_URL,
    )
    expect(reports).toEqual([
      {
        account_id: 'identity-0',
        credential_id: 'credential-0',
        outcome: 'served',
        headers: {},
      },
    ])
    expect(sessions).toEqual(['stream-session'])
  })

  const neverServed: Array<
    [
      string,
      () => Response,
      ((response: Response, abort: AbortController) => Promise<void>)?,
    ]
  > = [
    [
      'the consumer cancels before the terminal frame',
      () => upstream([content, terminal], 'open'),
      async (response) => {
        const reader = response.body!.getReader()
        await reader.read()
        await reader.cancel()
      },
    ],
    [
      'the caller aborts before the terminal frame',
      () => upstream([content, terminal], 'open'),
      async (response, abort) => {
        const reader = response.body!.getReader()
        await reader.read()
        abort.abort()
        let done = false
        while (!done)
          done = (await reader.read().catch(() => ({ done: true }))).done
      },
    ],
    [
      'an error event precedes the terminal frame',
      () => upstream([content, 'event: error\ndata: {}\n\n', terminal]),
      async (response) => {
        const reader = response.body!.getReader()
        try {
          const first = await reader.read()
          expect(first.done).toBe(false)
          expect(new TextDecoder().decode(first.value)).toContain('"text":"hi"')
          await expect(reader.read()).rejects.toMatchObject({
            id: 'embedded_error',
            message: EMBEDDED_REFUSAL_TEXT,
          })
        } finally {
          reader.releaseLock()
        }
      },
    ],
    [
      'a response.failed event precedes the terminal frame',
      () =>
        upstream([
          content,
          frame({ type: 'response.failed', response: { status: 'failed' } }),
          terminal,
        ]),
    ],
    [
      'a wrapped error precedes the terminal frame',
      () =>
        upstream([
          content,
          frame({ response: { candidates: [] }, error: { message: 'x' } }),
          terminal,
        ]),
      async (response) => {
        await expect(response.text()).rejects.toHaveProperty(
          'message',
          EMBEDDED_REFUSAL_TEXT,
        )
      },
    ],
    [
      'the terminal frame itself carries an error',
      () =>
        upstream([
          content,
          frame({
            response: {
              candidates: [
                {
                  content: { role: 'model', parts: [{ text: '!' }] },
                  finishReason: 'STOP',
                },
              ],
            },
            error: { message: 'x' },
          }),
        ]),
      async (response) => {
        await expect(response.text()).rejects.toHaveProperty(
          'message',
          EMBEDDED_REFUSAL_TEXT,
        )
      },
    ],
    [
      'the upstream read fails before the terminal frame',
      () => upstream([content], new Error('connection reset')),
      async (response) => {
        await response.text().catch(() => {})
      },
    ],
    [
      'a malformed error event precedes the terminal frame',
      () => upstream([content, 'data: {"error": not json\n\n', terminal]),
    ],
    [
      'an unbounded event precedes the terminal frame',
      () =>
        upstream([
          content,
          `data: ${'x'.repeat(1024 * 1024 + 16)}`,
          `\n\n${terminal}`,
        ]),
    ],
    [
      'the stream ends with no terminal frame',
      () => upstream([content, content]),
      async (response) => {
        await expect(response.text()).rejects.toHaveProperty(
          'message',
          INCOMPLETE_REFUSAL_TEXT,
        )
      },
    ],
  ]
  for (const [shape, respond, consume] of neverServed) {
    it(`never reports served when ${shape}`, async () => {
      const { reports } = await run(respond, consume)
      expect(reports).toEqual([])
    })
  }
})

describe('createRequestExecutor routing wait reports', () => {
  const key = Symbol.for('cortexkit.routing')
  type Reason =
    | 'account_free'
    | 'account_limit'
    | 'rate_limited'
    | 'server_busy'
  const messages: Record<Reason, string> = {
    account_free: 'Waiting for an available account...',
    account_limit: 'Waiting for the same account (prompt cache preserved)...',
    rate_limited: 'Rate limited. Retrying...',
    server_busy: 'Server busy. Retrying...',
  }

  async function runWait(
    reason: Reason,
    options: {
      ending?: 'resumed' | 'cancelled' | 'deadline' | 'refusal' | 'error'
      local?: boolean
      accessor?: 'absent' | 'throws' | 'rejects' | 'pending'
      noSession?: boolean
      short?: boolean
    } = {},
  ) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key)
    const reports: Array<Record<string, unknown>> = []
    const order: string[] = []
    const controller = new AbortController()
    const clock = deadlineClock()
    let now = FIXED_NOW
    let slept = false
    const date = spyOn(Date, 'now').mockImplementation(() => now)
    const random = spyOn(Math, 'random').mockReturnValue(0.5)
    const nativeTimer = globalThis.setTimeout
    const timer = spyOn(globalThis, 'setTimeout').mockImplementation(((
      callback: () => void,
      ms: number,
    ) =>
      nativeTimer(() => {
        now += ms
        if (ms >= 2000 || (reason === 'account_free' && ms === 1500)) {
          slept = true
          if (options.ending === 'cancelled')
            controller.abort(new Error('caller stopped'))
          if (options.ending === 'deadline')
            clock.advance(PRE_RESPONSE_DEADLINE_MS)
        }
        callback()
      }, 0)) as typeof setTimeout)
    Object.defineProperty(globalThis, key, {
      configurable: true,
      value:
        options.accessor === 'absent'
          ? undefined
          : () => ({
              report(input: Record<string, unknown>) {
                if (input.kind !== 'wait') return
                reports.push(input)
                order.push(String(input.phase))
                if (options.accessor === 'throws')
                  throw new Error('bridge unavailable')
                if (options.accessor === 'rejects')
                  return Promise.reject(new Error('bridge unavailable'))
                if (options.accessor === 'pending') return new Promise(() => {})
              },
            }),
    })
    const h = harness({
      config: {
        scheduling_mode: reason === 'account_limit' ? 'cache_first' : 'balance',
        max_cache_first_wait_seconds: 10,
      },
      respond: async (_call, index) => {
        order.push('send')
        const failures =
          reason === 'rate_limited' || reason === 'server_busy'
            ? options.short
              ? 1
              : reason === 'rate_limited'
                ? 3
                : 2
            : reason === 'account_limit'
              ? 1
              : 0
        if (index >= failures) return okJson()
        const status = reason === 'server_busy' ? 503 : 429
        return new Response(
          JSON.stringify({
            error: {
              code: status,
              message:
                reason === 'server_busy'
                  ? 'Service unavailable for private-account-123'
                  : 'Rate limit exceeded for private-account-123',
              details: [{ ...QUOTA_ERROR_INFO, reason: 'RATE_LIMIT_EXCEEDED' }],
            },
          }),
          {
            status,
            headers: {
              'content-type': 'application/json',
              'retry-after-ms': options.short ? '1500' : '3000',
            },
          },
        )
      },
    })
    Object.assign(h.deps, {
      preResponseClock: clock,
      assertAdmission: async () => {
        if (slept && options.ending === 'error')
          throw new Error('admission unavailable')
      },
    })
    if (!options.local)
      Object.assign(h.deps, {
        credentials: {
          domain: 'vault',
          admit: async () => ({
            credentialId: 'private-credential',
            accountIdentity: 'private-account',
            recordVersion: 1,
            accessToken: 'private-token',
            projectId: 'private-project',
            report401: async () => {},
          }),
        },
      })
    // Keep these cases on their intended retry branch; separate blocked-pool
    // cases exercise selection without replacing the request engine.
    const mark = spyOn(h.pool, 'markRateLimitedWithReason').mockImplementation(
      () => 0,
    )
    // The pool's save debounce is not a request sleep and must not advance the test clock.
    const save = spyOn(h.pool, 'requestSaveToDisk').mockImplementation(() => {})
    const select = h.pool.getCurrentOrNextForFamily.bind(h.pool)
    const selection = spyOn(
      h.pool,
      'getCurrentOrNextForFamily',
    ).mockImplementation((...args) =>
      reason === 'account_free' && !slept ? null : select(...args),
    )
    const minWait = spyOn(
      h.pool,
      'getMinSelectableWaitTimeForFamily',
    ).mockReturnValue(options.short ? 1500 : 2000)
    const count = h.pool.getAccountCount.bind(h.pool)
    const accountCount = spyOn(h.pool, 'getAccountCount').mockImplementation(
      () => (slept && options.ending === 'refusal' ? 0 : count()),
    )
    const executor = createRequestExecutor(h.deps)
    try {
      const result = executor.execute(
        NON_STREAM_URL,
        CHAT_INIT(controller.signal),
        {
          ...(options.noSession
            ? {}
            : {
                session: { sessionId: 'wait-session', parentSessionId: null },
              }),
          kind: 'primary',
        },
      )
      if (options.ending === 'cancelled' || options.ending === 'error') {
        await expect(result).rejects.toThrow(
          options.ending === 'cancelled'
            ? 'caller stopped'
            : 'admission unavailable',
        )
      } else if (
        !options.ending &&
        reason === 'rate_limited' &&
        !options.short
      ) {
        const response = await result
        expect(response.status).toBe(412)
        expect(await response.json()).toEqual({
          error: {
            code: 412,
            status: 'FAILED_PRECONDITION',
            message:
              'Antigravity asked to slow down. Wait before sending another request.',
          },
        })
      } else {
        const response = await result
        expect(response.status).toBe(
          options.ending === 'deadline' || options.ending === 'refusal'
            ? options.ending === 'deadline'
              ? 412
              : 401
            : 200,
        )
        await response.body?.cancel()
      }
      return { reports, order }
    } finally {
      await executor.dispose()
      accountCount.mockRestore()
      minWait.mockRestore()
      selection.mockRestore()
      save.mockRestore()
      mark.mockRestore()
      timer.mockRestore()
      random.mockRestore()
      date.mockRestore()
      if (previous) Object.defineProperty(globalThis, key, previous)
      else Reflect.deleteProperty(globalThis, key)
    }
  }

  for (const reason of Object.keys(messages) as Reason[]) {
    it(`${reason} reports one paired wait around the retry decision`, async () => {
      const { reports, order } = await runWait(reason)
      const nextMs =
        FIXED_NOW +
        (reason === 'account_free'
          ? 2000
          : reason === 'server_busy'
            ? 3000
            : 4000)
      const attempt =
        reason === 'rate_limited' || reason === 'server_busy' ? 2 : undefined
      expect(reports).toHaveLength(2)
      const start = reports[0]!
      expect(start).toEqual({
        kind: 'wait',
        phase: 'start',
        wait_id: expect.stringMatching(/^[A-Za-z0-9._:-]{1,64}$/),
        reason,
        next_ms: nextMs,
        ...(attempt ? { attempt } : {}),
        message: messages[reason],
      })
      expect(reports[1]).toEqual({
        ...start,
        phase: 'end',
        outcome: reason === 'rate_limited' ? 'abandoned' : 'resumed',
      })
      expect(order.slice(-2)).toEqual(
        reason === 'rate_limited' ? ['start', 'end'] : ['end', 'send'],
      )
    })
  }

  for (const ending of ['cancelled', 'deadline', 'refusal', 'error'] as const) {
    it(`ends a wait as ${ending === 'cancelled' ? 'cancelled' : 'abandoned'} on ${ending}`, async () => {
      const { reports } = await runWait('account_free', { ending })
      expect(reports).toHaveLength(2)
      expect(reports[1]).toEqual({
        ...reports[0],
        phase: 'end',
        outcome: ending === 'cancelled' ? 'cancelled' : 'abandoned',
      })
    })
  }

  for (const options of [
    { local: true },
    { accessor: 'absent' as const },
    { noSession: true },
  ]) {
    it(`does not report outside routed vault sessions ${JSON.stringify(options)}`, async () => {
      expect((await runWait('account_free', options)).reports).toEqual([])
    })
  }

  it('skips sub-floor blocked-pool and capacity waits and the quick retry', async () => {
    for (const reason of [
      'account_free',
      'server_busy',
      'rate_limited',
    ] as const) {
      expect((await runWait(reason, { short: true })).reports).toEqual([])
    }
  })

  for (const accessor of ['throws', 'rejects', 'pending'] as const) {
    it(`does not delay or fail the request when wait reporting ${accessor}`, async () => {
      expect(
        (await runWait('account_free', { accessor })).reports,
      ).toHaveLength(2)
    })
  }

  it('uses fresh wait ids for separate requests', async () => {
    const first = await runWait('account_free')
    const second = await runWait('account_free')
    expect(first.reports[0]?.wait_id).toBeString()
    expect(second.reports[0]?.wait_id).not.toBe(first.reports[0]?.wait_id)
  })
})

/** The real vault consumer, account selector and request engine over an owned transport. */
async function boundedVaultEngine(
  accounts = 1,
  deadlineMs = PRE_RESPONSE_DEADLINE_MS,
) {
  const clock = vaultWaitClock()
  const vault = await outageVault('opencode', { accounts, clock })
  const pool = createVaultAccountPool({
    source: vault.source,
    now: clock.now,
    schedule: clock.schedule,
  })
  await pool.sync()
  const h = harness({
    respond: async () => okJson(),
    config: { max_account_switches: 10 },
  })
  const onRouting = mock<NonNullable<typeof h.deps.onRouting>>(() => {})
  const { executor, trackFailure } = observeAccountFailures(() =>
    createRequestExecutor({
      ...h.deps,
      accounts: pool.selector,
      credentials: pool.credentials,
      onRouting,
      assertAdmission: async (signal) => pool.sync(signal),
      preResponseClock: {
        now: () => (clock.elapsed() * PRE_RESPONSE_DEADLINE_MS) / deadlineMs,
        schedule: (callback, ms) =>
          clock.schedule(
            callback,
            (ms * deadlineMs) / PRE_RESPONSE_DEADLINE_MS,
          ),
      },
      trackers: {
        health: pool.selector.healthTracker,
        token: pool.selector.tokenTracker,
      },
    }),
  )
  return {
    clock,
    vault,
    h,
    executor,
    selector: pool.selector,
    trackFailure,
    onRouting,
    async dispose() {
      await executor.dispose()
      vault.dispose()
      expect(clock.pending()).toBe(0)
    },
  }
}

describe('bounded vault receipt wait through the real engine', () => {
  it('recovers a cold OpenCode request when the vault answers after one second', async () => {
    const f = await boundedVaultEngine()
    f.vault.unreachable()
    try {
      const response = await f.clock.drive(
        f.executor.execute(NON_STREAM_URL, CHAT_INIT()),
        () => {
          if (f.clock.elapsed() >= 1000) f.vault.reachable()
        },
      )
      expect(response.status).toBe(200)
      expect(f.clock.elapsed()).toBeGreaterThanOrEqual(1000)
      expect(f.clock.elapsed()).toBeLessThan(2500)
      expect(f.h.calls).toHaveLength(1)
    } finally {
      await f.dispose()
    }
  })

  it('honours caller cancellation during the vault wait and clears all timers', async () => {
    const f = await boundedVaultEngine()
    const caller = new AbortController()
    const reason = new Error('caller cancelled the vault request')
    f.vault.unreachable()
    try {
      const pending = f.clock.drive(
        f.executor.execute(NON_STREAM_URL, CHAT_INIT(caller.signal)),
        () => {
          if (f.clock.elapsed() >= 500) caller.abort(reason)
        },
      )
      await expect(pending).rejects.toBe(reason)
      expect(f.clock.elapsed()).toBeGreaterThanOrEqual(500)
      expect(f.clock.elapsed()).toBeLessThan(1500)
      expect(f.h.calls).toHaveLength(0)
      // Only the vault's background outage probe remains; no request wait or deadline timer survives cancellation.
      expect(f.clock.pendingDelays()).toEqual([2000])
    } finally {
      await f.dispose()
    }
  })

  it('the request deadline ends the vault wait before its receipt bound', async () => {
    const f = await boundedVaultEngine(1, 500)
    f.vault.unreachable()
    try {
      const response = await f.clock.drive(
        f.executor.execute(NON_STREAM_URL, CHAT_INIT()),
      )
      expect(response.status).toBe(412)
      expect(await response.text()).toContain(PRE_RESPONSE_TIMEOUT_MESSAGE)
      expect(f.clock.elapsed()).toBeGreaterThanOrEqual(500)
      expect(f.clock.elapsed()).toBeLessThan(1500)
      expect(f.h.calls).toHaveLength(0)
    } finally {
      await f.dispose()
    }
  })

  it('an unrecovered OpenCode 1 request reports an unreachable vault without a physical send', async () => {
    const f = await boundedVaultEngine()
    f.vault.unreachable()
    try {
      const response = await f.clock.drive(
        f.executor.execute(NON_STREAM_URL, CHAT_INIT()),
      )
      expect(f.clock.elapsed()).toBeGreaterThanOrEqual(10_000)
      expect(f.clock.elapsed()).toBeLessThan(11_000)
      expect(f.h.calls).toHaveLength(0)
      await expectVaultUnreachableRefusal(response)
    } finally {
      await f.dispose()
    }
  })

  it.each([
    'routed',
    'unrouted',
  ] as const)('refuses a concurrent cold turn without retrying or marking a Google account (%s)', async (mode) => {
    const f = await boundedVaultEngine(2)
    const hold = Promise.withResolvers<void>()
    const routingKey = Symbol.for('cortexkit.routing')
    const oldRouting = Object.getOwnPropertyDescriptor(globalThis, routingKey)
    const select = mock(
      async (question: {
        candidates?: {
          accounts: { account_id: string; credential_id: string }[]
        }
      }) => question.candidates?.accounts[0],
    )
    const report = mock((_input: unknown) => {})
    if (mode === 'routed') {
      Object.defineProperty(globalThis, routingKey, {
        configurable: true,
        value: () => ({ accountFor: select, report }),
      })
    } else Reflect.deleteProperty(globalThis, routingKey)
    const penalties = [
      spyOn(f.selector, 'markRateLimited'),
      spyOn(f.selector, 'markRateLimitedWithReason'),
      spyOn(f.selector, 'markAccountCoolingDown'),
      spyOn(f.selector, 'markAccountIneligible'),
      spyOn(f.selector, 'markAccountVerificationRequired'),
      spyOn(f.selector.healthTracker, 'recordFailure'),
      f.trackFailure,
    ]
    f.vault.unreachable(hold.promise)
    try {
      // List the vault to record the outage without warming the credential cache.
      // Hold the first getScoped open to distinguish refusal from a second read.
      await expect(f.vault.source.refresh()).rejects.toMatchObject({
        name: 'ClaustrumUnreachableError',
      })
      const execute = (sessionId: string) =>
        f.executor.execute(NON_STREAM_URL, CHAT_INIT(), {
          session: { sessionId, parentSessionId: null },
        })
      let firstSettled = false
      const first = execute('cold-first').finally(() => {
        firstSettled = true
      })
      void first.catch(() => {})
      await f.clock.drive(
        (async () => {
          while (f.vault.gets.length === 0 && !firstSettled) await Bun.sleep(1)
        })(),
      )
      expect(f.vault.gets).toHaveLength(1)

      let secondReply: Response | undefined
      const second = execute('cold-second').then((reply) => {
        secondReply = reply
      })
      void second.catch(() => {})
      const elapsed = f.clock.elapsed()
      const fastWindow = Promise.withResolvers<void>()
      const cancelFastWindow = f.clock.schedule(fastWindow.resolve, 500)
      try {
        await f.clock.drive(Promise.race([second, fastWindow.promise]))
      } finally {
        cancelFastWindow()
      }
      expect({
        secondSettled: secondReply !== undefined,
        firstSettled,
        reads: f.vault.gets.length,
        admittedRoutes: f.vault.authorize.mock.calls.map(([route]) => route),
        googleSends: f.h.calls.length,
        vaultReports: f.vault.reports.length,
        accountMarks: penalties.reduce(
          (n, spy) => n + spy.mock.calls.length,
          0,
        ),
        routingSelections: select.mock.calls.length,
        routingReports:
          report.mock.calls.length + f.onRouting.mock.calls.length,
      }).toEqual({
        secondSettled: true,
        firstSettled: false,
        reads: 1,
        admittedRoutes:
          mode === 'routed'
            ? [f.vault.ref.routeId, f.vault.ref.routeId]
            : [expect.any(String), expect.any(String)],
        googleSends: 0,
        vaultReports: 0,
        accountMarks: 0,
        routingSelections: mode === 'routed' ? 2 : 0,
        routingReports: 0,
      })
      expect(f.clock.elapsed() - elapsed).toBeLessThan(500)
      if (!secondReply)
        throw new Error('concurrent turn did not return a refusal')
      await expectVaultUnreachableRefusal(secondReply)
    } finally {
      for (const spy of penalties) spy.mockRestore()
      try {
        await f.dispose()
      } finally {
        hold.resolve()
        if (oldRouting)
          Object.defineProperty(globalThis, routingKey, oldRouting)
        else Reflect.deleteProperty(globalThis, routingKey)
      }
    }
  })

  it('reports a denied vault grant without a physical send', async () => {
    const f = await boundedVaultEngine()
    f.vault.deny()
    try {
      const response = await f.clock.drive(
        f.executor.execute(NON_STREAM_URL, CHAT_INIT()),
      )
      expect(f.h.calls).toHaveLength(0)
      await expectFixedRefusal(
        response,
        412,
        'FAILED_PRECONDITION',
        'The Claustrum vault has not granted this account to Antigravity. No request was sent.',
      )
    } finally {
      await f.dispose()
    }
  })

  it('an unrecovered OpenCode 2 request returns a fixed refusal after the vault wait bound', async () => {
    const f = await boundedVaultEngine()
    f.vault.unreachable()
    const bridge = await startGaLoopbackBridge({
      execute: createGaJobExecutor(f.executor),
      send: async () => {
        throw new Error('unreachable vault must not send')
      },
    })
    try {
      const request = bridge.rewrite(
        new Request(NON_STREAM_URL, CHAT_INIT()),
        {
          sessionID: 'bounded-vault',
          parentSessionID: null,
          kind: 'primary',
          modelID: 'gemini-3-flash',
          variant: null,
          url: NON_STREAM_URL,
          body: String(CHAT_INIT().body),
        },
        { HTTP_PROXY: undefined, HTTPS_PROXY: undefined, ALL_PROXY: undefined },
      )
      const response = await f.clock.drive(fetch(request))
      expect(response.headers.get('x-should-retry')).toBe('false')
      await expectVaultUnreachableRefusal(response)
      expect(f.clock.elapsed()).toBeGreaterThanOrEqual(10_000)
      expect(f.clock.elapsed()).toBeLessThan(11_000)
      expect(f.h.calls).toHaveLength(0)
    } finally {
      await bridge.dispose()
      await f.dispose()
    }
  })

  it('serves a kept receipt immediately instead of waiting for the vault', async () => {
    const f = await boundedVaultEngine()
    try {
      expect(
        (await f.executor.execute(NON_STREAM_URL, CHAT_INIT())).status,
      ).toBe(200)
      f.vault.unreachable()
      const response = await f.clock.drive(
        f.executor.execute(NON_STREAM_URL, CHAT_INIT()),
      )
      expect(response.status).toBe(200)
      expect(f.clock.elapsed()).toBeLessThan(250)
      expect(f.h.calls).toHaveLength(2)
    } finally {
      await f.dispose()
    }
  })

  it('an unrouted vault outage returns a fixed refusal without trying or penalizing the other two accounts', async () => {
    const f = await boundedVaultEngine(3)
    const cooldown = spyOn(f.selector, 'markAccountCoolingDown')
    const rateLimit = spyOn(f.selector, 'markRateLimited')
    f.vault.unreachable()
    try {
      await expectVaultUnreachableRefusal(
        await f.clock.drive(f.executor.execute(NON_STREAM_URL, CHAT_INIT())),
      )
      expect(f.clock.elapsed()).toBeGreaterThanOrEqual(10_000)
      expect(f.clock.elapsed()).toBeLessThan(15_000)
      expect(new Set(f.vault.gets.map((get) => get.credentialId)).size).toBe(1)
      expect(f.h.calls).toHaveLength(0)
      expect(f.vault.reports).toHaveLength(0)
      expect(f.trackFailure).not.toHaveBeenCalled()
      expect(cooldown).not.toHaveBeenCalled()
      expect(rateLimit).not.toHaveBeenCalled()
    } finally {
      await f.dispose()
    }
  })
})

describe('retained main-attempt failure precedence', () => {
  type Outcome =
    | { kind: 'response'; response: Response }
    | { kind: 'error'; error: unknown }

  const firstEndpoint = ANTIGRAVITY_ENDPOINT_FALLBACKS[0]
  if (!firstEndpoint) throw new Error('A3 assessment requires an endpoint')

  function accountFromCall(call: TransportCall): number {
    const authorization = new Headers(call.init?.headers).get('authorization')
    if (
      authorization === 'Bearer a3-access-0' ||
      authorization === 'Bearer a3-vault-0'
    )
      return 0
    if (
      authorization === 'Bearer a3-access-1' ||
      authorization === 'Bearer a3-vault-1'
    )
      return 1
    throw new Error('unexpected synthetic account authorization')
  }

  function physicalAttempts(h: Harness) {
    return h.calls.map((call) => ({
      account: accountFromCall(call),
      origin: new URL(call.url).origin,
    }))
  }

  function makeA3Harness(
    respond: (call: TransportCall, index: number) => Promise<Response>,
    options: {
      accountCount?: number
      config?: Partial<typeof DEFAULT_CONFIG>
    } = {},
  ): Harness {
    const h = harness({
      pool: makePool(options.accountCount ?? 2),
      // Round-robin makes the transport-only first account reach account 1
      // without changing wait, eligibility or failure policy.
      config: {
        account_selection_strategy: 'round-robin',
        ...options.config,
      },
      refresh: async (auth) => {
        const account = auth.refresh.startsWith('refresh-0')
          ? 0
          : auth.refresh.startsWith('refresh-1')
            ? 1
            : -1
        if (account < 0) throw new Error('unexpected synthetic account refresh')
        return {
          ...auth,
          access: `a3-access-${account}`,
          expires: Date.now() + 3_600_000,
        }
      },
      respond,
    })
    // Sessionless selection prefers accounts already used by the process.
    // Seed both synthetic rows as prior use so round-robin can rotate after a
    // transport failure without marking either row unavailable or filtered.
    for (const account of h.pool.getAccounts())
      h.pool.recordSessionUsage(account.index)
    return h
  }

  function transformFailureWire(
    h: Harness,
    failure: Error,
    onFailure: () => void,
  ): RequestWire {
    const transformResponse = h.deps.wire.transformResponse
    return {
      ...h.deps.wire,
      transformResponse: async (...args) => {
        if (args[0].ok) {
          onFailure()
          throw failure
        }
        return transformResponse(...args)
      },
    }
  }

  function quotaFailure(responseId: string, retryAfter = '17'): Response {
    return new Response(
      JSON.stringify({
        error: {
          code: 429,
          status: 'RESOURCE_EXHAUSTED',
          message: `a3 synthetic quota ${responseId}`,
          details: [QUOTA_ERROR_INFO],
        },
      }),
      {
        status: 429,
        headers: {
          'content-type': 'application/json',
          'retry-after': retryAfter,
          'x-a3-response-id': responseId,
        },
      },
    )
  }

  function transportFailure(index: number): Error {
    return Object.assign(new Error(`a3 synthetic transport ${index + 1}`), {
      code: 'ECONNRESET',
    })
  }

  function settle(request: Promise<Response>): Promise<Outcome> {
    return request.then(
      (response): Outcome => ({ kind: 'response', response }),
      (error: unknown): Outcome => ({ kind: 'error', error }),
    )
  }

  function refreshedIndexes(h: Harness): string[] {
    return h.refreshed.map((refresh) => refresh.split('|')[0] ?? '')
  }

  async function expectQuotaResponse(outcome: Outcome): Promise<void> {
    expect(outcome.kind).toBe('response')
    if (outcome.kind !== 'response') return
    expect(outcome.response.headers.get('x-a3-response-id')).toBeNull()
    expect(outcome.response.headers.get('retry-after')).toBe('17')
    expect(outcome.response.headers.get('retry-after-ms')).toBe('17000')
    await expectFixedRefusal(
      outcome.response,
      429,
      'RESOURCE_EXHAUSTED',
      'Antigravity quota has been used up. Quota resets in 17s.',
    )
  }

  async function expectTransportOutcome(outcome: Outcome) {
    expect(outcome.kind).toBe('response')
    if (outcome.kind === 'response')
      await expectTransportRefusal(outcome.response)
  }

  it('transport then later HTTP 429 returns the newest physical response at the account-switch cap', async () => {
    const transportErrors: Error[] = []
    const h = makeA3Harness(async (call) => {
      if (accountFromCall(call) === 1) return quotaFailure('http-second')
      const error = transportFailure(transportErrors.length)
      transportErrors.push(error)
      throw error
    })
    const executor = createRequestExecutor(h.deps)
    try {
      const outcome = await settle(
        executor.execute(NON_STREAM_URL, CHAT_INIT()),
      )
      expect(h.deps.config.max_account_switches).toBe(1)
      expect(refreshedIndexes(h)).toEqual(['refresh-0', 'refresh-1'])
      expect(transportErrors).toHaveLength(
        ANTIGRAVITY_ENDPOINT_FALLBACKS.length,
      )
      expect(physicalAttempts(h)).toEqual([
        ...ANTIGRAVITY_ENDPOINT_FALLBACKS.map((origin) => ({
          account: 0,
          origin,
        })),
        { account: 1, origin: firstEndpoint },
      ])
      await expectQuotaResponse(outcome)
    } finally {
      await executor.dispose()
    }
  })

  it('HTTP-only control preserves status, retry headers and RESOURCE_EXHAUSTED classification', async () => {
    const h = makeA3Harness(async (call) => {
      const account = accountFromCall(call)
      return quotaFailure(
        `http-account-${account}`,
        account === 0 ? '11' : '17',
      )
    })
    const executor = createRequestExecutor(h.deps)
    try {
      const outcome = await settle(
        executor.execute(NON_STREAM_URL, CHAT_INIT()),
      )
      expect(h.deps.config.max_account_switches).toBe(1)
      expect(refreshedIndexes(h)).toEqual(['refresh-0', 'refresh-1'])
      expect(physicalAttempts(h)).toEqual([
        { account: 0, origin: firstEndpoint },
        { account: 1, origin: firstEndpoint },
      ])
      await expectQuotaResponse(outcome)
    } finally {
      await executor.dispose()
    }
  })

  it('transport-only control reports the fixed refusal and logs the final physical error', async () => {
    const transportErrors: Error[] = []
    const h = makeA3Harness(async () => {
      const error = transportFailure(transportErrors.length)
      transportErrors.push(error)
      throw error
    })
    const debug = spyOn(h.deps.logger, 'debug')
    const executor = createRequestExecutor(h.deps)
    try {
      const outcome = await settle(
        executor.execute(NON_STREAM_URL, CHAT_INIT()),
      )
      const newest = transportErrors.at(-1)
      if (!newest) throw new Error('no synthetic transport attempts were sent')
      expect(h.deps.config.max_account_switches).toBe(1)
      expect(refreshedIndexes(h)).toEqual(['refresh-0', 'refresh-1'])
      expect(transportErrors).toHaveLength(
        ANTIGRAVITY_ENDPOINT_FALLBACKS.length * 2,
      )
      expect(physicalAttempts(h)).toEqual([
        ...ANTIGRAVITY_ENDPOINT_FALLBACKS.map((origin) => ({
          account: 0,
          origin,
        })),
        ...ANTIGRAVITY_ENDPOINT_FALLBACKS.map((origin) => ({
          account: 1,
          origin,
        })),
      ])
      await expectTransportOutcome(outcome)
      expect(debug).toHaveBeenCalledWith(
        'Exceeded max account switches (1). All accounts rate-limited.',
        { error: String(newest) },
      )
    } finally {
      await executor.dispose()
    }
  })

  it('synchronous main sender throws are retained at the physical boundary', async () => {
    const synchronousErrors: Error[] = []
    const h = makeA3Harness(async () => okJson())
    const debug = spyOn(h.deps.logger, 'debug')
    const executor = createRequestExecutor({
      ...h.deps,
      transport: (url, init, options) => {
        const call: TransportCall = { url, init, options }
        h.calls.push(call)
        if (accountFromCall(call) === 0)
          return Promise.resolve(quotaFailure('http-before-sync-throw'))
        const error = transportFailure(synchronousErrors.length)
        synchronousErrors.push(error)
        throw error
      },
    })
    try {
      const outcome = await settle(
        executor.execute(NON_STREAM_URL, CHAT_INIT()),
      )
      const newest = synchronousErrors.at(-1)
      if (!newest) throw new Error('no synchronous transport throws occurred')
      expect(h.deps.config.max_account_switches).toBe(1)
      expect(refreshedIndexes(h)).toEqual(['refresh-0', 'refresh-1'])
      expect(synchronousErrors).toHaveLength(
        ANTIGRAVITY_ENDPOINT_FALLBACKS.length,
      )
      expect(physicalAttempts(h)).toEqual([
        { account: 0, origin: firstEndpoint },
        ...ANTIGRAVITY_ENDPOINT_FALLBACKS.map((origin) => ({
          account: 1,
          origin,
        })),
      ])
      await expectTransportOutcome(outcome)
      expect(debug).toHaveBeenCalledWith(
        'Exceeded max account switches (1). All accounts rate-limited.',
        { error: String(newest) },
      )
    } finally {
      await executor.dispose()
    }
  })

  it('later transport refusal supersedes an earlier quota refusal at the account-switch cap', async () => {
    const transportErrors: Error[] = []
    const h = makeA3Harness(async (call) => {
      if (accountFromCall(call) === 0) return quotaFailure('http-first')
      const error = transportFailure(transportErrors.length)
      transportErrors.push(error)
      throw error
    })
    const executor = createRequestExecutor(h.deps)
    try {
      const outcome = await settle(
        executor.execute(NON_STREAM_URL, CHAT_INIT()),
      )
      expect(h.deps.config.max_account_switches).toBe(1)
      expect(refreshedIndexes(h)).toEqual(['refresh-0', 'refresh-1'])
      expect(transportErrors).toHaveLength(
        ANTIGRAVITY_ENDPOINT_FALLBACKS.length,
      )
      expect(physicalAttempts(h)).toEqual([
        { account: 0, origin: firstEndpoint },
        ...ANTIGRAVITY_ENDPOINT_FALLBACKS.map((origin) => ({
          account: 1,
          origin,
        })),
      ])
      await expectTransportOutcome(outcome)
    } finally {
      await executor.dispose()
    }
  })

  it('production transport refusal supersedes an unstructured daily 404 with one account', async () => {
    const transportError = Object.assign(
      new Error('a3 synthetic production endpoint reset'),
      { code: 'ECONNRESET' },
    )
    const events: string[] = []
    const h = makeA3Harness(
      async (_call, index) => {
        if (index === 0) {
          events.push('daily-unstructured-404')
          return new Response('unstructured wrong endpoint', {
            status: 404,
            headers: { 'content-type': 'text/plain' },
          })
        }
        events.push('production-transport-rejection')
        throw transportError
      },
      { accountCount: 1 },
    )
    const executor = createRequestExecutor(h.deps)
    try {
      const outcome = await settle(
        executor.execute(NON_STREAM_URL, CHAT_INIT()),
      )
      expect(h.deps.config.max_account_switches).toBe(1)
      expect(refreshedIndexes(h)).toEqual(['refresh-0'])
      expect(events).toEqual([
        'daily-unstructured-404',
        'production-transport-rejection',
      ])
      expect(physicalAttempts(h)).toEqual(
        ANTIGRAVITY_ENDPOINT_FALLBACKS.map((origin) => ({
          account: 0,
          origin,
        })),
      )
      await expectTransportOutcome(outcome)
    } finally {
      await executor.dispose()
    }
  })

  it('a later main success is returned instead of a retained earlier HTTP failure', async () => {
    const h = makeA3Harness(async (call) =>
      accountFromCall(call) === 0
        ? quotaFailure('http-before-success')
        : okJson(),
    )
    const executor = createRequestExecutor(h.deps)
    try {
      const outcome = await settle(
        executor.execute(NON_STREAM_URL, CHAT_INIT()),
      )
      expect(h.deps.config.max_account_switches).toBe(1)
      expect(refreshedIndexes(h)).toEqual(['refresh-0', 'refresh-1'])
      expect(physicalAttempts(h)).toEqual([
        { account: 0, origin: firstEndpoint },
        { account: 1, origin: firstEndpoint },
      ])
      expect(outcome.kind).toBe('response')
      if (outcome.kind === 'response') {
        expect(outcome.response.status).toBe(200)
        expect(await outcome.response.text()).toContain('hi')
      }
    } finally {
      await executor.dispose()
    }
  })

  it('post-send response transform failures do not replace a retained HTTP main failure', async () => {
    const transformError = Object.assign(
      new Error('a3 synthetic post-send response transform failure'),
      { code: 'A3_RESPONSE_TRANSFORM' },
    )
    const transformFailures: Error[] = []
    const h = makeA3Harness(async (call) =>
      accountFromCall(call) === 0
        ? quotaFailure('http-before-transform')
        : okJson(),
    )
    const executor = createRequestExecutor({
      ...h.deps,
      wire: transformFailureWire(h, transformError, () =>
        transformFailures.push(transformError),
      ),
    })
    try {
      const outcome = await settle(
        executor.execute(NON_STREAM_URL, CHAT_INIT()),
      )
      expect(h.deps.config.max_account_switches).toBe(1)
      expect(refreshedIndexes(h)).toEqual(['refresh-0', 'refresh-1'])
      expect(physicalAttempts(h)).toEqual([
        { account: 0, origin: firstEndpoint },
        ...ANTIGRAVITY_ENDPOINT_FALLBACKS.map((origin) => ({
          account: 1,
          origin,
        })),
      ])
      expect(transformFailures).toHaveLength(
        ANTIGRAVITY_ENDPOINT_FALLBACKS.length,
      )
      await expectQuotaResponse(outcome)
    } finally {
      await executor.dispose()
    }
  })

  it('an auxiliary transport rejection cannot replace a retained main HTTP failure', async () => {
    const auxiliaryError = Object.assign(
      new Error('a3 synthetic cache-warmup sender rejection'),
      { code: 'A3_AUXILIARY_FAILURE' },
    )
    const transformError = Object.assign(
      new Error('a3 synthetic post-send response transform failure'),
      { code: 'A3_RESPONSE_TRANSFORM' },
    )
    const events: string[] = []
    const transformFailures: Error[] = []
    let accountOneSends = 0
    const h = makeA3Harness(
      async (call) => {
        const account = accountFromCall(call)
        const origin = new URL(call.url).origin
        if (account === 0) {
          events.push(`main:account-0:${origin}:429`)
          return quotaFailure('http-before-auxiliary')
        }
        accountOneSends++
        if (accountOneSends === 1) {
          events.push(`auxiliary:account-1:${origin}:rejection`)
          throw auxiliaryError
        }
        events.push(`main:account-1:${origin}:success`)
        return okJson()
      },
      { config: { cache_warmup_on_switch: true } },
    )
    const executor = createRequestExecutor({
      ...h.deps,
      wire: transformFailureWire(h, transformError, () =>
        transformFailures.push(transformError),
      ),
    })
    try {
      const outcome = await settle(
        executor.execute(NON_STREAM_URL, CHAT_INIT()),
      )
      expect(h.deps.config.max_account_switches).toBe(1)
      expect(refreshedIndexes(h)).toEqual(['refresh-0', 'refresh-1'])
      expect(events).toEqual([
        `main:account-0:${firstEndpoint}:429`,
        `auxiliary:account-1:${firstEndpoint}:rejection`,
        ...ANTIGRAVITY_ENDPOINT_FALLBACKS.map(
          (origin) => `main:account-1:${origin}:success`,
        ),
      ])
      expect(physicalAttempts(h)).toEqual([
        { account: 0, origin: firstEndpoint },
        { account: 1, origin: firstEndpoint },
        ...ANTIGRAVITY_ENDPOINT_FALLBACKS.map((origin) => ({
          account: 1,
          origin,
        })),
      ])
      expect(transformFailures).toHaveLength(
        ANTIGRAVITY_ENDPOINT_FALLBACKS.length,
      )
      await expectQuotaResponse(outcome)
    } finally {
      await executor.dispose()
    }
  })

  it('caller abort after retained HTTP failure preserves the caller reason', async () => {
    const controller = new AbortController()
    const reason = new Error('a3 caller cancellation')
    const secondSendStarted = Promise.withResolvers<void>()
    const h = makeA3Harness(async (call) => {
      if (accountFromCall(call) === 0) return quotaFailure('http-before-abort')
      secondSendStarted.resolve()
      return new Promise<never>(() => {})
    })
    const executor = createRequestExecutor(h.deps)
    try {
      const pending = executor.execute(
        NON_STREAM_URL,
        CHAT_INIT(controller.signal),
      )
      void pending.catch(() => {})
      await secondSendStarted.promise
      controller.abort(reason)
      await expect(pending).rejects.toBe(reason)
      expect(refreshedIndexes(h)).toEqual(['refresh-0', 'refresh-1'])
      expect(physicalAttempts(h)).toEqual([
        { account: 0, origin: firstEndpoint },
        { account: 1, origin: firstEndpoint },
      ])
    } finally {
      controller.abort(reason)
      await executor.dispose()
    }
  })

  it('failed vault 401 re-admission preserves the latest 401 after an earlier retained HTTP failure', async () => {
    const reports: Array<{ accountIndex: number; status: number }> = []
    const reAdmissionError = new Error(
      'a3 synthetic vault re-admission failure',
    )
    let admissions = 0
    const h = makeA3Harness(async (call) =>
      accountFromCall(call) === 0
        ? quotaFailure('http-before-vault-401')
        : new Response(
            JSON.stringify({
              error: {
                code: 401,
                status: 'UNAUTHENTICATED',
                message: 'a3 synthetic vault 401',
              },
            }),
            {
              status: 401,
              headers: {
                'content-type': 'application/json',
                'x-a3-response-id': 'vault-401',
              },
            },
          ),
    )
    const executor = createRequestExecutor(
      vaultDeps(h, async (account) => {
        admissions++
        if (admissions === 3) throw reAdmissionError
        return {
          credentialId: `a3-vault-credential-${account.index}`,
          accountIdentity: `a3-vault-identity-${account.index}`,
          recordVersion: 1,
          accessToken: `a3-vault-${account.index}`,
          projectId: 'a3-vault-project',
          report401: async (status) =>
            reports.push({ accountIndex: account.index, status }),
        }
      }),
    )
    try {
      const outcome = await settle(
        executor.execute(NON_STREAM_URL, CHAT_INIT()),
      )
      expect(h.deps.config.max_account_switches).toBe(1)
      expect(admissions).toBe(3)
      expect(reports).toEqual([{ accountIndex: 1, status: 401 }])
      expect(h.refreshed).toEqual([])
      expect(physicalAttempts(h)).toEqual([
        { account: 0, origin: firstEndpoint },
        { account: 1, origin: firstEndpoint },
      ])
      expect(outcome.kind).toBe('response')
      if (outcome.kind === 'response') {
        expect(outcome.response.headers.get('x-a3-response-id')).toBeNull()
        await expectReauthorizationRefusal(outcome.response)
      }
    } finally {
      await executor.dispose()
    }
  })

  it('later admission refusal supersedes retained HTTP and transport failures before another send', async () => {
    const admissionError = new EngineRefusalError('authority_changed')
    const admissionObservations: Array<ReturnType<typeof physicalAttempts>> = []
    const events: string[] = []
    const h = makeA3Harness(async (call) => {
      const account = accountFromCall(call)
      const origin = new URL(call.url).origin
      if (account === 0) {
        events.push(`main:account-0:${origin}:429`)
        return quotaFailure('http-before-admission-refusal')
      }
      events.push(`main:account-1:${origin}:transport`)
      throw transportFailure(0)
    })
    const executor = createRequestExecutor({
      ...h.deps,
      assertAdmission: async () => {
        if (h.calls.length < 2) return
        admissionObservations.push(physicalAttempts(h))
        throw admissionError
      },
    })
    const expectedAttempts = [
      { account: 0, origin: firstEndpoint },
      { account: 1, origin: firstEndpoint },
    ]
    try {
      const outcome = await settle(
        executor.execute(NON_STREAM_URL, CHAT_INIT()),
      )
      expect(h.deps.config.max_account_switches).toBe(1)
      expect(refreshedIndexes(h)).toEqual(['refresh-0', 'refresh-1'])
      expect(events).toEqual([
        `main:account-0:${firstEndpoint}:429`,
        `main:account-1:${firstEndpoint}:transport`,
      ])
      expect(admissionObservations.length).toBeGreaterThan(0)
      for (const observed of admissionObservations)
        expect(observed).toEqual(expectedAttempts)
      expect(physicalAttempts(h)).toEqual(expectedAttempts)
      expect(outcome.kind).toBe('error')
      if (outcome.kind === 'error')
        expect(outcome.error).toMatchObject({
          id: 'authority_changed',
          message:
            'Antigravity credential authority changed. No further local account operations were performed.',
        })
    } finally {
      await executor.dispose()
    }
  })

  it('a later generic wire preparation error supersedes an earlier transport failure', async () => {
    const preparationError = Object.assign(
      new Error('a3 synthetic later wire preparation failure'),
      { code: 'A3_PREPARATION' },
    )
    const transportErrors: Error[] = []
    const preparationEndpoints: string[] = []
    const h = makeA3Harness(
      async () => {
        const error = transportFailure(transportErrors.length)
        transportErrors.push(error)
        throw error
      },
      { accountCount: 1 },
    )
    const finalEndpoint = ANTIGRAVITY_ENDPOINT_FALLBACKS.at(-1)
    if (!finalEndpoint)
      throw new Error('A3 assessment requires a final endpoint')
    const debug = spyOn(h.deps.logger, 'debug')
    const prepare = h.deps.wire.prepare
    const executor = createRequestExecutor({
      ...h.deps,
      wire: {
        ...h.deps.wire,
        prepare: (...args: Parameters<RequestWire['prepare']>) => {
          const endpoint = args[4]
          if (endpoint === finalEndpoint) {
            preparationEndpoints.push(finalEndpoint)
            throw preparationError
          }
          return prepare(...args)
        },
      },
    })
    try {
      const outcome = await settle(
        executor.execute(NON_STREAM_URL, CHAT_INIT()),
      )
      const precedingEndpoints = ANTIGRAVITY_ENDPOINT_FALLBACKS.slice(0, -1)
      expect(h.deps.config.max_account_switches).toBe(1)
      expect(refreshedIndexes(h)).toEqual(['refresh-0'])
      expect(transportErrors).toHaveLength(precedingEndpoints.length)
      expect(physicalAttempts(h)).toEqual(
        precedingEndpoints.map((origin) => ({ account: 0, origin })),
      )
      expect(preparationEndpoints).toEqual([finalEndpoint])
      await expectTransportOutcome(outcome)
      expect(debug).toHaveBeenCalledWith('All Antigravity endpoints failed', {
        error: String(preparationError),
      })
    } finally {
      await executor.dispose()
    }
  })
})
