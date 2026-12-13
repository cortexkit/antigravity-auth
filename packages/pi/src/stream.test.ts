import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  mock,
  spyOn,
} from 'bun:test'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as actualCore from '@cortexkit/antigravity-auth-core'
import {
  convertGeminiToolCallPart,
  createRequestWire,
  createRequestWireLocation,
  ENGINE_REFUSALS,
  mapRequestUsage,
  parseGeminiSse,
} from '@cortexkit/antigravity-auth-core/engine'
import {
  type Api,
  type Context,
  type Model,
  normalizeContext,
  type ThinkingLevel,
} from '@earendil-works/pi-ai'
import type { ProviderConfig } from '@earendil-works/pi-coding-agent'
import { ModelRegistry, ModelRuntime } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import {
  hostFileError,
  hostFileErrorKinds,
  retryHintPath,
} from '../../../test/support/host-file-errors.test.ts'
import { vaultWaitClock } from '../../../test/support/vault-wait-clock.test.ts'
import opusLow from '../../../test-fixtures/agy-cli-1.3.3/native-opus-low.json'
import sonnetLow from '../../../test-fixtures/agy-cli-1.3.3/native-sonnet-low.json'
import carbonLow from '../../../test-fixtures/agy-cli-1.5.5/native-carbon-low.json'
import neon from '../../../test-fixtures/agy-cli-1.5.9/neon-evidence.json'
import {
  assertIdentity,
  assertUserAgent,
  captures,
  signature,
  toolNames,
} from '../../../test-fixtures/agy-cli-1.5.23/assert-identity.test'
import stockPiPrompt from '../../../test-fixtures/pi-1.5.2-system-prompt.json'
import { outageVault } from '../../core/src/__fixtures__/vault-outage.ts'
import { expectNoOpenCodeRetryHints } from '../../opencode/src/plugin/__fixtures__/opencode-retry-hints.test.ts'
import { rememberPackedRefresh } from './credential-cache.ts'
import { createPiRequestDiagnostics } from './request-diagnostics.ts'
import type { PiVaultSelection } from './request-engine.ts'
import { defaultPiRequestSettings } from './request-settings.ts'

const ensureProjectContextMock = mock(async () => ({
  auth: {
    type: 'oauth' as const,
    refresh: '',
    access: 'test-token',
    expires: 0,
  },
  effectiveProjectId: 'test-project',
}))
const fetchWithAgyCliTransportMock = mock()
let bypassHarnessRewrite = false
const rewriteHarnessIdentity = actualCore.rewriteHarnessIdentity

mock.module('@cortexkit/antigravity-auth-core', () => ({
  ...actualCore,
  ensureProjectContext: ensureProjectContextMock,
  fetchWithAgyCliTransport: fetchWithAgyCliTransportMock,
  rewriteHarnessIdentity: (text: string) =>
    bypassHarnessRewrite ? text : rewriteHarnessIdentity(text),
}))

const {
  resolvePiAntigravityModel,
  streamCortexKitAntigravity: startLocalStream,
  createCortexKitAntigravityVaultStream,
} = await import('./stream.ts')
const { createPiRequestEngine } = await import('./request-engine.ts')

// Keep failures in one test from marking a later test's synthetic login as refused.
let testEngine: ReturnType<typeof createPiRequestEngine>
beforeEach(() => {
  testEngine = createPiRequestEngine()
})
afterEach(() => testEngine.dispose())

function streamCortexKitAntigravity(
  ...args: Parameters<typeof startLocalStream>
) {
  const [model, context, options, admit, clock] = args
  return startLocalStream(
    model,
    context,
    options,
    admit,
    clock,
    clock ? undefined : testEngine,
  )
}

function fakeModel(id = 'antigravity-gemini-4-neon-medium'): Model<Api> {
  return {
    id,
    api: 'google-generative-ai',
    provider: 'google',
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  } as unknown as Model<Api>
}

function finalizePiAntigravityRequest(
  request: Record<string, unknown>,
  model: string,
  scope: actualCore.AgyRequestScope,
) {
  const { debug, dump, logger } = createPiRequestDiagnostics(
    () => defaultPiRequestSettings,
  )
  const wire = createRequestWire(
    createRequestWireLocation({
      signatures: {
        keepThinking: false,
        signatureStore: {
          get: () => undefined,
          has: () => false,
          delete() {},
          set() {},
        },
        cacheSignature() {},
        getCachedSignature: () => undefined,
      },
      debug: { ...debug, isDebugTuiEnabled: () => false, logCacheStats() {} },
      logger,
    }),
    {
      pluginSessionId: 'test',
      defaultSession: scope.session,
      debugMessagePrefix: 'test',
      helperLog: logger,
      dump,
    },
  )
  const sent = wire.prepare(
    'https://generativelanguage.googleapis.com/v1beta/models/' +
      model +
      ':streamGenerateContent?alt=sse',
    { method: 'POST', body: JSON.stringify(request) },
    'bearer',
    'project',
    undefined,
    false,
    {
      agySession: scope.session,
      agyRequestTimestamp: scope.timestamp,
    },
  )
  const parsed = JSON.parse(String(sent.init.body))
  for (const key of Object.keys(request)) delete request[key]
  Object.assign(request, parsed.request)
  return parsed.requestId
}

function vaultSelection(
  accessToken: string,
  projectId: string,
): PiVaultSelection {
  const route = {
    routeId: 'test-route',
    credentialId: 'test-credential',
    accountIdentity: 'test-account',
    label: 'Test',
  }
  const first = {
    ...route,
    accessToken,
    projectId,
    recordVersion: 1,
    report401: async () => {},
  }
  return { route, first, admit: async () => first }
}

function sseResponse(frames: string[]): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder()
      for (const frame of frames) {
        controller.enqueue(encoder.encode(frame))
      }
      controller.close()
    },
  })
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

function openSseResponse(frame: string): {
  response: Response
  wasCancelled: () => boolean
} {
  let cancelled = false
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(frame))
    },
    cancel() {
      cancelled = true
    },
  })
  return {
    response: new Response(body, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    }),
    wasCancelled: () => cancelled,
  }
}

function userContext(): Context {
  return { messages: [{ role: 'user', content: 'test', timestamp: 1 }] }
}

it.each(
  hostFileErrorKinds,
)('keeps a Pi model call %s error out of the error event', async (kind) => {
  const error = await hostFileError(kind)
  const directory = await mkdtemp(join(tmpdir(), 'pi-request-logs-'))
  const engine = createPiRequestEngine({
    settings: () => ({ ...defaultPiRequestSettings, log_dir: directory }),
  })
  try {
    const result = await startLocalStream(
      fakeModel(),
      userContext(),
      { apiKey: 'test-token' },
      async () => {
        throw error
      },
      undefined,
      engine,
    ).result()
    expect(result.stopReason).toBe('error')
    expectNoOpenCodeRetryHints(result.errorMessage ?? '')
    expect(result.errorMessage).not.toContain('x.json')
    // File diagnostics belong in Pi's configured log directory, not the host logger.
    const logs = (await Bun.file(join(directory, 'pi-antigravity.log')).text())
      .trim()
      .split('\n')
    expect(logs.filter((line) => line.includes(retryHintPath))).toHaveLength(1)
  } finally {
    await engine.dispose()
    await rm(directory, { recursive: true, force: true })
  }
})

function observeCallerListeners(signal: AbortSignal) {
  const listeners = new Set<EventListenerOrEventListenerObject>()
  const add = signal.addEventListener.bind(signal)
  const remove = signal.removeEventListener.bind(signal)
  signal.addEventListener = (
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ) => {
    if (type === 'abort' && listener) listeners.add(listener)
    add(type, listener, options)
  }
  signal.removeEventListener = (
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | EventListenerOptions,
  ) => {
    if (type === 'abort' && listener) listeners.delete(listener)
    remove(type, listener, options)
  }
  return listeners
}

function httpErrorResponse(failure?: Error) {
  const chunks = ['upstream ', 'failure']
  let nextChunk = 0
  let pendingPulls = 0
  let terminal: 'EOF' | 'error' | undefined
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        pendingPulls++
        try {
          await Promise.resolve()
          const chunk = chunks[nextChunk]
          if (chunk !== undefined) {
            nextChunk++
            controller.enqueue(new TextEncoder().encode(chunk))
          } else if (failure) {
            terminal = 'error'
            controller.error(failure)
          } else {
            terminal = 'EOF'
            controller.close()
          }
        } finally {
          pendingPulls--
        }
      },
    },
    { highWaterMark: 0 },
  )
  return {
    response: new Response(body, { status: 418 }),
    state: () => ({ nextChunk, pendingPulls, terminal }),
  }
}

async function runStream(
  model: Model<Api>,
  response: Response,
  sessionId: string,
  onAbort?: () => void,
  reasoning?: ThinkingLevel,
  signal?: AbortSignal,
) {
  fetchWithAgyCliTransportMock.mockImplementationOnce(
    async (
      _url: string,
      _init: RequestInit,
      transportOptions?: { signal?: AbortSignal | null },
    ) => {
      if (onAbort)
        transportOptions?.signal?.addEventListener('abort', onAbort, {
          once: true,
        })
      return response
    },
  )
  return collectStream(
    streamCortexKitAntigravity(model, userContext(), {
      apiKey: 'test-token',
      sessionId,
      reasoning,
      signal,
    }),
  )
}

function terminalTextResponse(): Response {
  return sseResponse([
    'data: {"response":{"candidates":[{"content":{"parts":[{"text":"answer"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":2}}}\n\n',
  ])
}

async function runRateLimit(body: string, headers?: HeadersInit) {
  const waits: number[] = []
  let instant = Date.now()
  const wall = spyOn(Date, 'now').mockImplementation(() => instant)
  const realTimeout = globalThis.setTimeout
  const sleep = spyOn(globalThis, 'setTimeout').mockImplementation(((
    callback: (...args: unknown[]) => void,
    delay?: number,
    ...args: unknown[]
  ) => {
    if (
      delay === undefined ||
      delay < 1000 ||
      delay >= actualCore.PRE_RESPONSE_DEADLINE_MS
    )
      return realTimeout(callback, delay, ...args)
    waits.push(delay)
    return realTimeout(() => {
      instant += delay
      callback(...args)
    }, 0)
  }) as typeof setTimeout)
  const engine = createPiRequestEngine({
    preResponseClock: {
      now: () => instant,
      schedule(callback, delay) {
        const timer = realTimeout(callback, delay)
        timer.unref()
        return () => clearTimeout(timer)
      },
    },
  })
  fetchWithAgyCliTransportMock.mockImplementation(
    async () => new Response(body, { status: 429, headers }),
  )
  try {
    const turn = await collectStream(
      startLocalStream(
        fakeModel(),
        userContext(),
        {
          apiKey: 'test-token',
          sessionId: 'rate-limit',
        },
        undefined,
        undefined,
        engine,
      ),
    )
    return { ...turn, waits }
  } finally {
    await engine.dispose()
    sleep.mockRestore()
    wall.mockRestore()
  }
}

