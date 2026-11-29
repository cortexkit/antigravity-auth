import { expect, test } from 'bun:test'
import {
  routingExhaustionFields,
  routingQuotaScope,
} from '@cortexkit/antigravity-auth-core/engine'
import {
  askRouting,
  reportRouting,
} from '../../common-auth-embedded/routing-accessor/index.js'
import {
  observeVaultServed,
  observeVaultUpstream,
  reportVaultExhaustion,
} from '../__fixtures__/engine-routing.test'
import { hasVaultRoutingAccessor } from './engine-routing'

const key = Symbol.for('cortexkit.routing')
const identity = {
  sessionId: 'session',
  accountId: 'vault-account',
  credentialId: 'credential',
}

test('routing request carries a candidate view but no hint when a warm credential is omitted', async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, key)
  const bytes: string[] = []
  Object.defineProperty(globalThis, key, {
    configurable: true,
    value: () => ({
      accountFor: async (input: unknown) => {
        bytes.push(JSON.stringify(input))
        return undefined
      },
    }),
  })
  try {
    for (const options of [
      {},
      { refusals: true as const },
      { holdWaitMaxS: 12.9 },
      { holdWaitMaxS: 12.9, refusals: true as const },
    ]) {
      await askRouting({
        sessionId: 'session',
        provider: 'antigravity',
        modelId: 'gemini-3-flash',
        candidates: [
          { accountId: 'vault-account', credentialId: 'credential' },
        ],
        ...options,
      })
    }
    const base = {
      provider: 'antigravity',
      modelId: 'gemini-3-flash',
      candidates: {
        view_digest:
          '5993c000fcab580821b65aea053c754f033b9fc494bd88e9eb6ee884dcf97bff',
        accounts: [
          { account_id: 'vault-account', credential_id: 'credential' },
        ],
      },
    }
    expect(bytes.map((value) => JSON.parse(value))).toEqual([
      base,
      { ...base, refusals: true },
      { ...base, hold_wait_max_s: 12 },
      { ...base, hold_wait_max_s: 12, refusals: true },
    ])
  } finally {
    if (previous) Object.defineProperty(globalThis, key, previous)
    else Reflect.deleteProperty(globalThis, key)
  }
})

async function bridge(run: (reports: unknown[]) => Promise<void>) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, key)
  const reports: unknown[] = []
  Object.defineProperty(globalThis, key, {
    configurable: true,
    value: () => ({ report: (input: unknown) => reports.push(input) }),
  })
  try {
    await run(reports)
  } finally {
    if (previous) Object.defineProperty(globalThis, key, previous)
    else Reflect.deleteProperty(globalThis, key)
  }
}

test('routing absent: only presence gates run and the transport body is untouched', async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, key)
  let lookups = 0
  Object.defineProperty(globalThis, key, {
    configurable: true,
    get: () => {
      lookups++
      return undefined
    },
  })
  try {
    const transportResponse = new Response(
      'data: {"error":"do not inspect"}\n\n',
      { headers: { 'content-type': 'text/event-stream' } },
    )
    const body = transportResponse.body
    const observed = observeVaultServed(identity, transportResponse)
    expect(observed).toBe(transportResponse)
    expect(observed.body).toBe(body)
    expect(lookups).toBe(1)
    expect(await observed.text()).toContain('do not inspect')
    expect(lookups).toBe(1)
    expect(hasVaultRoutingAccessor()).toBe(false)
    expect(lookups).toBe(2)
  } finally {
    if (previous) Object.defineProperty(globalThis, key, previous)
    else Reflect.deleteProperty(globalThis, key)
  }
})

