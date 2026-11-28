import { expect, it } from 'bun:test'
import { type GaRpcCallInput, type GaTuiContext, setupGaTui } from './host-ga'

const MENU = {
  command: 'antigravity',
  menu: {
    command: 'antigravity',
    title: 'Antigravity',
    sections: [
      {
        id: 'diagnostics',
        slot: 'diagnostics',
        title: 'Diagnostics',
        lines: [],
        items: [],
        actions: [{ id: 'dump', label: 'Dump requests', knobs: [] }],
      },
    ],
  },
}

function answer(input: GaRpcCallInput, poll: number) {
  return {
    output: {
      version: 1,
      kind: 'snapshot',
      generation: poll === 1 ? 'gen-a' : 'gen-b',
      scope: (input.input as { scope: unknown }).scope,
      reset: poll === 1 ? 'initial' : poll === 2 ? 'generation-changed' : null,
      cursor: poll === 1 ? 1 : 0,
      dropped: 0,
      more: false,
      notifications: poll === 1 ? [{ cursor: 1, payload: MENU }] : [],
      readSeq: poll,
      accountsStatus: { kind: 'complete' },
      accounts: [],
      route: null,
      status: {
        checkedAt: 1,
        quotaBackoffUntil: null,
        routingAuthoritative: true,
      },
      settings: {
        selectionStrategy: 'hybrid',
        killswitch: { enabled: false, minimumRemainingPercent: 10 },
        logLevel: 'info',
        dump: { enabled: false },
      },
    },
  }
}

async function settle() {
  for (let i = 0; i < 40; i += 1) await Promise.resolve()
}

it('applies an old drawer choice with the generation that issued it', async () => {
  const location = { directory: '/work/drawer' }
  const calls: GaRpcCallInput[] = []
  const menus: string[] = []
  const toasts: string[] = []
  const choice = Promise.withResolvers<void>()
  let tick = () => {}
  let poll = 0
  const context: GaTuiContext = {
    location,
    client: {
      session: { get: async () => ({ location }) },
      rpc: {
        call: async (input) => {
          calls.push(input)
          if (input.method === 'state') return answer(input, ++poll)
          const request = input.input as { generation: string; scope: unknown }
          return {
            output:
              request.generation !== 'gen-b'
                ? { version: 1, kind: 'stale-generation', generation: 'gen-b' }
                : {
                    version: 1,
                    kind: 'applied',
                    generation: 'gen-b',
                    scope: request.scope,
                    result: { ...MENU, ok: true, text: 'Request dump on.' },
                  },
          }
        },
      },
    },
    ui: {
      router: { current: () => ({ type: 'home' }) },
      slot: () => () => {},
      toast: {
        show: ({ message }) => {
          toasts.push(message)
        },
      },
      dialog: {
        set: () => {},
        clear: () => {},
        alert: async () => {},
        confirm: async () => false,
        prompt: async () => undefined,
        select: async (options) => {
          menus.push(options.title)
          if (menus.length !== 1) return undefined
          await choice.promise
          return options.options.find(({ title }) => title === 'Dump requests')
            ?.value
        },
      },
    },
  }
  const cleanup = setupGaTui(context, {
    now: () => 1,
    schedule: (next) => {
      tick = next
      return () => {}
    },
  })
  try {
    await settle()
    expect(menus).toEqual(['Diagnostics'])

    tick()
    await settle()
    tick()
    await settle()
    expect(calls.map(({ method }) => method)).toEqual([
      'state',
      'state',
      'state',
    ])
    expect(calls[2]?.input).toMatchObject({ generation: 'gen-b' })
    expect(menus).toEqual(['Diagnostics'])

    choice.resolve()
    await settle()
    expect(calls.find(({ method }) => method === 'apply')?.input).toMatchObject(
      {
        generation: 'gen-a',
        request: { sectionId: 'diagnostics', actionId: 'dump' },
      },
    )
    expect(toasts).toEqual([
      'Antigravity auth restarted; nothing was changed. Reopen /antigravity.',
    ])
    expect(menus).toEqual(['Diagnostics', 'Diagnostics'])

    tick()
    await settle()
    expect(calls.at(-1)?.input).toMatchObject({ generation: 'gen-b' })
  } finally {
    choice.resolve()
    await cleanup()
  }
})