describe('selected credential boundary', () => {
  it('sends identical rewritten harness instructions on consecutive turns of one Pi session', async () => {
    const phrase = stockPiPrompt.input.join('\n')
    const bodies: Record<string, any>[] = []
    fetchWithAgyCliTransportMock.mockImplementation(
      async (_url: string, init: RequestInit) => {
        bodies.push(JSON.parse(String(init.body)).request)
        return terminalTextResponse()
      },
    )
    for (let turn = 0; turn < 2; turn++) {
      const { result } = await collectStream(
        streamCortexKitAntigravity(
          fakeModel(),
          {
            ...userContext(),
            systemPrompt: phrase,
          },
          { apiKey: 'test-token', sessionId: 'harness-stable-session' },
        ),
      )
      expect(result.stopReason).toBe('stop')
    }
    expect(bodies).toHaveLength(2)
    expect(JSON.stringify(bodies[0]!.systemInstruction)).not.toContain(
      'running inside pi',
    )
    expect(bodies[0]!.systemInstruction.parts[0].text).toBe(
      stockPiPrompt.output.join('\n'),
    )
    expect(JSON.stringify(bodies[1]!.systemInstruction)).toBe(
      JSON.stringify(bodies[0]!.systemInstruction),
    )
  })

  it('bounds retries for an unconfirmed refusal with a long retry hint', async () => {
    const { events, result, waits } = await runRateLimit(
      JSON.stringify({
        error: {
          code: 429,
          status: 'RESOURCE_EXHAUSTED',
          message: 'Request refused',
        },
      }),
      { 'retry-after': '90' },
    )
    expect(events.map((event) => event.type)).toEqual(['start', 'error'])
    // The same account retries twice, with the provider's long hint capped.
    expect(fetchWithAgyCliTransportMock).toHaveBeenCalledTimes(3)
    expect(waits).toEqual([30_000, 30_000])
    expect(result.errorMessage).toBe(
      'Antigravity refused the request without a stated reason. If this keeps happening, change the agent system prompt or wait before sending another request.',
    )
    expect(result.errorMessage).not.toMatch(/429|500|502|503|504|524/)
  })

  it('retries the exact Google message-only refusal as an unconfirmed limit', async () => {
    const { events, result, waits } = await runRateLimit(
      JSON.stringify({
        error: {
          code: 429,
          message: 'Resource has been exhausted (e.g. check quota).',
          status: 'RESOURCE_EXHAUSTED',
        },
      }),
    )
    expect(events.map((event) => event.type)).toEqual(['start', 'error'])
    // Without a retry hint, the unconfirmed refusal uses two short waits.
    expect(fetchWithAgyCliTransportMock).toHaveBeenCalledTimes(3)
    expect(waits).toEqual([5000, 5000])
    expect(result.errorMessage).toBe(
      'Antigravity refused the request without a stated reason. If this keeps happening, change the agent system prompt or wait before sending another request.',
    )
    expect(result.errorMessage).not.toMatch(/429|500|502|503|504|524/)
  })

  it('returns the fixed slowdown refusal after the engine same-account waits', async () => {
    const body = JSON.stringify({
      error: {
        code: 429,
        message: 'Request refused',
        details: [
          {
            '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
            reason: 'RATE_LIMIT_EXCEEDED',
          },
        ],
      },
    })
    const { events, result, waits } = await runRateLimit(body)
    // Replies within the two-second deduplication window share a quick retry; the final refusal backs off.
    expect(fetchWithAgyCliTransportMock).toHaveBeenCalledTimes(3)
    expect(waits).toEqual([1000, 1000, 2000])
    expect(events.map((event) => event.type)).toEqual(['start', 'error'])
    expect(result.stopReason).toBe('error')
    expect(result.errorMessage).toBe(
      'Antigravity asked to slow down. Wait before sending another request.',
    )
  })

  it('keeps the quota refusal for structured QUOTA_EXHAUSTED', async () => {
    const { events, result } = await runRateLimit(
      JSON.stringify({
        error: {
          message: 'Request refused',
          details: [
            {
              '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
              reason: 'QUOTA_EXHAUSTED',
            },
          ],
        },
      }),
    )
    expect(events.map((event) => event.type)).toEqual(['start', 'error'])
    expect(result.stopReason).toBe('error')
    expect(result.errorMessage).toBe('Antigravity quota has been used up.')
  })

  it('leaves no mark or retry when a Pi rewrite seam sends a recognised phrase', async () => {
    bypassHarnessRewrite = true
    const phrase = 'You are a coding assistant running inside pi.'
    fetchWithAgyCliTransportMock.mockImplementationOnce(
      async (_url: string, init: RequestInit) => {
        expect(
          JSON.parse(String(init.body)).request.systemInstruction.parts[0].text,
        ).toBe(phrase)
        return new Response(
          JSON.stringify({ error: { status: 'RESOURCE_EXHAUSTED' } }),
          { status: 429 },
        )
      },
    )
    try {
      const { result } = await collectStream(
        streamCortexKitAntigravity(
          fakeModel(),
          {
            ...userContext(),
            systemPrompt: phrase,
          },
          { apiKey: 'test-token', sessionId: 'bypassed-rewrite' },
        ),
      )
      expect(fetchWithAgyCliTransportMock).toHaveBeenCalledTimes(1)
      expect(result.stopReason).toBe('error')
      expect(result.errorMessage).toBe(
        'Antigravity refused the request without a stated reason. If this keeps happening, change the agent system prompt or wait before sending another request.',
      )
      expect(result.errorMessage).not.toMatch(/429|500|502|503|504|524/)
    } finally {
      bypassHarnessRewrite = false
    }
  })
  it('refuses local dispatch when enrollment changes during project resolution', async () => {
    let admitted = true
    ensureProjectContextMock.mockImplementationOnce(async () => {
      admitted = false
      return {
        auth: { type: 'oauth', refresh: '', access: 'test-token', expires: 0 },
        effectiveProjectId: 'test-project',
      }
    })
    fetchWithAgyCliTransportMock.mockImplementationOnce(async () =>
      terminalTextResponse(),
    )
    const { result } = await collectStream(
      streamCortexKitAntigravity(
        fakeModel(),
        userContext(),
        { apiKey: 'test-token' },
        async () => {
          if (!admitted)
            throw new actualCore.HostRefusalError('local enrollment changed')
        },
      ),
    )
    expect(result.errorMessage).toContain('local enrollment changed')
    expect(fetchWithAgyCliTransportMock).not.toHaveBeenCalled()
  })

  it('production Pi provider refuses enrollment approved during its project await', async () => {
    const root = await realpath(
      await mkdtemp(
        join(
          process.platform === 'win32' ? tmpdir() : '/tmp',
          'pi-public-authority-',
        ),
      ),
    )
    try {
      const { registerCortexKitPiAntigravity } = await import('./index.ts')
      const { PiVaultSetup, PI_ANTIGRAVITY_ENROLLMENT_NAME } = await import(
        './vault-setup.ts'
      )
      const claustrum = await actualCore.loadCommonAuthClaustrum()
      const nativeAuthPath = join(root, 'auth.json')
      const native = {
        type: 'oauth' as const,
        access: 'test-token',
        refresh: 'synthetic-refresh|project',
        expires: Date.now() + 3_600_000,
      }
      await writeFile(nativeAuthPath, JSON.stringify({ google: native }))
      const vaultDir = join(root, 'vault')
      const modeFile = join(vaultDir, 'pi-mode.json')
      const setup = new PiVaultSetup({
        claustrum,
        stateDir: vaultDir,
        modeFile,
        readHostSlot: () => native,
        connectEnrollment: async () => ({
          enrollPropose: async () => ({ requestId: 'synthetic-request' }),
          enrollPoll: async () => ({
            status: 'approved' as const,
            name: PI_ANTIGRAVITY_ENROLLMENT_NAME,
            token: 'b'.repeat(64),
            tokenGeneration: 1,
          }),
          close() {},
        }),
      })
      const registerProvider = mock()
      await registerCortexKitPiAntigravity(
        {
          registerProvider,
          registerCommand: mock(),
        },
        {
          vaultDir,
          modeFile,
          nativeAuthPath,
          nativeStashPath: join(vaultDir, 'stash.json'),
          loadClaustrum: async () => claustrum,
          readHostSlot: () => native,
        },
      )
      const provider = registerProvider.mock.calls[0]?.[1] as
        | ProviderConfig
        | undefined
      const localStream = provider?.streamSimple
      if (!localStream) throw new Error('local Pi provider was not registered')
      ensureProjectContextMock.mockImplementationOnce(async () => {
        expect((await setup.connectStep()).state).toBe('approved')
        expect(
          await actualCore.vaultAuthority(
            setup.paths,
            PI_ANTIGRAVITY_ENROLLMENT_NAME,
            claustrum,
          ),
        ).toBe('vault')
        return {
          auth: {
            type: 'oauth',
            refresh: '',
            access: 'test-token',
            expires: 0,
          },
          effectiveProjectId: 'test-project',
        }
      })
      fetchWithAgyCliTransportMock.mockImplementationOnce(async () =>
        terminalTextResponse(),
      )
      const { result } = await collectStream(
        localStream(fakeModel(), normalizeContext(userContext()), {
          apiKey: 'test-token',
        }),
      )
      expect(result.stopReason).toBe('error')
      expect(result.errorMessage).toBe(
        'Antigravity credential authority changed. No further local account operations were performed.',
      )
      expect(ensureProjectContextMock).toHaveBeenCalledTimes(1)
      expect(fetchWithAgyCliTransportMock).not.toHaveBeenCalled()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('redacts a project ID echoed by project resolution errors', async () => {
    const projectId = 'my-real-project-123456'
    rememberPackedRefresh('project-resolution-token', `refresh|${projectId}|`)
    ensureProjectContextMock.mockImplementationOnce(async () => {
      throw new Error(`project lookup echo ${projectId}`)
    })

    const { result } = await collectStream(
      streamCortexKitAntigravity(fakeModel(), userContext(), {
        apiKey: 'project-resolution-token',
      }),
    )

    expect(result.stopReason).toBe('error')
    expect(result.errorMessage).not.toContain(projectId)
    expect(result.errorMessage).not.toContain('my-r****3456')
    expect(fetchWithAgyCliTransportMock).not.toHaveBeenCalled()
  })

  const refusalText = {
    transport:
      'Antigravity could not communicate with Google. Check the plugin log for details.',
    http: ENGINE_REFUSALS.upstream_http.text,
    'generic-http':
      'Google refused the Antigravity request. Check the plugin log for details.',
    sse: 'Antigravity returned an embedded error.',
  } as const

  for (const source of ['transport', 'http', 'generic-http', 'sse'] as const) {
    it(`keeps credentials out of Pi ${source} refusals and masks the plugin diagnostic`, async () => {
      const detail =
        'echo test-token test-project Bearer another-token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature'
      fetchWithAgyCliTransportMock.mockImplementation(async () => {
        if (source === 'transport') throw new Error(detail)
        if (source === 'http') return new Response(detail, { status: 403 })
        if (source === 'generic-http')
          return new Response(detail, { status: 418 })
        return sseResponse([
          `data: ${JSON.stringify({ response: { error: { code: 403, status: 'PERMISSION_DENIED', message: detail } } })}\n\n`,
        ])
      })
      const directory = await mkdtemp(join(tmpdir(), 'pi-refusal-log-'))
      const engine = createPiRequestEngine({
        settings: () => ({
          ...defaultPiRequestSettings,
          log_dir: directory,
          log_level: 'debug',
        }),
      })
      try {
        const { result } = await collectStream(
          startLocalStream(
            fakeModel(),
            userContext(),
            { apiKey: 'test-token' },
            undefined,
            undefined,
            engine,
          ),
        )
        expect(result.stopReason).toBe('error')
        expect(result.errorMessage).toBe(refusalText[source])
        expect(result.errorMessage).not.toContain('test-token')
        expect(result.errorMessage).not.toContain('test-project')
        expect(result.errorMessage).not.toContain('test****ject')
        expect(result.errorMessage).not.toContain('[credential]')
        const log = await Bun.file(join(directory, 'pi-antigravity.log')).text()
        if (source !== 'http')
          expect(log).toContain(
            'echo [credential] test****ject [credential] [credential]',
          )
        for (const secret of [
          'test-token',
          'test-project',
          'another-token',
          'eyJ',
        ])
          expect(log).not.toContain(secret)
      } finally {
        await engine.dispose()
        await rm(directory, { recursive: true, force: true })
      }
    })
  }

  for (const source of [
    'transport',
    'http',
    'generic-http',
    'sse',
    'success',
  ] as const) {
    it(`uses the genuinely served opaque vault token at the Pi ${source} boundary`, async () => {
      const root = await realpath(
        await mkdtemp(join(tmpdir(), 'pi-vault-redaction-')),
      )
      const claustrum = await actualCore.loadCommonAuthClaustrum()
      const fs = await actualCore.loadCommonAuthFs()
      const tokenPath = join(root, 'enrollment-token.json')
      await writeFile(
        tokenPath,
        JSON.stringify({ token: 'ab'.repeat(32), token_generation: 1 }),
        { mode: 0o600 },
      )
      const opaque = 'opaque_selected_vault_734a1'
      const project = 'vault-project'
      const detail = `echo ${opaque} ${project}`
      const engine = createPiRequestEngine({
        settings: () => ({
          ...defaultPiRequestSettings,
          log_dir: root,
          log_level: 'debug',
        }),
      })
      let admissions = 0
      const vault = actualCore.createAntigravityVaultAccountSource({
        claustrum,
        host: 'pi',
        rosterPath: join(root, 'roster.json'),
        tokenPath,
        isCustodyActive: () => true,
        reporterSource: 'direct',
        state: { path: join(root, 'state.json'), fs },
        logger: { warn() {}, debug() {} },
        connect: async () => ({
          listScoped: async () => ({
            view: 'synthetic-vault-view',
            rows: [
              {
                id: 'cred-1',
                categories: ['antigravity-native'],
                credentialType: 'oauth' as const,
                serves: [],
                providerIds: [],
                refreshAdapter: 'antigravity',
                state: 'active' as const,
                recordVersion: 1,
                operations: ['read'],
                createdAtMs: null,
                accountId: 'account-a',
              },
            ],
            grants: undefined,
            grantTuples: undefined,
          }),
          getScoped: async () => {
            admissions++
            return {
              material: opaque,
              recordVersion: 1,
              expiresAtMs: Date.now() + 3_600_000,
              credentialId: 'cred-1',
              projectId: project,
              accountId: 'account-a',
            }
          },
          reportAuthFailureScoped: async () => {},
          close() {},
        }),
      })
      try {
        const { createPiVaultRequest } = await import('./vault-source.ts')
        const { CUSTODY_PROVIDER_KEY_MARKER } = await import('./index.ts')
        const send = createPiVaultRequest({
          readMode: () => ({
            ok: true,
            record: { version: 1, mode: 'custody' },
          }),
          source: async () => vault,
        })
        fetchWithAgyCliTransportMock.mockImplementation(async (_url, init) => {
          expect(new Headers(init.headers).get('authorization')).toBe(
            `Bearer ${opaque}`,
          )
          if (source === 'transport') throw new Error(detail)
          if (source === 'http') return new Response(detail, { status: 403 })
          if (source === 'generic-http')
            return new Response(detail, { status: 418 })
          return sseResponse([
            `data: ${JSON.stringify({ response: source === 'sse' ? { error: { code: 403, message: detail } } : { candidates: [{ content: { parts: [{ text: opaque }] }, finishReason: 'STOP' }] } })}\n\n`,
          ])
        })
        const { result } = await collectStream(
          createCortexKitAntigravityVaultStream(
            send,
            CUSTODY_PROVIDER_KEY_MARKER,
            undefined,
            engine,
          )(fakeModel(), userContext(), {
            apiKey: CUSTODY_PROVIDER_KEY_MARKER,
          }),
        )
        // The backup endpoint needs its own vault admission for the bearer and project.
        expect(admissions).toBe(source === 'transport' ? 2 : 1)
        expect(ensureProjectContextMock).not.toHaveBeenCalled()
        if (source === 'success') {
          expect(result.stopReason).toBe('stop')
          expect(result.content).toEqual([{ type: 'text', text: opaque }])
        } else {
          expect(result.stopReason).toBe('error')
          expect(result.errorMessage).not.toContain(opaque)
          expect(result.errorMessage).toBe(refusalText[source])
          expect(result.errorMessage).not.toContain('[credential]')
          expect(result.errorMessage).not.toContain('vaul****ject')
          const log = await Bun.file(join(root, 'pi-antigravity.log')).text()
          if (source !== 'http')
            expect(log).toContain('echo [credential] vaul****ject')
          expect(log).not.toContain(opaque)
          expect(log).not.toContain(project)
        }
      } finally {
        await engine.dispose()
        vault.close()
        await rm(root, { recursive: true, force: true })
      }
    })
  }

  it('preserves error-looking successful Pi content exactly', async () => {
    const text =
      'test-token Bearer another-token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature {"error":"test-token"}'
    const { result, events } = await runStream(
      fakeModel(),
      sseResponse([
        `data: ${JSON.stringify({ response: { candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }] } })}\n\n`,
      ]),
      'redaction-success',
    )
    expect(result.content).toEqual([{ type: 'text', text }])
    expect(events.find((event) => event.type === 'text_delta')).toMatchObject({
      delta: text,
    })
  })
})

async function runContextStream(context: Context, sessionId?: string) {
  fetchWithAgyCliTransportMock.mockImplementationOnce(async () =>
    terminalTextResponse(),
  )
  await collectStream(
    streamCortexKitAntigravity(fakeModel(), context, {
      apiKey: 'test-token',
      sessionId,
    }),
  )
  return JSON.parse(
    String(fetchWithAgyCliTransportMock.mock.calls.at(-1)?.[1]?.body),
  )
}

async function collectStream(
  eventStream: ReturnType<typeof streamCortexKitAntigravity>,
) {
  const events = []
  for await (const event of eventStream) {
    events.push(event)
  }
  return { events, result: await eventStream.result() }
}

describe('agy 1.5.23 identity through Pi stream', () => {
  for (const [modelId, first, toolReply] of [
    ['antigravity-gemini-4-neon-high', '034', '050'],
    ['antigravity-claude-sonnet-5-5-low', '087', '094'],
  ] as const) {
    it(`${modelId}: first request, tool continuation and second user turn`, async () => {
      const model = fakeModel(modelId)
      const context: Context = {
        systemPrompt: 'system',
        tools: toolNames.map((name) => ({
          name,
          description: 'tool',
          parameters: Type.Object({}),
        })),
        messages: [{ role: 'user', content: 'prompt', timestamp: 1 }],
      }
      let previous: any
      for (let index = 0; index < 3; index++) {
        fetchWithAgyCliTransportMock.mockImplementationOnce(async () =>
          index === 0
            ? sseResponse([
                `data: ${JSON.stringify({
                  candidates: [
                    {
                      content: {
                        parts: [
                          {
                            functionCall: {
                              name: toolNames[0],
                              args: {},
                              id: 'call',
                            },
                            ...(first === '034'
                              ? { thoughtSignature: signature }
                              : {}),
                          },
                        ],
                      },
                      finishReason: 'STOP',
                    },
                  ],
                })}\n\n`,
              ])
            : terminalTextResponse(),
        )
        const { result } = await collectStream(
          streamCortexKitAntigravity(model, context, {
            apiKey: 'test-token',
            sessionId: `agy-1523-${modelId}`,
          }),
        )
        const envelope = JSON.parse(
          String(fetchWithAgyCliTransportMock.mock.calls.at(-1)?.[1]?.body),
        )
        assertUserAgent(
          new Headers(
            fetchWithAgyCliTransportMock.mock.calls.at(-1)?.[1]?.headers,
          ).get('User-Agent'),
        )
        assertIdentity(
          envelope,
          captures[index === 1 ? toolReply : first],
          index,
          previous,
        )
        previous = envelope
        context.messages.push(result)
        if (index === 0)
          context.messages.push({
            role: 'toolResult',
            toolCallId: 'call',
            toolName: toolNames[0]!,
            content: [{ type: 'text', text: 'result' }],
            isError: false,
            timestamp: 2,
          })
        else
          context.messages.push({
            role: 'user',
            content: 'next turn',
            timestamp: 3,
          })
      }
    })
  }
})

describe('Pi pre-response deadline', () => {
  function clock() {
    let now = 0
    const callbacks = new Map<() => void, number>()
    return {
      now: () => now,
      schedule(callback: () => void, delay: number) {
        callbacks.set(callback, now + delay)
        return () => {
          callbacks.delete(callback)
        }
      },
      advance(ms: number) {
        now += ms
        for (const [callback, at] of [...callbacks])
          if (at <= now && callbacks.delete(callback)) callback()
      },
      pending: () => callbacks.size,
    }
  }

  for (const mode of [
    'local',
    'vault',
    'vault-admission',
    'project',
  ] as const) {
    it(`Pi silent headers emit one native terminal error without text (${mode})`, async () => {
      const time = clock()
      const stall = async () => {
        time.advance(actualCore.PRE_RESPONSE_DEADLINE_MS)
        return new Promise<never>(() => {})
      }
      fetchWithAgyCliTransportMock.mockImplementation(stall)
      if (mode === 'project')
        ensureProjectContextMock.mockImplementationOnce(stall)
      const stream = mode.startsWith('vault')
        ? createCortexKitAntigravityVaultStream(
            async () => {
              if (mode === 'vault-admission') return stall()
              return vaultSelection('vault-token', 'vault-project')
            },
            'marker',
            time,
          )(fakeModel(), userContext(), { apiKey: 'marker' })
        : streamCortexKitAntigravity(
            fakeModel(),
            userContext(),
            { apiKey: 'test-token' },
            undefined,
            time,
          )
      const { events, result } = await collectStream(stream)
      expect(events.filter((event) => event.type === 'error')).toHaveLength(1)
      expect(
        events.some(
          (event) => event.type === 'text_delta' || event.type === 'done',
        ),
      ).toBe(false)
      expect(result.content).toEqual([])
      expect(result.stopReason).toBe('error')
      expect(result.errorMessage).toBe(actualCore.PRE_RESPONSE_TIMEOUT_MESSAGE)
      expect(fetchWithAgyCliTransportMock).toHaveBeenCalledTimes(
        mode === 'project' || mode === 'vault-admission' ? 0 : 1,
      )
      expect(time.pending()).toBe(0)
    })
  }

  it('the permitted changed-version 401 resend shares the original deadline', async () => {
    const time = clock()
    fetchWithAgyCliTransportMock.mockImplementation(async () => {
      time.advance(actualCore.PRE_RESPONSE_DEADLINE_MS / 2)
      return new Response('unauthorized', { status: 401 })
    })
    const root = await realpath(
      await mkdtemp(join(tmpdir(), 'pi-deadline-vault-')),
    )
    const tokenPath = join(root, 'enrollment-token.json')
    await writeFile(
      tokenPath,
      JSON.stringify({ token: 'ab'.repeat(32), token_generation: 1 }),
      { mode: 0o600 },
    )
    let admissions = 0
    const vault = actualCore.createAntigravityVaultAccountSource({
      claustrum: await actualCore.loadCommonAuthClaustrum(),
      host: 'pi',
      rosterPath: join(root, 'roster.json'),
      tokenPath,
      isCustodyActive: () => true,
      reporterSource: 'direct',
      logger: { warn() {}, debug() {} },
      connect: async () => ({
        listScoped: async () => ({
          view: 'synthetic-vault-view',
          rows: [
            {
              id: 'cred-deadline',
              categories: ['antigravity-native'],
              credentialType: 'oauth' as const,
              serves: [],
              providerIds: [],
              refreshAdapter: 'antigravity',
              state: 'active' as const,
              recordVersion: 1,
              operations: ['read'],
              createdAtMs: null,
              accountId: 'same-account',
            },
          ],
          grants: undefined,
          grantTuples: undefined,
        }),
        getScoped: async () => ({
          material: `version-${++admissions}`,
          recordVersion: admissions,
          expiresAtMs: Date.now() + 3_600_000,
          credentialId: 'cred-deadline',
          projectId: 'same-project',
          accountId: 'same-account',
        }),
        reportAuthFailureScoped: async () => {},
        close() {},
      }),
    })
    try {
      const { createPiVaultRequest } = await import('./vault-source.ts')
      const send = createPiVaultRequest({
        readMode: () => ({ ok: true, record: { version: 1, mode: 'custody' } }),
        source: async () => vault,
      })
      const { events, result } = await collectStream(
        createCortexKitAntigravityVaultStream(send, 'marker', time)(
          fakeModel(),
          userContext(),
          { apiKey: 'marker' },
        ),
      )
      expect(fetchWithAgyCliTransportMock).toHaveBeenCalledTimes(2)
      expect(admissions).toBe(2)
      expect(result.errorMessage).toBe(actualCore.PRE_RESPONSE_TIMEOUT_MESSAGE)
      expect(events.filter((event) => event.type === 'error')).toHaveLength(1)
      expect(result.content).toEqual([])
      expect(time.pending()).toBe(0)
    } finally {
      vault.close()
      await rm(root, { recursive: true, force: true })
    }
  })
})

afterEach(() => {
  bypassHarnessRewrite = false
  fetchWithAgyCliTransportMock.mockReset()
  ensureProjectContextMock.mockClear()
})

describe('resolvePiAntigravityModel', () => {
  it('sends Hydrogen with high default, captured Low/numeric XHigh and Carbon-style Medium/High', async () => {
    for (const [effort, tier, thinkingLevel, modelEnum] of [
      [undefined, 'high', 'HIGH', 'MODEL_PLACEHOLDER_M525'],
      ['low', 'low', 'LOW', 'MODEL_PLACEHOLDER_M527'],
      ['medium', 'medium', 'MEDIUM', 'MODEL_PLACEHOLDER_M526'],
      ['high', 'high', 'HIGH', 'MODEL_PLACEHOLDER_M525'],
      ['xhigh', 'xhigh', 100, 'MODEL_PLACEHOLDER_M528'],
    ] as const) {
      for (const cap of [undefined, 2048]) {
        fetchWithAgyCliTransportMock.mockImplementationOnce(async () =>
          sseResponse([
            'data: {"response":{"candidates":[{"content":{"parts":[{"text":"answer"}]},"finishReason":"STOP"}]}}\n\n',
          ]),
        )
        const model = {
          ...fakeModel('antigravity-gemini-4-hydrogen'),
          reasoning: true,
        }
        const result = await collectStream(
          streamCortexKitAntigravity(model, userContext(), {
            apiKey: 'test-token',
            reasoning: effort,
            maxTokens: cap,
            sessionId: `hydrogen-${effort}-${cap}`,
          }),
        )
        expect(result.result.stopReason).toBe('stop')
        const call = fetchWithAgyCliTransportMock.mock.calls.at(-1)
        const body = JSON.parse(String(call?.[1]?.body))
        expect(body.model).toBe(`gemini-4-hydrogen-${tier}`)
        expect(body.request.generationConfig).toEqual({
          maxOutputTokens: cap ?? 262144,
          thinkingConfig: { includeThoughts: true, thinkingLevel },
        })
        expect(body.request.labels.model_enum).toBe(modelEnum)
        expect(body.request).not.toHaveProperty('toolConfig')
        expect(Object.keys(body)).toEqual(carbonLow.envelope_keys)
      }
    }
  })

  it('sends Neon with high default and all four captured generation configs', async () => {
    for (const effort of [
      undefined,
      'low',
      'medium',
      'high',
      'xhigh',
    ] as const) {
      const tier = effort ?? 'high'
      const wire = `gemini-4-neon-${tier}` as const
      for (const cap of [undefined, 2048]) {
        fetchWithAgyCliTransportMock.mockImplementationOnce(async () =>
          sseResponse([
            'data: {"response":{"candidates":[{"content":{"parts":[{"text":"answer"}]},"finishReason":"STOP"}]}}\n\n',
          ]),
        )
        const model = {
          ...fakeModel('antigravity-gemini-4-neon'),
          reasoning: true,
        }
        const result = await collectStream(
          streamCortexKitAntigravity(model, userContext(), {
            apiKey: 'test-token',
            reasoning: effort,
            maxTokens: cap,
            sessionId: `neon-${effort}-${cap}`,
          }),
        )
        expect(result.result.stopReason).toBe('stop')
        const call = fetchWithAgyCliTransportMock.mock.calls.at(-1)
        const body = JSON.parse(String(call?.[1]?.body))
        const captured = neon[`native_generation_config_${tier}`]
        expect(body.model).toBe(wire)
        expect(body.request.labels.model_enum).toBe(neon.routes[wire].model)
        expect(body.request.generationConfig).toEqual({
          ...captured,
          maxOutputTokens: cap ?? captured.maxOutputTokens,
        })
        expect(body.request).not.toHaveProperty('toolConfig')
      }
    }
  })

  it('sends Carbon with medium default, native Low shaping and inferred Medium/High', async () => {
    for (const effort of [undefined, 'low', 'medium', 'high'] as const) {
      for (const cap of [undefined, 2048]) {
        fetchWithAgyCliTransportMock.mockImplementationOnce(async () =>
          sseResponse([
            'data: {"response":{"candidates":[{"content":{"parts":[{"text":"answer"}]},"finishReason":"STOP"}]}}\n\n',
          ]),
        )
        const model = {
          ...fakeModel('antigravity-gemini-4-carbon'),
          reasoning: true,
        }
        const result = await collectStream(
          streamCortexKitAntigravity(model, userContext(), {
            apiKey: 'test-token',
            reasoning: effort,
            maxTokens: cap,
            sessionId: `carbon-${effort}-${cap}`,
          }),
        )
        expect(result.result.stopReason).toBe('stop')
        const call = fetchWithAgyCliTransportMock.mock.calls.at(-1)
        const body = JSON.parse(String(call?.[1]?.body))
        const tier = effort ?? 'medium'
        expect(body.model).toBe(`gemini-4-carbon-${tier}`)
        expect(body.request.generationConfig).toEqual({
          maxOutputTokens: cap ?? 262144,
          thinkingConfig: {
            includeThoughts: true,
            thinkingLevel: tier.toUpperCase(),
          },
        })
        expect(body.request.labels.model_enum).toBe(
          {
            low: 'MODEL_PLACEHOLDER_M438',
            medium: 'MODEL_PLACEHOLDER_M437',
            high: 'MODEL_PLACEHOLDER_M427',
          }[tier],
        )
        expect(body.request).not.toHaveProperty('toolConfig')
        expect(Object.keys(body)).toEqual(carbonLow.envelope_keys)
        if (tier === 'low' && cap === undefined)
          expect(body.request.generationConfig).toEqual(
            carbonLow.requests[0]!.native_generation_config,
          )
      }
    }
  })

  it('prepares all captured agy 1.5.8 Claude efforts using genuine Pi registration models', async () => {
    // Every effort is now captured and omits the older zero thinking budget.
    const root = await mkdtemp(join(tmpdir(), 'agy-133-pi-catalog-'))
    try {
      const runtime = await ModelRuntime.create({
        authPath: join(root, 'auth.json'),
        modelsPath: null,
        allowModelNetwork: false,
        refreshOnCreate: false,
      })
      const registry = new ModelRegistry(runtime)
      const { registerCortexKitPiAntigravity } = await import('./index.ts')
      await registerCortexKitPiAntigravity(
        {
          registerProvider: registry.registerProvider.bind(registry),
          registerCommand: mock(),
        },
        {
          vaultDir: join(root, 'vault'),
          modeFile: join(root, 'mode.json'),
          readHostSlot: () => undefined,
        },
      )
      for (const fixture of [opusLow, sonnetLow]) {
        const id = `antigravity-${fixture.model.replace(/-low$/, '')}`
        const model = registry.find('google', id)
        if (!model) throw new Error(`Missing registered model: ${id}`)
        expect(model).toMatchObject({
          reasoning: true,
          contextWindow: 1000000,
          maxTokens: 128000,
        })
        for (const effort of [undefined, 'low', 'medium', 'high'] as const) {
          fetchWithAgyCliTransportMock.mockImplementationOnce(async () =>
            sseResponse([
              'data: {"response":{"candidates":[{"content":{"parts":[{"text":"answer"}]},"finishReason":"STOP"}]}}\n\n',
            ]),
          )
          const result = await collectStream(
            streamCortexKitAntigravity(model, userContext(), {
              apiKey: 'test-token',
              reasoning: effort,
              sessionId: `registered-${id}-${effort}`,
            }),
          )
          expect(result.result.stopReason).toBe('stop')
          const call = fetchWithAgyCliTransportMock.mock.calls.at(-1)
          const body = JSON.parse(String(call?.[1]?.body))
          const level = effort ?? 'low'
          expect(body.model).toBe(fixture.model.replace(/-low$/, `-${level}`))
          expect(body.request.generationConfig).toEqual(
            level === 'low'
              ? captures['087'].generation_config
              : {
                  maxOutputTokens: 128000,
                  thinkingConfig: {
                    includeThoughts: true,
                    thinkingLevel: level.toUpperCase(),
                  },
                },
          )
          expect(body.request.labels.model_enum).toBe(
            actualCore.getAgyModelEnum(body.model),
          )
          expect(Object.keys(body)).toEqual(fixture.envelope_keys)
          expect(new Headers(call?.[1]?.headers).get('User-Agent')).toMatch(
            /^antigravity\/cli\/1\.5\.23 .*cl=1035033525;/,
          )
        }
        fetchWithAgyCliTransportMock.mockImplementationOnce(async () =>
          sseResponse([
            'data: {"response":{"candidates":[{"content":{"parts":[{"text":"capped"}]},"finishReason":"STOP"}]}}\n\n',
          ]),
        )
        const beforeCap = fetchWithAgyCliTransportMock.mock.calls.length
        const capped = await collectStream(
          streamCortexKitAntigravity(model, userContext(), {
            apiKey: 'test-token',
            reasoning: 'low',
            maxTokens: 2048,
          }),
        )
        expect(capped.result.stopReason).toBe('stop')
        expect(fetchWithAgyCliTransportMock.mock.calls.length).toBe(
          beforeCap + 1,
        )
        const body = JSON.parse(
          String(fetchWithAgyCliTransportMock.mock.calls.at(-1)?.[1]?.body),
        )
        expect(body.request.generationConfig).toEqual({
          ...captures['087'].generation_config,
          maxOutputTokens: 2048,
        })
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 15000)
  const gemini36 = {
    ...fakeModel(),
    id: 'antigravity-gemini-3.6-flash',
    reasoning: true,
  }

  it.each([
    ['low', 'gemini-3.6-flash-low', 1000],
    ['medium', 'gemini-3.6-flash-medium', 4000],
    ['high', 'gemini-3.6-flash-high', -1],
  ] as const)('maps Pi %s thinking to the captured AGY route', (reasoning, actualModel, thinkingBudget) => {
    expect(resolvePiAntigravityModel(gemini36, reasoning)).toMatchObject({
      actualModel,
      thinkingBudget,
    })
  })

  const gemini37 = {
    ...fakeModel(),
    id: 'antigravity-gemini-3.7-flash',
    reasoning: true,
  }

  it.each([
    ['low', 'gemini-3.7-flash-low', 1000],
    ['medium', 'gemini-3.7-flash-medium', 4000],
    ['high', 'gemini-3.7-flash-high', -1],
  ] as const)('maps Pi 3.7 %s thinking to the captured AGY route', (reasoning, actualModel, thinkingBudget) => {
    expect(resolvePiAntigravityModel(gemini37, reasoning)).toMatchObject({
      actualModel,
      thinkingBudget,
    })
  })

  const gemini38 = {
    ...fakeModel(),
    id: 'antigravity-gemini-3.8-flash',
    reasoning: true,
  }

  it.each([
    ['low', 'gemini-3.8-flash-low', 1000],
    ['medium', 'gemini-3.8-flash-medium', 4000],
    ['high', 'gemini-3.8-flash-high', -1],
  ] as const)('maps Pi 3.8 %s thinking to the captured AGY route', (reasoning, actualModel, thinkingBudget) => {
    expect(resolvePiAntigravityModel(gemini38, reasoning)).toMatchObject({
      actualModel,
      thinkingBudget,
    })
  })

  it('clamps unsupported edge levels to live AGY tiers', () => {
    expect(resolvePiAntigravityModel(gemini36, 'minimal').actualModel).toBe(
      'gemini-3.6-flash-low',
    )
    expect(resolvePiAntigravityModel(gemini36, 'xhigh').actualModel).toBe(
      'gemini-3.6-flash-high',
    )
  })
})

describe('finalizePiAntigravityRequest', () => {
  it('appends a user continuation before counting a model-ending history, except Gemini tool responses', () => {
    const session = {
      conversationId: 'conversation',
      trajectoryId: 'trajectory',
      numericSessionId: '1',
    }
    const prompt = { role: 'user', parts: [{ text: 'prompt' }] }
    const answer = { role: 'model', parts: [{ text: 'partial answer' }] }
    const continuation = { role: 'user', parts: [{ text: '[Continue]' }] }
    const toolResponse = {
      role: 'model',
      parts: [
        { functionResponse: { name: 'read', response: { output: 'fixture' } } },
      ],
    }
    for (const [model, last, expected] of [
      ['gemini-3.8-flash', answer, [prompt, answer, continuation]],
      ['gemini-3.8-flash', toolResponse, [prompt, toolResponse]],
      // Claude drops an orphan result instead of appending another user turn.
      ['claude-opus-5-5', toolResponse, [prompt]],
    ] as const) {
      const request = { contents: [prompt, last] }
      const id = finalizePiAntigravityRequest(request, model, {
        session,
        timestamp: 1,
      })
      expect(request.contents).toEqual([...expected])
      expect(id).toBe(`agent/conversation/1/trajectory/${expected.length}`)
    }
  })

  it('omits toolConfig for every Carbon tier and grouped selector even with tools', () => {
    for (const model of [
      'gemini-4-carbon-low',
      'gemini-4-carbon-medium',
      'gemini-4-carbon-high',
      'antigravity-gemini-4-carbon',
    ]) {
      const request: Record<string, unknown> = {
        contents: [{ role: 'user', parts: [{ text: 'Use read' }] }],
        tools: [
          {
            functionDeclarations: [
              { name: 'read', parameters: { type: 'OBJECT' } },
            ],
          },
        ],
        toolConfig: { functionCallingConfig: { mode: 'AUTO' } },
      }
      finalizePiAntigravityRequest(request, model, {
        session: {
          conversationId: 'synthetic-conversation',
          trajectoryId: 'synthetic-trajectory',
          numericSessionId: '1',
        },
        timestamp: 1,
      })
      expect(request).not.toHaveProperty('toolConfig')
    }
  })

  it('omits toolConfig for every Argon route, grouped selector and other Gemini', () => {
    // The agy 1.5.8 omission applies to Flash too, not just Argon.
    for (const model of [
      'gemini-4-argon-low',
      'gemini-4-argon-medium',
      'gemini-4-argon-high',
      'antigravity-gemini-4-argon',
      'gemini-3.8-flash-low',
    ]) {
      const request: Record<string, unknown> = {
        contents: [{ role: 'user', parts: [{ text: 'Use read' }] }],
        tools: [
          {
            functionDeclarations: [
              { name: 'read', parameters: { type: 'OBJECT' } },
            ],
          },
        ],
        toolConfig: { functionCallingConfig: { mode: 'AUTO' } },
      }
      finalizePiAntigravityRequest(request, model, {
        session: {
          conversationId: 'synthetic-conversation',
          trajectoryId: 'synthetic-trajectory',
          numericSessionId: '1',
        },
        timestamp: 1,
      })
      expect(request).not.toHaveProperty('toolConfig')
    }
  })
  it('adds AGY session metadata without tool configuration', () => {
    // agy 1.5.8 labels start at request 0 and content index 0, without toolConfig.
    const request: Record<string, unknown> = {
      generationConfig: { thinkingConfig: { thinkingBudget: 10_000 } },
      tools: [
        {
          functionDeclarations: [
            { name: 'read', parameters: { type: 'OBJECT' } },
          ],
        },
      ],
      systemInstruction: { parts: [{ text: 'system' }] },
      contents: [{ role: 'user', parts: [{ text: 'prompt' }] }],
    }

    const requestId = finalizePiAntigravityRequest(
      request,
      'gemini-3.8-flash-high',
      {
        session: {
          conversationId: 'conversation-id',
          trajectoryId: 'trajectory-id',
          numericSessionId: '-407232759133396124',
        },
        timestamp: 1_784_285_195_116,
      },
    )

    expect(requestId).toBe(
      'agent/conversation-id/1784285195116/trajectory-id/1',
    )
    expect(request).not.toHaveProperty('toolConfig')
    expect(request.labels).toEqual({
      cascade_id: 'conversation-id',
      last_step_index: '0',
      model_enum: 'MODEL_PLACEHOLDER_M318',
      request_id: 'trajectory-id-0',
      root_cascade_id: 'conversation-id',
      trajectory_id: 'trajectory-id',
      trajectory_source: 'CORTEX_TRAJECTORY_SOURCE_CLI',
      used_claude: 'false',
      used_claude_conservative: 'false',
      used_non_gemini_model: 'false',
    })
    expect(request.sessionId).toBe('-407232759133396124')
    expect(Object.keys(request)).toEqual([
      'contents',
      'systemInstruction',
      'tools',
      'labels',
      'generationConfig',
      'sessionId',
    ])
  })

  it('matches native first-execution tool continuation step metadata', () => {
    // agy 1.5.8 counts the three contents, not an extra execution step.
    const request: Record<string, unknown> = {
      contents: [
        { role: 'user', parts: [{ text: 'prompt' }] },
        {
          role: 'model',
          parts: [
            {
              functionCall: { name: 'read', args: {}, id: 'call-1' },
              thoughtSignature: 'sig',
            },
          ],
        },
        {
          role: 'model',
          parts: [
            {
              functionResponse: {
                name: 'read',
                response: { output: 'result' },
                id: 'call-1',
              },
            },
          ],
        },
      ],
    }

    const requestId = finalizePiAntigravityRequest(
      request,
      'gemini-3.6-flash-high',
      {
        session: {
          conversationId: 'conversation-id',
          trajectoryId: 'trajectory-id',
          numericSessionId: '-407232759133396124',
        },
        timestamp: 1_784_285_195_116,
      },
    )

    expect(requestId).toBe(
      'agent/conversation-id/1784285195116/trajectory-id/3',
    )
    expect(request.labels).toMatchObject({
      last_step_index: '2',
      model_enum: 'MODEL_PLACEHOLDER_M71',
    })
  })
})

describe('convertGeminiToolCallPart', () => {
  it('preserves the backend function-call ID', () => {
    const state = {}
    const toolCall = convertGeminiToolCallPart(
      {
        functionCall: {
          name: 'read',
          args: { path: 'a.ts' },
          id: 'toolu_vrtx_123',
        },
      },
      state,
    )

    expect(toolCall).toEqual({
      type: 'toolCall',
      id: 'toolu_vrtx_123',
      name: 'read',
      arguments: { path: 'a.ts' },
    })
  })

  it('generates an ID when the backend omits one', () => {
    const toolCall = convertGeminiToolCallPart(
      { functionCall: { name: 'read', args: {} } },
      {},
    )

    expect(toolCall?.id).toMatch(/^call_[0-9a-f-]{36}$/)
  })

  it.each([
    { text: '', thought: true, thoughtSignature: 'SIG123' },
    { thought: true, thoughtSignature: 'SIG123' },
  ])('carries a preceding thought signature onto only the next function call (%j)', (part) => {
    const state = {}

    expect(convertGeminiToolCallPart(part, state)).toBeUndefined()

    expect(
      convertGeminiToolCallPart(
        { functionCall: { name: 'read', args: {}, id: 'c1' } },
        state,
      ),
    ).toEqual({
      type: 'toolCall',
      id: 'c1',
      name: 'read',
      arguments: {},
      thoughtSignature: 'SIG123',
    })
    expect(
      convertGeminiToolCallPart(
        { functionCall: { name: 'grep', args: {}, id: 'c2' } },
        state,
      ),
    ).not.toHaveProperty('thoughtSignature')
  })
})

describe('streamCortexKitAntigravity', () => {
  describe('routing output cap', () => {
    const nativeMax = 262_144
    const routingKey = Symbol.for('cortexkit.routing')
    const handle = (cap: unknown) => () => ({ max_output_tokens: () => cap })
    const throws = (): never => {
      throw new Error('routing unavailable')
    }

    const cases: [
      description: string,
      resolveHandle: (() => unknown) | undefined,
      maxTokens: number | undefined,
      expected: number,
    ][] = [
      ['the routing cap is lower', handle(256), 512, 256],
      ['Pi maxTokens is lower', handle(512), 256, 256],
      ['only the routing cap is set', handle(256), undefined, 256],
      [
        'the cap exceeds the native maximum',
        handle(400_000),
        undefined,
        nativeMax,
      ],
      ['there is no accessor', undefined, undefined, nativeMax],
      ['the accessor throws', throws, 512, 512],
      ['there is no handle for the session', () => undefined, 512, 512],
      ['the handle lacks a cap method', () => ({}), 512, 512],
      [
        'the cap method throws',
        () => ({ max_output_tokens: throws }),
        512,
        512,
      ],
      ['the cap is null', handle(null), 512, 512],
      ['the cap is non-numeric', handle('256'), 512, 512],
      ['the cap is non-finite', handle(Infinity), 512, 512],
      ['the cap is non-positive', handle(0), 512, 512],
      [
        'the cap method returns a rejected promise',
        () => ({ max_output_tokens: async () => throws() }),
        512,
        512,
      ],
    ]

    it.each(
      cases,
    )('sets the wire output limit when %s', async (_case, resolveHandle, maxTokens, expected) => {
      const sessionId = 'output-limit-session'
      const previous = Object.getOwnPropertyDescriptor(globalThis, routingKey)
      try {
        if (resolveHandle) {
          Object.defineProperty(globalThis, routingKey, {
            configurable: true,
            value: (id: string) =>
              id === sessionId ? resolveHandle() : undefined,
          })
        } else {
          Reflect.deleteProperty(globalThis, routingKey)
        }

        fetchWithAgyCliTransportMock.mockImplementationOnce(async () =>
          terminalTextResponse(),
        )
        const result = await streamCortexKitAntigravity(
          fakeModel(),
          userContext(),
          {
            apiKey: 'test-token',
            sessionId,
            maxTokens,
          },
        ).result()
        expect(result.stopReason).toBe('stop')
        expect(fetchWithAgyCliTransportMock).toHaveBeenCalledTimes(1)
        const call = fetchWithAgyCliTransportMock.mock.calls[0]
        const body = JSON.parse(String(call?.[1]?.body))
        expect(body.request.generationConfig.maxOutputTokens).toBe(expected)
      } finally {
        if (previous) Object.defineProperty(globalThis, routingKey, previous)
        else Reflect.deleteProperty(globalThis, routingKey)
      }
    })
  })

  it('works without AbortSignal.any with a caller signal', async () => {
    const descriptor = Object.getOwnPropertyDescriptor(AbortSignal, 'any')!
    Object.defineProperty(AbortSignal, 'any', {
      ...descriptor,
      value: undefined,
    })
    try {
      expect(AbortSignal.any).toBeUndefined()
      const caller = new AbortController()
      fetchWithAgyCliTransportMock.mockImplementationOnce(async () =>
        terminalTextResponse(),
      )
      const { result } = await collectStream(
        streamCortexKitAntigravity(fakeModel(), userContext(), {
          apiKey: 'test-token',
          sessionId: 'no-any',
          signal: caller.signal,
        }),
      )
      expect(fetchWithAgyCliTransportMock).toHaveBeenCalledTimes(1)
      expect(result.stopReason).toBe('stop')
    } finally {
      Object.defineProperty(AbortSignal, 'any', descriptor)
    }
  })

  it('surfaces an embedded SSE error instead of returning an empty success', async () => {
    const { events, result } = await runStream(
      fakeModel(),
      sseResponse([
        'data: {"error":{"code":429,"message":"Gemini quota exhausted","status":"RESOURCE_EXHAUSTED"}}\n\n',
      ]),
      'embedded-error',
    )

    expect(events.map((event) => event.type)).toEqual(['start', 'error'])
    expect(result.stopReason).toBe('error')
    expect(result.errorMessage).toBe('Antigravity returned an embedded error.')
  })

  it('surfaces prompt feedback instead of returning an empty success', async () => {
    const { events, result } = await runStream(
      fakeModel(),
      sseResponse([
        'data: {"response":{"promptFeedback":{"blockReason":"SAFETY","blockReasonMessage":"Blocked prompt"}}}\n\n',
      ]),
      'prompt-feedback',
    )

    expect(events.map((event) => event.type)).toEqual(['start', 'error'])
    expect(result.stopReason).toBe('error')
    expect(result.errorMessage).toBe('Response stopped by Google: SAFETY.')
  })

  it('rejects clean EOF without a terminal candidate', async () => {
    const { events, result } = await runStream(
      fakeModel(),
      new Response(null, { status: 200 }),
      'empty-eof',
    )

    expect(events.map((event) => event.type)).toEqual(['start', 'error'])
    expect(result.stopReason).toBe('error')
    expect(result.errorMessage).toBe(
      'Antigravity finished without any reply text.',
    )
  })

  it('rejects Gemini candidate finish failures even after text or a tool call', async () => {
    const partCases = [
      { text: 'partial answer' },
      { functionCall: { name: 'read', id: 'call_1' } },
    ]
    for (const [finishReason, label] of [
      ['SAFETY', 'SAFETY'],
      ['MALFORMED_FUNCTION_CALL', 'MALFORMED_FUNCTION_CALL'],
      ['unexpected upstream detail 429', 'unknown'],
    ]) {
      for (const part of partCases) {
        const { events, result } = await runStream(
          fakeModel(),
          sseResponse([
            `data: ${JSON.stringify({ candidates: [{ content: { parts: [part] } }] })}\n\n`,
            `data: ${JSON.stringify({ candidates: [{ finishReason }] })}\n\n`,
          ]),
          'candidate-failure',
        )
        expect(events.at(-1)?.type).toBe('error')
        expect(result.stopReason).toBe('error')
        expect(result.errorMessage).toBe(
          `Response stopped by Google: ${label}.`,
        )
      }
    }
  })

  it('ends a CONTINUATION finish like the output limit and keeps partial text', async () => {
    for (const finishReason of ['MAX_TOKENS', 'CONTINUATION']) {
      const { events, result } = await runStream(
        fakeModel(),
        sseResponse([
          'data: {"candidates":[{"content":{"parts":[{"text":"partial answer"}]}}]}\n\n',
          `data: {"candidates":[{"finishReason":"${finishReason}"}]}\n\n`,
        ]),
        'candidate-continuation',
      )
      expect(events.at(-1)?.type).toBe('done')
      expect(result.stopReason).toBe('length')
      expect(result.errorMessage).toBeUndefined()
      expect(result.content).toEqual([{ type: 'text', text: 'partial answer' }])
    }
  })

  it('does not use a tool call to override the Gemini token limit', async () => {
    const { events, result } = await runStream(
      fakeModel(),
      sseResponse([
        'data: {"candidates":[{"content":{"parts":[{"functionCall":{"name":"read","id":"call_1"}}]},"finishReason":"MAX_TOKENS"}]}\n\n',
      ]),
      'candidate-length',
    )
    expect(events.at(-1)?.type).toBe('done')
    expect(result.stopReason).toBe('length')
  })

  it('rejects a candidate-less terminal response instead of returning an empty success', async () => {
    const { events, result } = await runStream(
      fakeModel(),
      sseResponse([
        'data: {"response":{"candidates":[{"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":0}}}\n\n',
      ]),
      'empty-terminal',
    )

    expect(events.map((event) => event.type)).toEqual(['start', 'error'])
    expect(result.stopReason).toBe('error')
    expect(result.errorMessage).toBe(
      'Antigravity finished without any reply text.',
    )
  })

  it('streams thinking and transfers a pending signature to visible text', async () => {
    const { events, result } = await runStream(
      fakeModel('antigravity-claude-opus-5-5'),
      sseResponse([
        'data: {"response":{"candidates":[{"content":{"parts":[{"text":"reasoning","thought":true}]}}]}}\n\n',
        'data: {"response":{"candidates":[{"content":{"parts":[{"text":"","thought":true,"thoughtSignature":"SIG123"}]}}]}}\n\n',
        'data: {"response":{"candidates":[{"content":{"parts":[{"text":"answer"}]}}]}}\n\n',
        'data: {"response":{"candidates":[{"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":2,"thoughtsTokenCount":3}}}\n\n',
      ]),
      'thinking-text-signature',
    )

    expect(events.map((event) => event.type)).toEqual([
      'start',
      'thinking_start',
      'thinking_delta',
      'thinking_end',
      'text_start',
      'text_delta',
      'text_end',
      'done',
    ])
    expect(result.content).toEqual([
      { type: 'thinking', thinking: 'reasoning' },
      { type: 'text', text: 'answer', textSignature: 'SIG123' },
    ])
  })

  it('refuses the withdrawn Gemini 3.7 high selection instead of sending its historical budget', async () => {
    const observed = await collectStream(
      streamCortexKitAntigravity(
        { ...fakeModel('antigravity-gemini-3.7-flash'), reasoning: true },
        userContext(),
        { apiKey: 'test-token', reasoning: 'high' },
      ),
    )
    expect(observed.result.stopReason).toBe('error')
    expect(observed.result.errorMessage).toBe(
      'This Antigravity model is no longer offered. Use Gemini 4 Neon (antigravity-gemini-4-neon), or Claude Sonnet 5.5 or Opus 5.5.',
    )
    expect(fetchWithAgyCliTransportMock).not.toHaveBeenCalled()
  })

  it('sends the captured Neon High generation config and model enum on the wire', async () => {
    await runStream(
      {
        ...fakeModel('antigravity-gemini-4-neon'),
        reasoning: true,
      },
      sseResponse([
        'data: {"response":{"candidates":[{"content":{"parts":[{"text":"answer"}]}},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":2}}}\n\n',
      ]),
      'neon-high-wire',
      undefined,
      'high',
    )

    const call = fetchWithAgyCliTransportMock.mock.calls.at(-1)
    const body = JSON.parse(String(call?.[1]?.body))
    expect(body.model).toBe('gemini-4-neon-high')
    expect(body.request.generationConfig).toEqual(
      neon.native_generation_config_high,
    )
    expect(body.request.labels.model_enum).toBe(
      neon.routes['gemini-4-neon-high'].model,
    )
    expect(new Headers(call?.[1]?.headers).get('User-Agent')).toContain(
      'antigravity/cli/1.5.23',
    )
  })

  it('sends the transcript system prompt and sanitized tools on the wire', async () => {
    const context = normalizeContext({
      systemPrompt: 'be terse',
      tools: [
        {
          name: 'read',
          description: 'Read a file',
          parameters: Type.Object({
            path: Type.String({ minLength: 1 }),
            mode: Type.Optional(
              Type.Union([Type.Literal('a'), Type.Literal('b')]),
            ),
          }),
        },
      ],
      messages: [
        { role: 'user', content: 'hi', timestamp: 11 },
        {
          role: 'system',
          content: 'answer in English',
          toolsAdded: [
            {
              name: 'grep',
              description: 'Search files',
              parameters: Type.Object({ pattern: Type.String() }),
            },
          ],
          timestamp: 12,
        },
      ],
    })

    const body = await runContextStream(context, 'transcript-wire')

    expect(Object.keys(body)).toEqual([
      'project',
      'requestId',
      'request',
      'model',
      'userAgent',
      'requestType',
    ])
    expect(body.request.systemInstruction).toEqual({
      role: 'user',
      parts: [{ text: 'be terse\n\nanswer in English' }],
    })
    expect(body.request.contents).toEqual([
      { role: 'user', parts: [{ text: 'hi' }] },
    ])
    expect(body.request).not.toHaveProperty('toolConfig')
    expect(body.request.tools).toHaveLength(1)
    const declarations = body.request.tools[0].functionDeclarations
    expect(declarations.map((decl: { name: string }) => decl.name)).toEqual([
      'read',
      'grep',
    ])
    expect(declarations[0]).not.toHaveProperty('parametersJsonSchema')
    expect(declarations[0].parameters.type).toBe('OBJECT')
    expect(declarations[0].parameters.properties.path.type).toBe('STRING')
    expect(declarations[1].parameters).toEqual({
      type: 'OBJECT',
      properties: { pattern: { type: 'STRING' } },
      required: ['pattern'],
    })
    expect(body.request.labels.last_step_index).toBe('0')
  })

  it('allocates a fresh session even when source messages share timestamps', async () => {
    const conversation = (timestamp: number) =>
      normalizeContext({
        systemPrompt: 'be terse',
        messages: [{ role: 'user', content: 'hi', timestamp }],
      })

    const first = await runContextStream(conversation(101))
    const second = await runContextStream(conversation(202))
    const firstAgain = await runContextStream(conversation(101))

    expect(second.request.labels.trajectory_id).not.toBe(
      first.request.labels.trajectory_id,
    )
    // Without an explicit host session ID, even identical history gets a fresh scope.
    expect(firstAgain.request.labels.trajectory_id).not.toBe(
      first.request.labels.trajectory_id,
    )
  })

  it('adds execution metadata after a completed turn', async () => {
    // The captured agy CLI 1.5.8 starts execution labels on the second user turn, not merely
    // after consuming a response to a replay of the same prompt.
    const context = userContext()
    fetchWithAgyCliTransportMock.mockImplementationOnce(async () =>
      terminalTextResponse(),
    )
    const first = await collectStream(
      streamCortexKitAntigravity(fakeModel(), context, {
        apiKey: 'test-token',
        sessionId: 'execution-metadata',
      }),
    )
    context.messages.push(first.result, {
      role: 'user',
      content: 'next turn',
      timestamp: 2,
    })
    await runContextStream(context, 'execution-metadata')

    const calls = fetchWithAgyCliTransportMock.mock.calls
    const firstBody = JSON.parse(String(calls.at(-2)?.[1]?.body))
    const secondBody = JSON.parse(String(calls.at(-1)?.[1]?.body))
    expect(firstBody.request.labels).not.toHaveProperty('last_execution_id')
    expect(firstBody.request.labels.last_step_index).toBe('0')
    expect(secondBody.request.labels.last_execution_id).toMatch(
      /^[0-9a-f-]{36}$/,
    )
    expect(secondBody.request.labels.last_step_index).toBe('2')
  })

  it('does not rotate execution metadata on a tool-call turn', async () => {
    // A tool-call response does not complete the first user turn.
    await runStream(
      fakeModel('antigravity-claude-opus-5-5'),
      sseResponse([
        'data: {"response":{"candidates":[{"content":{"parts":[{"functionCall":{"name":"read","args":{},"id":"c1"}}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":2}}}\n\n',
      ]),
      'tool-execution-metadata',
    )
    await runStream(
      fakeModel('antigravity-claude-opus-5-5'),
      sseResponse([
        'data: {"response":{"candidates":[{"content":{"parts":[{"text":"answer"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":2}}}\n\n',
      ]),
      'tool-execution-metadata',
    )

    const secondBody = JSON.parse(
      String(fetchWithAgyCliTransportMock.mock.calls.at(-1)?.[1]?.body),
    )
    expect(secondBody.request.labels).not.toHaveProperty('last_execution_id')
    expect(secondBody.request.labels.last_step_index).toBe('0')
  })

  it('releases and cancels an open response body after STOP', async () => {
    const open = openSseResponse(
      'data: {"response":{"candidates":[{"content":{"parts":[{"text":"answer"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":2}}}\n\n',
    )
    const { result } = await runStream(
      fakeModel('antigravity-claude-opus-5-5'),
      open.response,
      'open-response-cleanup',
    )

    expect(result.stopReason).toBe('stop')
    expect(open.wasCancelled()).toBe(true)
  })

  it('closes an open body on a terminal error without aborting the transport signal', async () => {
    const open = openSseResponse(
      'data: {"error":{"message":"embedded failure"}}\n\n',
    )
    let aborted = false
    const { result } = await runStream(
      fakeModel(),
      open.response,
      'terminal-error-cleanup',
      () => {
        aborted = true
      },
    )
    expect(result.stopReason).toBe('error')
    expect(result.errorMessage).toBe('Antigravity returned an embedded error.')
    expect(open.wasCancelled()).toBe(true)
    expect(open.response.body!.locked).toBe(false)
    expect(aborted).toBe(false)
  })

  it('includes usage drained after the upstream STOP frame', async () => {
    const { result } = await runStream(
      fakeModel(),
      sseResponse([
        'data: {"response":{"candidates":[{"content":{"parts":[{"text":"answer"}]},"finishReason":"STOP"}]}}\n\n',
        'data: {"response":{"usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":3,"totalTokenCount":13}}}\n\n',
      ]),
      'trailing-usage',
    )
    expect(result.stopReason).toBe('stop')
    expect(result.content).toEqual([{ type: 'text', text: 'answer' }])
    expect(result.usage.input).toBe(10)
    expect(result.usage.output).toBe(3)
    expect(result.usage.totalTokens).toBe(13)
  })

  it('finishes a turn at STOP when trailing usage never arrives', async () => {
    const timer = spyOn(globalThis, 'setTimeout')
    const stalled = openSseResponse(
      'data: {"response":{"candidates":[{"content":{"parts":[{"text":"answer"}]},"finishReason":"STOP"}]}}\n\n',
    )
    let aborted = false
    const caller = new AbortController()
    const listeners = observeCallerListeners(caller.signal)
    try {
      const { result } = await runStream(
        fakeModel(),
        stalled.response,
        'missing-trailing-usage',
        () => {
          aborted = true
        },
        undefined,
        caller.signal,
      )
      expect(result.stopReason).toBe('stop')
      expect(result.content).toEqual([{ type: 'text', text: 'answer' }])
      // The engine cancels the stalled response while collecting usage; Pi needs no second wait.
      expect(stalled.wasCancelled()).toBe(true)
      expect(aborted).toBe(false)
      expect(listeners.size).toBe(0)
      expect(stalled.response.body!.locked).toBe(false)
      expect(timer.mock.calls.filter(([, delay]) => delay === 1000)).toEqual([])
    } finally {
      timer.mockRestore()
    }
  })
})

describe('Pi caller cancellation without AbortSignal.any', () => {
  let anyDescriptor: PropertyDescriptor
  beforeEach(() => {
    anyDescriptor = Object.getOwnPropertyDescriptor(AbortSignal, 'any')!
    Object.defineProperty(AbortSignal, 'any', {
      ...anyDescriptor,
      value: undefined,
    })
    expect(AbortSignal.any).toBeUndefined()
  })
  afterEach(() => Object.defineProperty(AbortSignal, 'any', anyDescriptor))

  function startWithCaller(caller: AbortController) {
    return streamCortexKitAntigravity(fakeModel(), userContext(), {
      apiKey: 'test-token',
      sessionId: 'caller-cancellation',
      signal: caller.signal,
    })
  }

  it('refuses a pre-abort before opening without attaching a caller listener', async () => {
    const caller = new AbortController()
    const listeners = observeCallerListeners(caller.signal)
    const reason = new Error('pre-aborted Pi request')
    caller.abort(reason)
    const { result } = await collectStream(startWithCaller(caller))
    expect(fetchWithAgyCliTransportMock).not.toHaveBeenCalled()
    expect(result.stopReason).toBe('aborted')
    expect(result.errorMessage).toBe('Antigravity request cancelled.')
    expect(listeners.size).toBe(0)
  })

  it('forwards abort while opening and detaches after rejection', async () => {
    const caller = new AbortController()
    const listeners = observeCallerListeners(caller.signal)
    let opened!: () => void
    const opening = new Promise<void>((resolve) => {
      opened = resolve
    })
    let requestSignal!: AbortSignal
    fetchWithAgyCliTransportMock.mockImplementationOnce(
      async (_url, _init, options) => {
        requestSignal = options.signal
        return new Promise<Response>((_resolve, reject) => {
          requestSignal.addEventListener(
            'abort',
            () => reject(requestSignal.reason),
            { once: true },
          )
          opened()
        })
      },
    )
    const pending = collectStream(startWithCaller(caller))
    await opening
    expect(listeners.size).toBe(1)
    const reason = new Error('Pi opening canceled')
    caller.abort(reason)
    const { result } = await pending
    expect(requestSignal.reason).toMatchObject({
      id: 'cancelled',
      message: 'Antigravity request cancelled.',
    })
    expect(result.stopReason).toBe('aborted')
    expect(result.errorMessage).toBe('Antigravity request cancelled.')
    expect(listeners.size).toBe(0)
    expect(fetchWithAgyCliTransportMock).toHaveBeenCalledTimes(1)
  })

  it('forwards abort during chunk parsing and releases and detaches on cancel', async () => {
    const caller = new AbortController()
    const listeners = observeCallerListeners(caller.signal)
    let requestSignal!: AbortSignal
    let response!: Response
    fetchWithAgyCliTransportMock.mockImplementationOnce(
      async (_url, _init, options) => {
        requestSignal = options.signal
        response = new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  'data: {"response":{"candidates":[{"content":{"parts":[{"text":"partial"}]}}]}}\n\n',
                ),
              )
              requestSignal.addEventListener(
                'abort',
                () => controller.error(requestSignal.reason),
                { once: true },
              )
            },
          }),
        )
        return response
      },
    )
    const events = []
    const stream = startWithCaller(caller)
    const reason = new Error('Pi body canceled')
    for await (const event of stream) {
      events.push(event.type)
      if (event.type === 'text_delta') {
        expect(listeners.size).toBe(1)
        caller.abort(reason)
      }
    }
    const result = await stream.result()
    expect(events).toContain('text_delta')
    expect(events.at(-1)).toBe('error')
    expect(requestSignal.reason).toMatchObject({
      id: 'cancelled',
      message: 'Antigravity request cancelled.',
    })
    expect(result.stopReason).toBe('aborted')
    expect(result.errorMessage).toBe('Antigravity request cancelled.')
    expect(response.body!.locked).toBe(false)
    expect(listeners.size).toBe(0)
    expect(fetchWithAgyCliTransportMock).toHaveBeenCalledTimes(1)
  })

  it('retains forwarding through successful body cleanup and then detaches', async () => {
    const caller = new AbortController()
    const listeners = observeCallerListeners(caller.signal)
    let canceled!: () => void
    const cancelStarted = new Promise<void>((resolve) => {
      canceled = resolve
    })
    let finishCancel!: () => void
    const cancelFinished = new Promise<void>((resolve) => {
      finishCancel = resolve
    })
    let requestSignal!: AbortSignal
    const response = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(
              'data: {"response":{"candidates":[{"content":{"parts":[{"text":"answer"}]},"finishReason":"STOP"}]}}\n\n',
            ),
          )
        },
        async cancel() {
          canceled()
          await cancelFinished
        },
      }),
    )
    fetchWithAgyCliTransportMock.mockImplementationOnce(
      async (_url, _init, options) => {
        requestSignal = options.signal
        return response
      },
    )
    const pending = collectStream(startWithCaller(caller))
    try {
      await cancelStarted
      expect(listeners.size).toBe(1)
    } finally {
      finishCancel()
    }
    const { result } = await pending
    expect(result.stopReason).toBe('stop')
    expect(response.body!.locked).toBe(false)
    expect(listeners.size).toBe(0)
    caller.abort(new Error('after success'))
    expect(requestSignal.aborted).toBe(false)
  })

  it('detaches on opening, HTTP, embedded, and body-read errors', async () => {
    const readFailure = new Error('broken SSE body')
    for (const response of [
      undefined,
      new Response('unavailable', { status: 503 }),
      sseResponse(['data: {"error":{"message":"embedded failure"}}\n\n']),
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.error(readFailure)
          },
        }),
      ),
    ]) {
      const caller = new AbortController()
      const listeners = observeCallerListeners(caller.signal)
      fetchWithAgyCliTransportMock.mockImplementationOnce(async () => {
        expect(listeners.size).toBe(1)
        if (!response) throw new Error('opening failed')
        return response
      })
      const { result } = await collectStream(startWithCaller(caller))
      expect(result.stopReason).toBe('error')
      expect(listeners.size).toBe(0)
      if (response?.ok && response.body)
        expect(response.body.locked).toBe(false)
    }
  })

  it('preserves a fully consumed string-backed HTTP error despite its stock body lock', async () => {
    const caller = new AbortController()
    const listeners = observeCallerListeners(caller.signal)
    // Use a non-retryable status to isolate HTTP body cleanup from capacity retries.
    const response = new Response('upstream failure', { status: 418 })
    const consume = spyOn(response, 'text')
    fetchWithAgyCliTransportMock.mockImplementationOnce(async () => response)
    const { result } = await collectStream(startWithCaller(caller))
    expect(consume).toHaveBeenCalledTimes(1)
    expect(result.stopReason).toBe('error')
    expect(result.errorMessage).toBe(
      'Google refused the Antigravity request. Check the plugin log for details.',
    )
    expect(response.bodyUsed).toBe(true)
    expect(response.body!.locked).toBe(true)
    expect(listeners.size).toBe(0)
    consume.mockRestore()
  })

  it('consumes the HTTP error body and preserves its error without a live parser or caller listener', async () => {
    for (const failure of [undefined, new Error('HTTP body read failure')]) {
      const stock = httpErrorResponse(failure)
      const stockReader = spyOn(stock.response.body!, 'getReader')
      if (failure) await expect(stock.response.text()).rejects.toBe(failure)
      else expect(await stock.response.text()).toBe('upstream failure')
      const caller = new AbortController()
      const listeners = observeCallerListeners(caller.signal)
      const source = httpErrorResponse(failure)
      const parserReader = spyOn(source.response.body!, 'getReader')
      let requestSignal!: AbortSignal
      fetchWithAgyCliTransportMock.mockImplementationOnce(
        async (_url, _init, options) => {
          requestSignal = options.signal
          expect(listeners.size).toBe(1)
          return source.response
        },
      )
      const { events, result } = await collectStream(startWithCaller(caller))
      expect(events.map((event) => event.type)).toEqual(['start', 'error'])
      expect(result.stopReason).toBe('error')
      expect(result.errorMessage).toBe(
        failure
          ? 'Antigravity could not communicate with Google. Check the plugin log for details.'
          : 'Google refused the Antigravity request. Check the plugin log for details.',
      )
      expect(source.response.bodyUsed).toBe(true)
      expect(source.response.body!.locked).toBe(stock.response.body!.locked)
      expect(source.state()).toEqual({
        nextChunk: 2,
        pendingPulls: 0,
        terminal: failure ? 'error' : 'EOF',
      })
      // Error bodies must use only Response.text()'s readers, not an extra parseGeminiSse reader.
      expect(parserReader).toHaveBeenCalledTimes(stockReader.mock.calls.length)
      expect(listeners.size).toBe(0)
      expect(requestSignal.aborted).toBe(false)
      const firstReason = requestSignal.reason
      caller.abort(new Error('after HTTP failure'))
      expect(requestSignal.reason).toBe(firstReason)
      expect(listeners.size).toBe(0)
      parserReader.mockRestore()
      stockReader.mockRestore()
    }
  })

  it('forwards caller cancellation into the vault opening path and detaches', async () => {
    const caller = new AbortController()
    const listeners = observeCallerListeners(caller.signal)
    const reason = new Error('vault caller canceled')
    let forwarded!: AbortSignal
    const vaultStream = createCortexKitAntigravityVaultStream(
      async (signal) => {
        forwarded = signal
        expect(listeners.size).toBe(1)
        caller.abort(reason)
        throw forwarded.reason
      },
      'vault-marker',
    )
    const { result } = await collectStream(
      vaultStream(fakeModel(), userContext(), {
        apiKey: 'vault-marker',
        signal: caller.signal,
      }),
    )
    expect(forwarded.reason).toBe(reason)
    expect(result.stopReason).toBe('aborted')
    expect(listeners.size).toBe(0)
  })
})

