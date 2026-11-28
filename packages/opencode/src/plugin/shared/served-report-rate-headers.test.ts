import { afterEach, expect, it, jest } from 'bun:test'
import { createRequestExecutor } from './request-executor'
import {
  CHAT_INIT,
  disposePools,
  harness,
  routingAdmission,
  routingSession,
  STREAM_URL,
  vaultDeps,
} from './request-services-harness.test'

afterEach(disposePools)

it('reports only allowed upstream rate headers for a served stream', async () => {
  const symbol = Symbol.for('cortexkit.routing')
  const previous = Object.getOwnPropertyDescriptor(globalThis, symbol)
  const reports: unknown[] = []
  const frame = `data: ${JSON.stringify({
    response: {
      candidates: [
        {
          content: { role: 'model', parts: [{ text: 'hello' }] },
          finishReason: 'STOP',
        },
      ],
    },
  })}\n\n`
  jest.useFakeTimers()
  try {
    Object.defineProperty(globalThis, symbol, {
      configurable: true,
      value: () => ({
        accountFor: async () => undefined,
        report: (input: { kind?: string }) => {
          if (input.kind !== 'billing') reports.push(input)
        },
      }),
    })
    const h = harness({
      respond: async () =>
        new Response(frame, {
          headers: {
            'content-type': 'text/event-stream',
            'x-ratelimit-remaining': '9',
            'x-fixture-unrelated': 'ignore-me',
          },
        }),
    })
    const executor = createRequestExecutor(
      vaultDeps(h, async (account) => routingAdmission(account)),
    )
    try {
      const response = await executor.execute(
        STREAM_URL,
        CHAT_INIT(),
        routingSession('stream-session'),
      )
      expect(response.status).toBe(200)
      expect(response.headers.has('x-ratelimit-remaining')).toBe(false)
      expect(await response.text()).toContain('hello')
      expect(reports).toEqual([
        {
          account_id: 'identity-0',
          credential_id: 'credential-0',
          outcome: 'served',
          headers: { 'x-ratelimit-remaining': '9' },
        },
      ])
    } finally {
      await executor.dispose()
    }
  } finally {
    jest.useRealTimers()
    if (previous) Object.defineProperty(globalThis, symbol, previous)
    else Reflect.deleteProperty(globalThis, symbol)
  }
}, 2_000)
