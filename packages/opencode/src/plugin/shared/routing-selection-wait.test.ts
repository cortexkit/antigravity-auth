import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import {
  engineRefusalResponse,
  ROUTING_REFUSED_MESSAGE,
  SELECTION_WAIT_ENDED_MESSAGE,
  SIGN_IN_REQUIRED_MESSAGE,
} from '@cortexkit/antigravity-auth-core/engine'
import {
  SELECTION_WAIT_ENDED_MESSAGE as COMMON_AUTH_SELECTION_WAIT_ENDED_MESSAGE,
  SIGN_IN_REQUIRED_MESSAGE as COMMON_AUTH_SIGN_IN_REQUIRED_MESSAGE,
} from '../../common-auth-embedded/routing-accessor/index.js'
import { startGaLoopbackBridge } from '../../ga/server/index'
import { expectNoOpenCodeRetryHints } from '../__fixtures__/opencode-retry-hints.test'
import { createGaJobExecutor } from '../ga-location-services'
import { createRequestExecutor } from './request-executor'
import {
  CHAT_INIT,
  disposePools,
  type Harness,
  makePool,
  NON_STREAM_URL,
  okJson,
  placementHarness,
  quotaReading,
  quotaRefusal,
  routedTime,
  routingAdmission,
  routingSession,
  vaultDeps,
  wireBearers,
} from './request-services-harness.test'

type Ask = Record<string, unknown>
type Report = Record<string, unknown>
type RoutingState = { asks: Ask[]; reports: Report[] }

const symbol = Symbol.for('cortexkit.routing')

/** Install a routing accessor double for one test and remove it afterwards. */
async function withRouting(
  answer: (ask: Ask, count: number) => unknown,
  run: (state: RoutingState) => Promise<void>,
) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, symbol)
  const state: RoutingState = { asks: [], reports: [] }
  Object.defineProperty(globalThis, symbol, {
    configurable: true,
    value: () => ({
      accountFor: async (ask: Ask) => {
        state.asks.push(ask)
        return answer(ask, state.asks.length)
      },
      report: (report: Report) => {
        if (report.kind !== 'billing') state.reports.push(report)
      },
    }),
  })
  try {
    await run(state)
  } finally {
    if (previous) Object.defineProperty(globalThis, symbol, previous)
    else Reflect.deleteProperty(globalThis, symbol)
  }
}

/** Routing's answer while it has no account it can select yet. */
const selectionUnavailable = (retryAfterSecs: number) => ({
  refused: {
    code: 'account_selection_refused',
    routing_code: 'account_selection_unavailable',
    retry_after_secs: retryAfterSecs,
  },
})
const signInRequired = {
  refused: { code: 'account_selection_final', routing_code: 'auth_required' },
}
const secondAccount = {
  account_id: 'identity-1',
  credential_id: 'credential-1',
}
const firstAccount = { account_id: 'identity-0', credential_id: 'credential-0' }

const vaultExecutor = (h: Harness, extra: object = {}) =>
  createRequestExecutor({
    ...vaultDeps(h, async (account) => routingAdmission(account)),
    ...extra,
  })

const pin = (h: Harness, id: string) =>
  h.pool.getCurrentAccountForFamily('gemini', { id })?.index ?? null

async function expectGoogleRefusal(response: Response, message: string) {
  expect(response.status).toBe(412)
  expect(await response.json()).toEqual({
    error: { code: 412, status: 'FAILED_PRECONDITION', message },
  })
}

const runnerBody = (providerCode: string, message: string) =>
  JSON.stringify({
    type: 'error',
    error: {
      type: 'cortexkit.runner_error',
      provider_code: providerCode,
      message,
    },
  })

async function expectRunnerRefusal(
  response: Response,
  providerCode: string,
  message: string,
) {
  expect(response.status).toBe(400)
  expect(response.headers.get('content-type')).toBe('application/json')
  expect(response.headers.get('x-should-retry')).toBe('false')
  expect(await response.text()).toBe(runnerBody(providerCode, message))
}

/**
 * A pre-response clock the test advances by hand, plus a hook that resolves
 * when the engine starts a timer of `waitMs`, so a test can act while the
 * engine is waiting for routing.
 */
function selectionWaitControl(waitMs: number) {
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
  const waiting = Promise.withResolvers<void>()
  const setTimer = globalThis.setTimeout
  const timer = spyOn(globalThis, 'setTimeout').mockImplementation(((
    fire: () => void,
    delay: number,
  ) => {
    const handle = setTimer(fire, delay)
    if (delay === waitMs) waiting.resolve()
    return handle
  }) as typeof setTimeout)
  return {
    preResponseClock,
    waiting: waiting.promise,
    expire() {
      const expiry = deadline
      if (!expiry) throw new Error('no pre-response deadline is armed')
      elapsed = expiry.at
      expiry.fire()
    },
    restore: () => timer.mockRestore(),
  }
}