describe('parseGeminiSse', () => {
  it('parses and unwraps the Antigravity response envelope into chunks', async () => {
    // Antigravity wraps each chunk under a `response` key (MITM-verified).
    const response = sseResponse([
      'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"hi"}]}}]}}\n\n',
      'data: {"response":{"candidates":[{"finishReason":"STOP"}],"usageMetadata":{"candidatesTokenCount":3}}}\n\n',
    ])

    const chunks = []
    for await (const chunk of parseGeminiSse(response)) {
      chunks.push(chunk)
    }

    expect(chunks).toHaveLength(2)
    expect(chunks[0]?.candidates?.[0]?.content?.parts?.[0]).toEqual({
      text: 'hi',
    })
    expect(chunks[1]?.candidates?.[0]?.finishReason).toBe('STOP')
    expect(chunks[1]?.usageMetadata?.candidatesTokenCount).toBe(3)
  })

  it('handles frames split across read boundaries', async () => {
    const response = sseResponse([
      'data: {"response":{"candidates":[{"content":{"rol',
      'e":"model","parts":[{"text":"split"}]}}]}}\n\n',
    ])

    const chunks = []
    for await (const chunk of parseGeminiSse(response)) {
      chunks.push(chunk)
    }

    expect(chunks).toHaveLength(1)
    expect(chunks[0]?.candidates?.[0]?.content?.parts?.[0]).toEqual({
      text: 'split',
    })
  })

  it('ignores [DONE] sentinels and malformed frames', async () => {
    const response = sseResponse([
      'data: [DONE]\n\n',
      'data: not-json\n\n',
      'data: {"response":{"candidates":[{"finishReason":"STOP"}]}}\n\n',
    ])

    const chunks = []
    for await (const chunk of parseGeminiSse(response)) {
      chunks.push(chunk)
    }

    expect(chunks).toHaveLength(1)
    expect(chunks[0]?.candidates?.[0]?.finishReason).toBe('STOP')
  })

  it('parses CRLF-separated frames (Antigravity wire format)', async () => {
    // Antigravity separates frames with \r\n\r\n, which contains no \n\n.
    const response = sseResponse([
      'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"crlf"}]}}]}}\r\n\r\n',
      'data: {"response":{"candidates":[{"finishReason":"STOP"}]}}\r\n\r\n',
    ])

    const chunks = []
    for await (const chunk of parseGeminiSse(response)) {
      chunks.push(chunk)
    }

    expect(chunks).toHaveLength(2)
    expect(chunks[0]?.candidates?.[0]?.content?.parts?.[0]).toEqual({
      text: 'crlf',
    })
    expect(chunks[1]?.candidates?.[0]?.finishReason).toBe('STOP')
  })

  it('parses an SSE event without reading past a split CRLF terminator', async () => {
    const encoder = new TextEncoder()
    const body = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          controller.enqueue(
            encoder.encode(
              'data: {"candidates":[{"finishReason":"STOP"}]}\r\n\r',
            ),
          )
          controller.enqueue(encoder.encode('\n'))
        },
        pull(controller) {
          controller.error(new Error('read past the complete SSE event'))
        },
      },
      { highWaterMark: 0 },
    )
    const iterator = parseGeminiSse(new Response(body))
    try {
      const first = await iterator.next()
      expect(first.done).toBe(false)
      expect(first.value?.candidates?.[0]?.finishReason).toBe('STOP')
    } finally {
      await iterator.return(undefined)
      await body.cancel().catch(() => {})
    }
  })

  it('flushes a trailing frame without a blank-line separator', async () => {
    const response = sseResponse([
      'data: {"response":{"candidates":[{"finishReason":"STOP","content":{"parts":[{"text":"tail"}]}}]}}',
    ])

    const chunks = []
    for await (const chunk of parseGeminiSse(response)) {
      chunks.push(chunk)
    }

    expect(chunks).toHaveLength(1)
    expect(chunks[0]?.candidates?.[0]?.content?.parts?.[0]).toEqual({
      text: 'tail',
    })
  })

  it('returns nothing for an empty body', async () => {
    const response = new Response(null, { status: 200 })
    const chunks = []
    for await (const chunk of parseGeminiSse(response)) {
      chunks.push(chunk)
    }
    expect(chunks).toHaveLength(0)
  })
})

