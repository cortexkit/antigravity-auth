import { expect, it } from 'bun:test'
import { createRequestExecutor } from './request-executor'
import {
  CHAT_INIT,
  disposePools,
  FIXED_NOW,
  harness,
  NON_STREAM_URL,
  okJson,
  routedTime,
  routingAdmission,
  routingSession,
  vaultDeps,
} from './request-services-harness.test'

it.each([
  'timeout',
  'unreadable reply',
])('does not send after a capacity refusal and a routing recheck %s', async (recheck) => {
  const waitMs = 2_501
  const askDeadlineMs = 2_000
  const joinGraceMs = 500
  const time = routedTime(waitMs, askDeadlineMs, joinGraceMs)
  const symbol = Symbol.for('cortexkit.routing')
  const previous = Object.getOwnPropertyDescriptor(globalThis, symbol)
  const askTimes: number[] = []
  let admitted = false
  let sendsBeforeAdmission = 0
  const h = harness({
    respond: async () => {
      if (!admitted) sendsBeforeAdmission++
      return okJson()
    },
  })
  const executor = createRequestExecutor(
    vaultDeps(h, async (account) => routingAdmission(account)),
  )
  try {
    Object.defineProperty(globalThis, symbol, {
      configurable: true,
      value: () => ({
        accountFor: async () => {
          askTimes.push(Date.now())
          if (askTimes.length === 1)
            return {
              refused: {
                code: 'concurrency_full',
                resets_at_ms: FIXED_NOW + waitMs,
              },
            }
          if (askTimes.length === 2)
            return recheck === 'timeout'
              ? new Promise(() => {})
              : { fixture: 'not a routing answer' }
          admitted = true
          return { account_id: 'identity-0', credential_id: 'credential-0' }
        },
      }),
    })

    const response = await executor.execute(
      NON_STREAM_URL,
      CHAT_INIT(),
      routingSession('capacity-recheck'),
    )
    const text = await response.text()

    expect(askTimes).toEqual([FIXED_NOW, FIXED_NOW + waitMs])
    expect(time.delays).toEqual(
      recheck === 'timeout' ? [waitMs, askDeadlineMs, joinGraceMs] : [waitMs],
    )
    expect(sendsBeforeAdmission).toBe(0)
    expect(h.calls).toHaveLength(0)
    expect(response.status).toBe(412)
    expect(response.headers.get('retry-after')).toBe('3')
    expect(JSON.parse(text).error.message).toBe(
      'Routing has no Antigravity account available for this request right now. Wait before sending another request.',
    )
  } finally {
    if (previous) Object.defineProperty(globalThis, symbol, previous)
    else Reflect.deleteProperty(globalThis, symbol)
    time.restore()
    await executor.dispose()
    await disposePools()
  }
})

it('keeps the local fallback when the first routing ask times out', async () => {
  const time = routedTime(2_000, 500)
  const symbol = Symbol.for('cortexkit.routing')
  const previous = Object.getOwnPropertyDescriptor(globalThis, symbol)
  const h = harness({ respond: async () => okJson() })
  const executor = createRequestExecutor(
    vaultDeps(h, async (account) => routingAdmission(account)),
  )
  try {
    Object.defineProperty(globalThis, symbol, {
      configurable: true,
      value: () => ({ accountFor: () => new Promise(() => {}) }),
    })
    const response = await executor.execute(
      NON_STREAM_URL,
      CHAT_INIT(),
      routingSession('first-routing-timeout'),
    )
    await response.text()

    expect(time.delays).toEqual([2_000, 500])
    expect(response.status).toBe(200)
    expect(h.calls).toHaveLength(1)
  } finally {
    if (previous) Object.defineProperty(globalThis, symbol, previous)
    else Reflect.deleteProperty(globalThis, symbol)
    time.restore()
    await executor.dispose()
    await disposePools()
  }
})