test('routing served: reports only after clean body completion with rate headers only', async () =>
  bridge(async (reports) => {
    const parts = Promise.withResolvers<void>()
    const bytes = new TextEncoder().encode('data: {"text":"hi"}\n\n')
    const original = new Response(
      new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(bytes)
          await parts.promise
          controller.close()
        },
      }),
      {
        headers: {
          'content-type': 'text/event-stream',
          'x-ratelimit-remaining': '17',
          'retry-after': '3',
          authorization: 'private',
          'set-cookie': 'secret',
          'x-label': 'email',
        },
      },
    )
    const observed = observeVaultServed(identity, original)
    expect(reports).toEqual([])
    const reading = observed.text()
    await Promise.resolve()
    expect(reports).toEqual([])
    parts.resolve()
    expect(await reading).toBe(new TextDecoder().decode(bytes))
    expect(reports).toEqual([
      {
        account_id: 'vault-account',
        credential_id: 'credential',
        outcome: 'served',
        headers: { 'x-ratelimit-remaining': '17', 'retry-after': '3' },
      },
    ])
  }))

test('routing served: no report for thrown stream errors, SSE errors, cancellation, or bridge removal', async () =>
  bridge(async (reports) => {
    const failing = new Response(
      new ReadableStream({
        pull(controller) {
          controller.error(new Error('stream broke'))
        },
      }),
    )
    await expect(observeVaultServed(identity, failing).text()).rejects.toThrow(
      'stream broke',
    )
    for (const data of [
      'event: error\n\ndata: {}\n\n',
      'data: {"error":{"message":"failed"}}\n\n',
    ]) {
      await observeVaultServed(
        identity,
        new Response(data, {
          headers: { 'content-type': 'text/event-stream' },
        }),
      ).text()
    }
    const cancelled = observeVaultServed(identity, new Response('unused'))
    await cancelled.body!.cancel()
    const abort = new AbortController()
    const aborted = observeVaultServed(
      identity,
      new Response('cancelled'),
      abort.signal,
    )
    abort.abort()
    await aborted.text()
    const removed = observeVaultServed(identity, new Response('bridge left'))
    Reflect.deleteProperty(globalThis, key)
    await removed.text()
    expect(reports).toEqual([])
  }))

test('routing upstream: an SSE reply completes at its terminal event, not at EOF', async () =>
  bridge(async () => {
    const sse = { 'content-type': 'text/event-stream' }
    const stop =
      'data: {"response":{"candidates":[{"finishReason":"STOP"}]}}\n\n'
    // Cancelled right after the terminal event, as the streaming transformer does.
    const finished = observeVaultUpstream(
      new Response(`data: {"response":{}}\n\n${stop}data: {"late":1}\n\n`, {
        headers: sse,
      }),
    )!
    const reader = finished.response.body!.getReader()
    await reader.read()
    await reader.cancel()
    expect(finished.completedSuccessfully()).toBe(true)

    const cut = observeVaultUpstream(
      new Response('data: {"response":{}}\n\n', { headers: sse }),
    )!
    await cut.response.text()
    expect(cut.completedSuccessfully()).toBe(false)

    const failedFirst = observeVaultUpstream(
      new Response(`event: error\ndata: {}\n\n${stop}`, { headers: sse }),
    )!
    await failedFirst.response.text()
    expect(failedFirst.completedSuccessfully()).toBe(false)

    const json = observeVaultUpstream(
      new Response('{"response":{}}', {
        headers: { 'content-type': 'application/json' },
      }),
    )!
    await json.response.text()
    expect(json.completedSuccessfully()).toBe(true)
  }))

test('routing quota scope maps every pool and known window to the accessor shape', () => {
  for (const [group, pool] of [
    ['gemini', 'gemini'],
    ['non-gemini', '3p'],
    ['gemini-argon', 'gemini-argon'],
  ] as const) {
    for (const [window, length, wire] of [
      ['5h', 'five_hour', '5h'],
      ['weekly', 'seven_day', '7d'],
    ] as const) {
      const scope = routingQuotaScope(group, window)
      expect(scope).toEqual({ pool, limitWindow: length })
      expect(routingExhaustionFields(scope!)).toEqual({ pool, window: wire })
    }
    expect(routingQuotaScope(group, 'unknown')).toBeUndefined()
  }
})