describe('updateUsage', () => {
  it('counts thinking tokens as output and splits cached prompt tokens', () => {
    // Captured total = prompt + candidates + thoughts.
    const usage = mapRequestUsage({
      promptTokenCount: 11597,
      candidatesTokenCount: 16,
      thoughtsTokenCount: 50,
      cachedContentTokenCount: 4000,
      totalTokenCount: 11663,
    })
    expect(usage.input).toBe(11597 - 4000)
    expect(usage.cacheRead).toBe(4000)
    expect(usage.output).toBe(16 + 50)
    expect(usage.totalTokens).toBe(7597 + 66 + 4000)
  })

  it('treats promptTokenCount as the full prompt when no cache is reported', () => {
    const usage = mapRequestUsage({
      promptTokenCount: 100,
      candidatesTokenCount: 10,
    })
    expect(usage.input).toBe(100)
    expect(usage.cacheRead).toBe(0)
    expect(usage.output).toBe(10)
  })
})

describe('vault native-slot admission', () => {
  it.each([
    ['with a routing accessor', true],
    ['without a routing accessor', false],
  ] as const)('reports a Pi-bound vault suspension only with routing (%s)', async (_label, withAccessor) => {
    const transport = mock(async () =>
      Response.json(
        {
          error: {
            code: 403,
            status: 'PERMISSION_DENIED',
            details: [
              {
                '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
                reason: 'TOS_VIOLATION',
              },
            ],
          },
        },
        { status: 403 },
      ),
    )
    const engine = createPiRequestEngine({ transport })
    const reportCondition = mock(
      async (
        ..._args: Parameters<
          NonNullable<PiVaultSelection['first']['reportCondition']>
        >
      ) => 'reported' as const,
    )
    const selection = vaultSelection(
      'synthetic-vault-token',
      'synthetic-project',
    )
    selection.first.reportCondition = reportCondition
    const stream = createCortexKitAntigravityVaultStream(
      async () => selection,
      'synthetic-placeholder',
      undefined,
      engine,
    )
    const routingKey = Symbol.for('cortexkit.routing')
    const previous = Object.getOwnPropertyDescriptor(globalThis, routingKey)
    try {
      if (withAccessor) {
        Object.defineProperty(globalThis, routingKey, {
          configurable: true,
          value: () => ({}),
        })
      } else {
        Reflect.deleteProperty(globalThis, routingKey)
      }
      for (let turn = 0; turn < 2; turn++) {
        const result = await stream(fakeModel(), userContext(), {
          apiKey: 'synthetic-placeholder',
        }).result()
        expect(result.stopReason).toBe('error')
        expect(result.errorMessage).toBe(
          'Google has suspended Antigravity access for this account. See the antigravity-auth README for details.',
        )
      }
      expect(transport).toHaveBeenCalledTimes(1)
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(reportCondition.mock.calls).toStrictEqual(
        withAccessor
          ? [[{ reason: 'provider_suspended', providerStatus: 403 }]]
          : [],
      )
    } finally {
      if (previous) Object.defineProperty(globalThis, routingKey, previous)
      else Reflect.deleteProperty(globalThis, routingKey)
      await engine.dispose()
    }
  })

  it.each([
    undefined,
    'synthetic-local-oauth-access',
    'antigravity-vault-custody-extra',
  ])('rejects a missing or foreign resolved credential before vault dispatch (%s)', async (apiKey) => {
    const send = mock(async () =>
      vaultSelection('unexpected-vault-token', 'unexpected-project'),
    )
    const stream = createCortexKitAntigravityVaultStream(
      send,
      'antigravity-vault-custody',
    )
    const result = await stream(
      fakeModel(),
      { messages: [] },
      { ...(apiKey === undefined ? {} : { apiKey }) },
    ).result()
    expect(result.stopReason).toBe('error')
    expect(result.errorMessage).toContain('credential slot is not synchronized')
    expect(send).not.toHaveBeenCalled()
  })

  it('uses only the served vault credential when Pi resolves the exact placeholder', async () => {
    fetchWithAgyCliTransportMock.mockResolvedValueOnce(
      sseResponse([
        'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"vault okay"}]},"finishReason":"STOP"}]}}\n\n',
      ]),
    )
    const send = async () =>
      vaultSelection('synthetic-served-vault-token', 'synthetic-served-project')
    const stream = createCortexKitAntigravityVaultStream(
      send,
      'antigravity-vault-custody',
    )
    const result = await stream(
      fakeModel(),
      { messages: [] },
      { apiKey: 'antigravity-vault-custody' },
    ).result()
    expect(result.stopReason).toBe('stop')
    const init = fetchWithAgyCliTransportMock.mock.calls.at(-1)?.[1] as
      | RequestInit
      | undefined
    expect(new Headers(init?.headers).get('authorization')).toBe(
      'Bearer synthetic-served-vault-token',
    )
    expect(String(init?.body)).toContain('synthetic-served-project')
    expect(String(init?.body)).not.toContain('antigravity-vault-custody')
    expect(ensureProjectContextMock).not.toHaveBeenCalled()
  })
})