function bridgeRequest(
  bridge: Awaited<ReturnType<typeof startGaLoopbackBridge>>,
  sessionID: string,
) {
  return bridge.rewrite(
    new Request(NON_STREAM_URL, CHAT_INIT()),
    {
      sessionID,
      parentSessionID: null,
      kind: 'primary',
      modelID: 'gemini-3-flash',
      variant: null,
      url: NON_STREAM_URL,
      body: String(CHAT_INIT().body),
    },
    { HTTP_PROXY: undefined, HTTPS_PROXY: undefined, ALL_PROXY: undefined },
  )
}

afterEach(disposePools)

describe('first placement waits for routing to select an account', () => {
  it('uses the exact texts common-auth gives Thalamus', () => {
    expect(SELECTION_WAIT_ENDED_MESSAGE).toBe(
      COMMON_AUTH_SELECTION_WAIT_ENDED_MESSAGE,
    )
    expect(SIGN_IN_REQUIRED_MESSAGE).toBe(COMMON_AUTH_SIGN_IN_REQUIRED_MESSAGE)
  })

  it('keeps every account-wait ending free of OpenCode retry hints', async () => {
    for (const id of [
      'account_wait',
      'account_selection_refused',
      'sign_in_required',
    ] as const) {
      for (const host of ['openCode1', 'openCode2'] as const) {
        const text = await engineRefusalResponse(id, {}, host).text()
        expectNoOpenCodeRetryHints(JSON.parse(text).error.message)
        expectNoOpenCodeRetryHints(text)
      }
    }
  })

  it('serves on routing account after selection waits, with no send before the answer', async () => {
    const time = routedTime(3_000)
    const h = placementHarness()
    const sendsAtAnswer: number[] = []
    try {
      await withRouting(
        (_ask, count) => {
          sendsAtAnswer.push(h.calls.length)
          return count < 3 ? selectionUnavailable(3) : secondAccount
        },
        async ({ asks, reports }) => {
          const executor = vaultExecutor(h)
          try {
            const response = await executor.execute(
              NON_STREAM_URL,
              CHAT_INIT(),
              routingSession('selection-answered'),
            )
            await response.text()
            expect(response.status).toBe(200)
            expect(sendsAtAnswer).toEqual([0, 0, 0])
            expect(wireBearers(h)).toEqual(['Bearer vault-token-1'])
            expect(time.delays).toEqual([3_000, 3_000])
            expect(asks).toHaveLength(3)
            for (const ask of asks) {
              expect(ask.waits_for_selection).toBe(true)
              expect(ask.request_id).toBe(asks[0]!.request_id)
            }
            const waits = reports.filter((report) => report.kind === 'wait')
            expect(waits.map(({ phase, reason }) => [phase, reason])).toEqual([
              ['start', 'account_free'],
              ['start', 'account_free'],
              ['end', 'account_free'],
              ['end', 'account_free'],
            ])
            expect(waits.slice(2).map(({ outcome }) => outcome)).toEqual([
              'resumed',
              'resumed',
            ])
            expect(new Set(waits.map(({ wait_id }) => wait_id)).size).toBe(2)
            expect(pin(h, 'selection-answered')).toBe(1)
            // A session that holds an account keeps it without asking again.
            await (
              await executor.execute(
                NON_STREAM_URL,
                CHAT_INIT(),
                routingSession('selection-answered'),
              )
            ).text()
            expect(asks).toHaveLength(3)
            expect(wireBearers(h)).toEqual([
              'Bearer vault-token-1',
              'Bearer vault-token-1',
            ])
          } finally {
            await executor.dispose()
          }
        },
      )
    } finally {
      time.restore()
    }
  })

  it('never asks a continuation to wait for a selection', async () => {
    const time = routedTime()
    const pool = makePool(2)
    quotaReading(pool)
    const h = placementHarness({
      pool,
      respond: async (_call, index) =>
        index === 0 ? quotaRefusal() : okJson(),
    })
    try {
      await withRouting(
        (_ask, count) => (count === 1 ? firstAccount : secondAccount),
        async ({ asks }) => {
          const executor = vaultExecutor(h)
          try {
            await (
              await executor.execute(
                NON_STREAM_URL,
                CHAT_INIT(),
                routingSession('selection-continue'),
              )
            ).text()
            expect(asks.map((ask) => ask.mode)).toEqual([undefined, 'continue'])
            expect(asks[0]!.waits_for_selection).toBe(true)
            expect(asks[1]).not.toHaveProperty('waits_for_selection')
            expect(wireBearers(h)).toEqual([
              'Bearer vault-token-0',
              'Bearer vault-token-1',
            ])
          } finally {
            await executor.dispose()
          }
        },
      )
    } finally {
      time.restore()
    }
  })

  it('keeps the local fallback when routing gives no answer without a selection wait', async () => {
    const h = placementHarness()
    await withRouting(
      () => undefined,
      async ({ asks }) => {
        const executor = vaultExecutor(h)
        try {
          const response = await executor.execute(
            NON_STREAM_URL,
            CHAT_INIT(),
            routingSession('selection-silent'),
          )
          await response.text()
          // An older routing bridge drops the flag and answers nothing.
          expect(asks).toHaveLength(1)
          expect(asks[0]!.waits_for_selection).toBe(true)
          expect(response.status).toBe(200)
          expect(wireBearers(h)).toEqual(['Bearer vault-token-0'])
          expect(pin(h, 'selection-silent')).toBe(0)
        } finally {
          await executor.dispose()
        }
      },
    )
  })

  it('ends as an account wait when routing goes silent after a selection wait', async () => {
    const time = routedTime(1_000)
    const h = placementHarness()
    try {
      await withRouting(
        (_ask, count) =>
          count === 1
            ? selectionUnavailable(0)
            : count === 2
              ? undefined
              : secondAccount,
        async ({ asks }) => {
          const executor = vaultExecutor(h)
          try {
            const response = await executor.execute(
              NON_STREAM_URL,
              CHAT_INIT(),
              routingSession('selection-silenced'),
            )
            // Routing's advice is raised to the one-second minimum.
            expect(time.delays).toEqual([1_000])
            await expectGoogleRefusal(response, SELECTION_WAIT_ENDED_MESSAGE)
            expect(asks).toHaveLength(2)
            expect(h.calls).toEqual([])
            expect(pin(h, 'selection-silenced')).toBeNull()
            // The next turn waits for routing again instead of a local pick.
            await (
              await executor.execute(
                NON_STREAM_URL,
                CHAT_INIT(),
                routingSession('selection-silenced'),
              )
            ).text()
            expect(asks).toHaveLength(3)
            expect(asks[2]!.waits_for_selection).toBe(true)
            expect(wireBearers(h)).toEqual(['Bearer vault-token-1'])
          } finally {
            await executor.dispose()
          }
        },
      )
    } finally {
      time.restore()
    }
  })

  for (const stop of ['pre-response deadline', 'caller abort'] as const) {
    it(`a selection wait stopped by the ${stop} makes no send`, async () => {
      const control = selectionWaitControl(30_000)
      const h = placementHarness()
      const caller = new AbortController()
      const reason = new Error('cancelled during the selection wait')
      try {
        await withRouting(
          () => selectionUnavailable(45),
          async ({ asks, reports }) => {
            const executor = vaultExecutor(h, {
              preResponseClock: control.preResponseClock,
            })
            try {
              const request = executor.execute(
                NON_STREAM_URL,
                CHAT_INIT(caller.signal),
                routingSession(`selection-${stop}`),
              )
              await Promise.race([
                control.waiting,
                request.then(() => {
                  throw new Error('request settled before the selection wait')
                }),
              ])
              expect(asks).toHaveLength(1)
              if (stop === 'caller abort') {
                caller.abort(reason)
                await expect(request).rejects.toBe(reason)
              } else {
                control.expire()
                await expectGoogleRefusal(
                  await request,
                  SELECTION_WAIT_ENDED_MESSAGE,
                )
              }
              expect(asks).toHaveLength(1)
              expect(h.calls).toEqual([])
              expect(pin(h, `selection-${stop}`)).toBeNull()
              expect(
                reports.map(({ kind, phase, reason, outcome }) => [
                  kind,
                  phase,
                  reason,
                  outcome,
                ]),
              ).toEqual([
                ['wait', 'start', 'account_free', undefined],
                [
                  'wait',
                  'end',
                  'account_free',
                  stop === 'caller abort' ? 'cancelled' : 'abandoned',
                ],
              ])
            } finally {
              await executor.dispose()
            }
          },
        )
      } finally {
        caller.abort(reason)
        control.restore()
      }
    })
  }

  it('ends with the sign-in text when routing says the account needs a sign-in', async () => {
    const h = placementHarness()
    await withRouting(
      (_ask, count) => (count === 1 ? signInRequired : secondAccount),
      async ({ asks }) => {
        const executor = vaultExecutor(h)
        try {
          const response = await executor.execute(
            NON_STREAM_URL,
            CHAT_INIT(),
            routingSession('selection-sign-in'),
          )
          await expectGoogleRefusal(response, SIGN_IN_REQUIRED_MESSAGE)
          expect(h.calls).toEqual([])
          expect(pin(h, 'selection-sign-in')).toBeNull()
          await (
            await executor.execute(
              NON_STREAM_URL,
              CHAT_INIT(),
              routingSession('selection-sign-in'),
            )
          ).text()
          expect(asks).toHaveLength(2)
          expect(asks[1]!.waits_for_selection).toBe(true)
          expect(wireBearers(h)).toEqual(['Bearer vault-token-1'])
        } finally {
          await executor.dispose()
        }
      },
    )
  })

  it('answers a short selection refusal at once instead of retrying it', async () => {
    const time = routedTime(2_000)
    const h = placementHarness()
    try {
      await withRouting(
        () => ({
          refused: { code: 'account_selection_refused', retry_after_secs: 2 },
        }),
        async ({ asks }) => {
          const executor = vaultExecutor(h)
          try {
            const response = await executor.execute(
              NON_STREAM_URL,
              CHAT_INIT(),
              routingSession('selection-short-refusal'),
            )
            expect(response.headers.get('Retry-After')).toBe('2')
            await expectGoogleRefusal(response, ROUTING_REFUSED_MESSAGE)
            expect(time.delays).toEqual([])
            expect(asks).toHaveLength(1)
            expect(h.calls).toEqual([])
            expect(pin(h, 'selection-short-refusal')).toBeNull()
          } finally {
            await executor.dispose()
          }
        },
      )
    } finally {
      time.restore()
    }
  })

  it('leaves local accounts untouched by routing', async () => {
    const h = placementHarness()
    await withRouting(
      () => selectionUnavailable(5),
      async ({ asks, reports }) => {
        const executor = createRequestExecutor(h.deps)
        try {
          const response = await executor.execute(
            NON_STREAM_URL,
            CHAT_INIT(),
            routingSession('selection-local'),
          )
          await response.text()
          expect(response.status).toBe(200)
          expect(asks).toEqual([])
          expect(reports).toEqual([])
          expect(h.calls).toHaveLength(1)
        } finally {
          await executor.dispose()
        }
      },
    )
  })
})

