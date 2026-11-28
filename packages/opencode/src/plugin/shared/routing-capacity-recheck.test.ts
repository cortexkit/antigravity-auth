import { expect, it, spyOn } from 'bun:test'
import { PRE_RESPONSE_TIMEOUT_MESSAGE } from '@cortexkit/antigravity-auth-core'
import { openCodeRouting } from './engine-routing'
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
])('sends only after a real answer following a routing recheck %s', async (recheck) => {
  const waitMs = 2_501
  const askDeadlineMs = 2_000
  const joinGraceMs = 500
  const time = routedTime(waitMs, askDeadlineMs, joinGraceMs, 1_000)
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
    await response.text()

    const secondAskAt = FIXED_NOW + waitMs
    const recheckMs = recheck === 'timeout' ? askDeadlineMs + joinGraceMs : 0
    expect(askTimes).toEqual([
      FIXED_NOW,
      secondAskAt,
      secondAskAt + recheckMs + 1_000,
    ])
    expect(time.delays).toEqual(
      recheck === 'timeout'
        ? [waitMs, askDeadlineMs, joinGraceMs, 1_000]
        : [waitMs, 1_000],
    )
    expect(sendsBeforeAdmission).toBe(0)
    expect(h.calls).toHaveLength(1)
    expect(response.status).toBe(200)
  } finally {
    if (previous) Object.defineProperty(globalThis, symbol, previous)
    else Reflect.deleteProperty(globalThis, symbol)
    time.restore()
    await executor.dispose()
    await disposePools()
  }
})

it.each([
  'pre-response deadline',
  'caller abort',
] as const)('stops waiting for routing after a missing recheck at the %s', async (stop) => {
  const waitMs = 2_501
  let elapsed = 0
  let deadline: { at: number; fire(): void } | undefined
  const preResponseClock = {
    now: () => elapsed,
    schedule(fire: () => void, delay: number) {
      deadline = { at: elapsed + delay, fire }
      return () => {
        deadline = undefined
      }
    },
  }
  const date = spyOn(Date, 'now').mockImplementation(() => FIXED_NOW + elapsed)
  const waiting = Promise.withResolvers<ReturnType<typeof setTimeout>>()
  const setTimer = globalThis.setTimeout
  let asks = 0
  const timer = spyOn(globalThis, 'setTimeout').mockImplementation(((
    fire: () => void,
    delay: number,
  ) => {
    if (delay === waitMs || (delay === 1_000 && asks === 2))
      return setTimer(() => {
        elapsed += delay
        fire()
      }, 0)
    const handle = setTimer(fire, delay)
    if (delay === 1_000 && asks === 3) waiting.resolve(handle)
    return handle
  }) as typeof setTimeout)
  const clearTimer = spyOn(globalThis, 'clearTimeout')
  const symbol = Symbol.for('cortexkit.routing')
  const previous = Object.getOwnPropertyDescriptor(globalThis, symbol)
  const caller = new AbortController()
  const reason = new Error('cancelled during routing re-ask wait')
  const h = harness({ respond: async () => okJson() })
  const executor = createRequestExecutor({
    ...vaultDeps(h, async (account) => routingAdmission(account)),
    preResponseClock,
  })
  try {
    Object.defineProperty(globalThis, symbol, {
      configurable: true,
      value: () => ({
        accountFor: async () => {
          if (++asks !== 1) return undefined
          return {
            refused: {
              code: 'concurrency_full',
              resets_at_ms: FIXED_NOW + waitMs,
            },
          }
        },
      }),
    })
    const request = executor.execute(
      NON_STREAM_URL,
      CHAT_INIT(caller.signal),
      routingSession(`silent-recheck-${stop}`),
    )
    const sleepTimer = await Promise.race([
      waiting.promise,
      request.then(() => {
        throw new Error('request settled before the second re-ask wait')
      }),
    ])
    expect(elapsed).toBe(waitMs + 1_000)
    expect(h.calls).toEqual([])
    if (stop === 'caller abort') {
      caller.abort(reason)
      await expect(request).rejects.toBe(reason)
    } else {
      const expiry = deadline
      if (!expiry) throw new Error('no pre-response deadline is armed')
      expect(expiry.at).toBe(600_000)
      elapsed = expiry.at
      expiry.fire()
      const response = await request
      expect(response.status).toBe(412)
      expect(await response.text()).toContain(PRE_RESPONSE_TIMEOUT_MESSAGE)
    }
    expect(clearTimer).toHaveBeenCalledWith(sleepTimer)
    expect(asks).toBe(3)
    expect(h.calls).toEqual([])
  } finally {
    caller.abort(reason)
    if (previous) Object.defineProperty(globalThis, symbol, previous)
    else Reflect.deleteProperty(globalThis, symbol)
    clearTimer.mockRestore()
    timer.mockRestore()
    date.mockRestore()
    await executor.dispose()
    await disposePools()
  }
})

it('keeps the capacity retry hint when a follow-up wait has no answer', async () => {
  const waitMs = 2_501
  const time = routedTime(waitMs, 1_000)
  const symbol = Symbol.for('cortexkit.routing')
  const previous = Object.getOwnPropertyDescriptor(globalThis, symbol)
  const askUntilCapacity = openCodeRouting.askUntilCapacity
  const route = spyOn(openCodeRouting, 'askUntilCapacity').mockImplementation(
    async (input, options) => {
      await askUntilCapacity(input, options)
      // Exercise the engine's fallback if a routing adapter returns no answer
      // after observing both kinds of waits.
      return undefined
    },
  )
  let asks = 0
  const h = harness({ respond: async () => okJson() })
  const executor = createRequestExecutor(
    vaultDeps(h, async (account) => routingAdmission(account)),
  )
  try {
    Object.defineProperty(globalThis, symbol, {
      configurable: true,
      value: () => ({
        accountFor: async () => {
          if (++asks === 1)
            return {
              refused: {
                code: 'concurrency_full',
                resets_at_ms: FIXED_NOW + waitMs,
              },
            }
          if (asks === 2) return undefined
          return { account_id: 'identity-0', credential_id: 'credential-0' }
        },
      }),
    })
    const response = await executor.execute(
      NON_STREAM_URL,
      CHAT_INIT(),
      routingSession('capacity-retry-hint'),
    )
    await response.text()
    expect(asks).toBe(3)
    expect(time.delays).toEqual([waitMs, 1_000])
    expect(h.calls).toEqual([])
    expect(response.status).toBe(412)
    expect(response.headers.get('retry-after')).toBe('3')
  } finally {
    if (previous) Object.defineProperty(globalThis, symbol, previous)
    else Reflect.deleteProperty(globalThis, symbol)
    route.mockRestore()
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