describe('retired Claude requests', () => {
  it('refuses withdrawn Gemini routes locally and in vault custody with zero sends', async () => {
    const send = mock(async () => {
      throw new Error('Unexpected vault credential acquisition')
    })
    const stream = createCortexKitAntigravityVaultStream(
      send,
      'synthetic-placeholder',
    )
    const routes = ['gemini-pro-agent']
    for (const family of [
      'gemini-3.1-pro',
      'gemini-3.6-flash',
      'gemini-3.7-flash',
    ]) {
      const efforts =
        family === 'gemini-3.1-pro'
          ? ['low', 'high']
          : ['low', 'medium', 'high']
      routes.push(family, ...efforts.map((effort) => `${family}-${effort}`))
    }
    for (const route of routes) {
      for (const prefix of ['', 'antigravity-']) {
        for (const run of [streamCortexKitAntigravity, stream]) {
          const observed = await collectStream(
            run(fakeModel(prefix + route), userContext(), {
              apiKey: run === stream ? 'synthetic-placeholder' : 'test-token',
            }),
          )
          expect(observed.result.stopReason).toBe('error')
          expect(observed.result.errorMessage).toBe(
            'This Antigravity model is no longer offered. Use Gemini 4 Neon (antigravity-gemini-4-neon), or Claude Sonnet 5.5 or Opus 5.5.',
          )
        }
      }
    }
    expect(send).not.toHaveBeenCalled()
    expect(ensureProjectContextMock).not.toHaveBeenCalled()
    expect(fetchWithAgyCliTransportMock).not.toHaveBeenCalled()
  })
  it('refuses local requests before project discovery or physical transport', async () => {
    const observed = await collectStream(
      streamCortexKitAntigravity(
        fakeModel('antigravity-claude-opus-4-6-thinking'),
        userContext(),
        { apiKey: 'test-token', sessionId: 'retired-local' },
      ),
    )
    expect(observed.result.stopReason).toBe('error')
    expect(observed.result.errorMessage).toBe(
      'This Antigravity model is no longer offered. Use Gemini 4 Neon (antigravity-gemini-4-neon), or Claude Sonnet 5.5 or Opus 5.5.',
    )
    expect(ensureProjectContextMock).not.toHaveBeenCalled()
    expect(fetchWithAgyCliTransportMock).not.toHaveBeenCalled()
  })

  it('refuses vault requests before obtaining a credential', async () => {
    const send = mock(async () => {
      throw new Error('Unexpected vault credential acquisition')
    })
    const stream = createCortexKitAntigravityVaultStream(
      send,
      'synthetic-placeholder',
    )
    const observed = await collectStream(
      stream(
        fakeModel('antigravity-claude-sonnet-4-6-thinking'),
        userContext(),
        { apiKey: 'synthetic-placeholder', sessionId: 'retired-vault' },
      ),
    )
    expect(observed.result.stopReason).toBe('error')
    expect(observed.result.errorMessage).toBe(
      'This Antigravity model is no longer offered. Use Gemini 4 Neon (antigravity-gemini-4-neon), or Claude Sonnet 5.5 or Opus 5.5.',
    )
    expect(send).not.toHaveBeenCalled()
    expect(ensureProjectContextMock).not.toHaveBeenCalled()
    expect(fetchWithAgyCliTransportMock).not.toHaveBeenCalled()
  })
})