test('routing exhausted: a dated zero window reaches the bridge with its pool by default', async () =>
  bridge(async (reports) => {
    const reset = Date.now() + 3_600_000
    reportVaultExhaustion({
      identity,
      status: 429,
      reason: 'QUOTA_EXHAUSTED',
      group: 'gemini',
      observedAt: Date.now(),
      quota: {
        modelCount: 1,
        windows: [
          {
            window: '5h',
            remainingFraction: 0,
            resetTime: new Date(reset).toISOString(),
          },
        ],
      },
    })
    expect(reports).toEqual([
      {
        account_id: identity.accountId,
        credential_id: identity.credentialId,
        outcome: 'exhausted',
        window: '5h',
        pool: 'gemini',
        resets_at: reset,
      },
    ])
  }))

test('routing exhausted: every pool passes exact structured fields to reportRouting', async () =>
  bridge(async (reports) => {
    const accessorCalls: unknown[] = []
    const reset = Date.now() + 3_600_000
    for (const group of ['gemini', 'non-gemini', 'gemini-argon'] as const) {
      reportVaultExhaustion(
        {
          identity,
          status: 429,
          reason: 'QUOTA_EXHAUSTED',
          group,
          observedAt: Date.now(),
          quota: {
            modelCount: 1,
            windows: [
              {
                window: 'weekly',
                remainingFraction: 0,
                resetTime: new Date(reset).toISOString(),
              },
            ],
          },
        },
        (input) => {
          accessorCalls.push(input)
          reportRouting(input)
        },
      )
    }
    expect(accessorCalls).toEqual(
      ['gemini', '3p', 'gemini-argon'].map((pool) => ({
        ...identity,
        outcome: 'exhausted',
        window: '7d',
        pool,
        resetsAt: reset,
      })),
    )
    expect(reports).toEqual(
      ['gemini', '3p', 'gemini-argon'].map((pool) => ({
        account_id: identity.accountId,
        credential_id: identity.credentialId,
        outcome: 'exhausted',
        window: '7d',
        pool,
        resets_at: reset,
      })),
    )
  }))

test('routing exhausted: strict classification rejects quota left, unknown or stale windows and other refusals', async () =>
  bridge(async () => {
    const reports: unknown[] = []
    const valid = {
      identity,
      status: 429,
      reason: 'QUOTA_EXHAUSTED',
      group: 'gemini' as const,
      observedAt: Date.now(),
      quota: {
        modelCount: 1,
        windows: [
          {
            window: '5h' as const,
            remainingFraction: 0,
            resetTime: new Date(Date.now() + 3_600_000).toISOString(),
          },
        ],
      },
    }
    for (const change of [
      { status: 404 },
      { status: 403 },
      { status: 401 },
      { status: 503 },
      { reason: 'RATE_LIMIT_EXCEEDED' },
      { observedAt: undefined },
      { observedAt: NaN },
      { observedAt: Date.now() + 60_000 },
      { quota: { modelCount: 1, remainingFraction: 0 } },
      {
        quota: {
          modelCount: 1,
          windows: [
            { window: '5h' as const, remainingFraction: 0 },
            {
              window: 'weekly' as const,
              remainingFraction: 0,
              resetTime: null,
            },
          ],
        },
      },
      {
        quota: {
          modelCount: 1,
          windows: [{ ...valid.quota.windows[0]!, remainingFraction: 0.25 }],
        },
      },
      {
        quota: {
          modelCount: 1,
          windows: [{ ...valid.quota.windows[0]!, resetTime: 'unknown' }],
        },
      },
      {
        quota: {
          modelCount: 1,
          windows: [
            {
              ...valid.quota.windows[0]!,
              resetTime: new Date(1).toISOString(),
            },
          ],
        },
      },
    ])
      reportVaultExhaustion({ ...valid, ...change }, (input) => {
        reports.push(input)
      })
    expect(reports).toEqual([])
  }))