describe('OpenCode 2 account-wait endings', () => {
  it('a selection wait ended by the pre-response deadline returns the account-wait runner error', async () => {
    const control = selectionWaitControl(30_000)
    const h = placementHarness()
    try {
      await withRouting(
        () => selectionUnavailable(30),
        async ({ asks }) => {
          const executor = vaultExecutor(h, {
            preResponseClock: control.preResponseClock,
          })
          const bridge = await startGaLoopbackBridge({
            execute: createGaJobExecutor(executor),
            send: async () => {
              throw new Error('an account wait must not send')
            },
          })
          try {
            const pending = fetch(
              bridgeRequest(bridge, 'ga-selection-deadline'),
            )
            await control.waiting
            control.expire()
            await expectRunnerRefusal(
              await pending,
              'account_selection_refused',
              SELECTION_WAIT_ENDED_MESSAGE,
            )
            expect(asks).toHaveLength(1)
            expect(h.calls).toEqual([])
          } finally {
            await bridge.dispose()
            await executor.dispose()
          }
        },
      )
    } finally {
      control.restore()
    }
  })

  for (const [name, refused, providerCode, message] of [
    [
      'a sign-in refusal',
      signInRequired,
      'auth_required',
      SIGN_IN_REQUIRED_MESSAGE,
    ],
    [
      'a selection refusal',
      {
        refused: {
          code: 'account_selection_refused',
          routing_code: 'pool.empty',
        },
      },
      'account_selection_refused',
      ROUTING_REFUSED_MESSAGE,
    ],
    [
      'silence after a selection wait',
      undefined,
      'account_selection_refused',
      SELECTION_WAIT_ENDED_MESSAGE,
    ],
  ] as const) {
    it(`${name} returns the runner error`, async () => {
      const h = placementHarness()
      await withRouting(
        (_ask, count) =>
          refused === undefined && count === 1
            ? selectionUnavailable(1)
            : refused,
        async () => {
          const executor = vaultExecutor(h)
          const bridge = await startGaLoopbackBridge({
            execute: createGaJobExecutor(executor),
            send: async () => {
              throw new Error('a refused placement must not send')
            },
          })
          try {
            await expectRunnerRefusal(
              await fetch(bridgeRequest(bridge, `ga-${name}`)),
              providerCode,
              message,
            )
            expect(h.calls).toEqual([])
          } finally {
            await bridge.dispose()
            await executor.dispose()
          }
        },
      )
    })
  }
})