describe('Pi final tool schema wire normalization', () => {
  for (const model of [
    'antigravity-gemini-4-neon-low',
    'antigravity-claude-sonnet-5-5-low',
  ]) {
    it(`sanitizes report schemas before sending ${model}`, async () => {
      const context = normalizeContext({
        tools: [
          {
            name: 'report_tool',
            description: 'Report',
            parameters: Type.Unsafe({
              type: 'object',
              readOnly: true,
              examples: [{}],
              title: 'Ordered input',
              propertyOrdering: ['thinking', 'count', 'label'],
              example: { label: 'x' },
              properties: {
                label: {
                  type: 'string',
                  format: 'date-time',
                  pattern: '^x',
                  title: 'Label',
                  nullable: true,
                  example: 'x',
                },
                thinking: {
                  type: 'array',
                  items: {
                    oneOf: [
                      { type: 'boolean', const: false },
                      { type: 'boolean', const: true },
                      { type: 'integer', const: 3 },
                      { type: 'string', const: 'x' },
                    ],
                  },
                },
                count: {
                  type: 'integer',
                  exclusiveMinimum: 0,
                  multipleOf: 2,
                  vendorExtension: true,
                },
              },
            }),
          },
        ],
        messages: [{ role: 'user', content: 'Use the tool', timestamp: 11 }],
      })
      fetchWithAgyCliTransportMock.mockImplementationOnce(async () =>
        terminalTextResponse(),
      )
      const { result } = await collectStream(
        streamCortexKitAntigravity(fakeModel(model), context, {
          apiKey: 'test-token',
          sessionId: `schema-${model}`,
        }),
      )
      expect(result.stopReason).not.toBe('error')
      const body = JSON.parse(
        String(fetchWithAgyCliTransportMock.mock.calls.at(-1)?.[1]?.body),
      )
      const parameters =
        body.request.tools[0].functionDeclarations[0].parameters
      if (model.includes('claude')) {
        // Claude's validated mode picks one type and documents the accepted union.
        expect(parameters).toEqual({
          type: 'OBJECT',
          properties: {
            label: { type: 'STRING', description: 'format: date-time' },
            thinking: {
              type: 'ARRAY',
              items: {
                type: 'BOOLEAN',
                description:
                  'Allowed values: false. (Accepts: boolean | integer | string)',
              },
            },
            count: { type: 'INTEGER' },
          },
        })
      } else
        expect(parameters).toEqual({
          type: 'OBJECT',
          title: 'Ordered input',
          propertyOrdering: ['thinking', 'count', 'label'],
          example: { label: 'x' },
          properties: {
            label: {
              type: 'STRING',
              format: 'date-time',
              pattern: '^x',
              title: 'Label',
              nullable: true,
              example: 'x',
            },
            thinking: {
              type: 'ARRAY',
              items: {
                anyOf: [
                  { type: 'BOOLEAN', description: 'Must be false.' },
                  { type: 'BOOLEAN', description: 'Must be true.' },
                  { type: 'INTEGER', description: 'Must be 3.' },
                  { type: 'STRING', enum: ['x'] },
                ],
              },
            },
            count: {
              type: 'INTEGER',
              minimum: 1,
              description: 'multipleOf: 2',
            },
          },
        })
      // The captured agy CLI 1.5.8 shape omits toolConfig; schema validation remains strict.
      expect(body.request).not.toHaveProperty('toolConfig')
    })
  }
})

it('recovers a cold Pi request when the vault answers inside the receipt wait bound', async () => {
  const clock = vaultWaitClock()
  const vault = await outageVault('pi', { clock })
  const { createPiVaultRequest } = await import('./vault-source.ts')
  const { CUSTODY_PROVIDER_KEY_MARKER } = await import('./index.ts')
  const send = createPiVaultRequest({
    readMode: () => ({ ok: true, record: { version: 1, mode: 'custody' } }),
    source: async () => vault.source,
  })
  fetchWithAgyCliTransportMock.mockImplementationOnce(async (_url, init) => {
    expect(new Headers(init.headers).get('authorization')).toBe(
      'Bearer outage-bearer',
    )
    return terminalTextResponse()
  })
  vault.unreachable()
  try {
    const stream = createCortexKitAntigravityVaultStream(
      send,
      CUSTODY_PROVIDER_KEY_MARKER,
    )(fakeModel(), userContext(), { apiKey: CUSTODY_PROVIDER_KEY_MARKER })
    const { result } = await clock.drive(collectStream(stream), () => {
      if (clock.elapsed() >= 1000) vault.reachable()
    })
    expect(result.stopReason).toBe('stop')
    expect(result.content).toEqual([{ type: 'text', text: 'answer' }])
    expect(clock.elapsed()).toBeGreaterThanOrEqual(1000)
    expect(clock.elapsed()).toBeLessThan(2500)
    expect(fetchWithAgyCliTransportMock).toHaveBeenCalledTimes(1)
  } finally {
    vault.dispose()
    expect(clock.pending()).toBe(0)
  }
})
