import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  mock,
  spyOn,
} from 'bun:test'

import { ANTIGRAVITY_ENDPOINT_PROD } from './constants.ts'
import {
  clearProvisionFailedKeys,
  ensureProjectContext,
  invalidateProjectContextCache,
  loadManagedProject,
  onboardManagedProject,
} from './project.ts'

// `fetchWithAgyCliTransport` is imported dynamically inside each test so the
// `mock.module` patch below takes effect — bun resolves the import against the
// mocked module graph at call time.
mock.module('./agy-transport.ts', () => ({
  fetchWithAgyCliTransport: mock(),
}))

function mockResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200 })
}

describe('project bootstrap', () => {
  beforeEach(() => {
    invalidateProjectContextCache()
    clearProvisionFailedKeys()
  })

  afterEach(() => {
    mock.restore()
    invalidateProjectContextCache()
    clearProvisionFailedKeys()
  })

  it('rechecks credential admission before managed project discovery falls back', async () => {
    const { fetchWithAgyCliTransport } = await import('./agy-transport.ts')
    const send = mock(async () => new Response(null, { status: 403 }))
    ;(fetchWithAgyCliTransport as any).mockImplementation(send)
    let checks = 0
    const admit = async () => {
      if (++checks > 1) throw new Error('Local project authority changed')
    }
    await expect(
      loadManagedProject('synthetic-bearer', 'project', admit),
    ).rejects.toThrow('Local project authority changed')
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('loads managed project with captured agy CLI loadCodeAssist fingerprint', async () => {
    const fetchSpy = mock().mockResolvedValue(
      mockResponse({ cloudaicompanionProject: 'proj' }),
    )
    const { fetchWithAgyCliTransport } = await import('./agy-transport.ts')
    ;(fetchWithAgyCliTransport as any).mockImplementation(fetchSpy)

    const result = await loadManagedProject('token', 'ignored-project')

    expect(result?.cloudaicompanionProject).toBe('proj')
    const [, init] = fetchSpy.mock.calls[0] as [string, RequestInit]
    const headers = init.headers as Record<string, string>
    const body = JSON.parse(init.body as string)

    expect(headers).toEqual({
      'User-Agent': expect.stringMatching(
        /^antigravity\/cli\/1\.5\.23 \(aidev_client; os_type=.+; arch=.+; cl=1035033525; auth_method=consumer\)$/,
      ),
      Authorization: 'Bearer token',
      'Content-Type': 'application/json',
      'Accept-Encoding': 'gzip',
    })
    expect(headers['X-Goog-Api-Client']).toBeUndefined()
    expect(headers['Client-Metadata']).toBeUndefined()
    expect(body).toEqual({ metadata: { ideType: 'ANTIGRAVITY' } })
  })

  it('onboards with minimal tier body on prod first', async () => {
    const fetchSpy = mock().mockResolvedValue(
      mockResponse({
        done: true,
        response: { cloudaicompanionProject: { id: 'managed-project' } },
      }),
    )
    const { fetchWithAgyCliTransport } = await import('./agy-transport.ts')
    ;(fetchWithAgyCliTransport as any).mockImplementation(fetchSpy)

    const result = await onboardManagedProject(
      'token',
      'free-tier',
      'legacy-project',
    )

    expect(result).toBe('managed-project')
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit]
    const body = JSON.parse(init.body as string)

    expect(url).toBe(`${ANTIGRAVITY_ENDPOINT_PROD}/v1internal:onboardUser`)
    expect(body).toEqual({ tierId: 'free-tier' })
  })

  it('reuses project context when discovery expands the packed refresh value', async () => {
    const fetchSpy = mock().mockResolvedValue(
      mockResponse({ cloudaicompanionProject: { id: 'managed-project' } }),
    )
    const { fetchWithAgyCliTransport } = await import('./agy-transport.ts')
    ;(fetchWithAgyCliTransport as any).mockImplementation(fetchSpy)

    const originalAuth = {
      type: 'oauth' as const,
      access: 'access-token',
      refresh: 'refresh-token|legacy-project',
      expires: Date.now() + 60_000,
    }

    const first = await ensureProjectContext(originalAuth)
    const second = await ensureProjectContext(originalAuth)

    expect(first.effectiveProjectId).toBe('managed-project')
    expect(first.auth.refresh).toBe(
      'refresh-token|legacy-project|managed-project',
    )
    expect(second).toEqual(first)
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })

  it('keeps shared project discovery available after the first caller loses admission', async () => {
    const started = Promise.withResolvers<void>()
    const reply = Promise.withResolvers<void>()
    const fetchSpy = mock(async () => {
      started.resolve()
      await reply.promise
      return mockResponse({ cloudaicompanionProject: 'managed-test' })
    })
    const { fetchWithAgyCliTransport } = await import('./agy-transport.ts')
    ;(fetchWithAgyCliTransport as any).mockImplementation(fetchSpy)
    const auth = {
      type: 'oauth' as const,
      access: 'synthetic-access',
      refresh: 'synthetic-shared-discovery-refresh',
      expires: Date.now() + 60_000,
    }
    const cancelled = new Error('First request cancelled')
    let firstCancelled = false
    const first = ensureProjectContext(auth, async () => {
      if (firstCancelled) throw cancelled
    })
    await started.promise
    const admitSecond = mock(async () => {})
    const second = ensureProjectContext(auth, admitSecond)
    const outcomes = Promise.allSettled([first, second])

    firstCancelled = true
    reply.resolve()

    const [firstResult, secondResult] = await outcomes
    expect(firstResult).toEqual({ status: 'rejected', reason: cancelled })
    expect(secondResult).toMatchObject({
      status: 'fulfilled',
      value: { effectiveProjectId: 'managed-test' },
    })
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(admitSecond).toHaveBeenCalledTimes(1)
    await expect(
      ensureProjectContext(auth, async () => {
        throw cancelled
      }),
    ).rejects.toBe(cancelled)
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })

  it.each([
    403, 200,
  ])('stops shared discovery after all callers lose admission (first response %i)', async (status) => {
    const started = Promise.withResolvers<void>()
    const reply = Promise.withResolvers<void>()
    const fetchSpy = mock(async () => {
      started.resolve()
      await reply.promise
      return new Response('{}', { status })
    })
    const { fetchWithAgyCliTransport } = await import('./agy-transport.ts')
    ;(fetchWithAgyCliTransport as any).mockImplementation(fetchSpy)
    const auth = {
      type: 'oauth' as const,
      access: 'synthetic-access',
      refresh: 'synthetic-shared-discovery-refresh',
      expires: Date.now() + 60_000,
    }
    const firstDenied = new Error('First caller no longer admitted')
    const secondDenied = new Error('Second caller no longer admitted')
    let allowed = true
    const first = ensureProjectContext(auth, async () => {
      if (!allowed) throw firstDenied
    })
    await started.promise
    const second = ensureProjectContext(auth, async () => {
      if (!allowed) throw secondDenied
    })
    const outcomes = Promise.allSettled([first, second])

    allowed = false
    reply.resolve()

    expect(await outcomes).toEqual([
      { status: 'rejected', reason: firstDenied },
      { status: 'rejected', reason: secondDenied },
    ])
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })

  it('Fix2-tier-capture: capturedTier is returned from ensureProjectContext when loadCodeAssist returns currentTier', async () => {
    const capturedNow = 1_785_000_000_000
    spyOn(Date, 'now').mockImplementation(() => capturedNow)
    const fetchSpy = mock().mockResolvedValue(
      mockResponse({
        cloudaicompanionProject: { id: 'my-project' },
        currentTier: { id: 'pro-tier' },
        paidTier: { id: 'g1-pro-tier' },
      }),
    )
    const { fetchWithAgyCliTransport } = await import('./agy-transport.ts')
    ;(fetchWithAgyCliTransport as any).mockImplementation(fetchSpy)

    const auth = {
      type: 'oauth' as const,
      access: 'access-token',
      refresh: 'bare-token',
      expires: Date.now() + 60_000,
    }

    const result = await ensureProjectContext(auth)

    expect(result.capturedTier).toEqual({
      id: 'pro-tier',
      paidId: 'g1-pro-tier',
      capturedAt: capturedNow,
    })
  })

  it('Fix2-tier-absent: capturedTier is absent when loadCodeAssist returns no currentTier', async () => {
    const fetchSpy = mock().mockResolvedValue(
      mockResponse({ cloudaicompanionProject: { id: 'my-project' } }),
    )
    const { fetchWithAgyCliTransport } = await import('./agy-transport.ts')
    ;(fetchWithAgyCliTransport as any).mockImplementation(fetchSpy)

    const auth = {
      type: 'oauth' as const,
      access: 'access-token',
      refresh: 'bare-token-2',
      expires: Date.now() + 60_000,
    }

    const result = await ensureProjectContext(auth)

    // No tier in payload — must be absent, not defaulted.
    expect(result.capturedTier).toBeUndefined()
  })

  it('does not retry managed-project provisioning after a cached failure expires', async () => {
    let now = 1_000
    spyOn(Date, 'now').mockImplementation(() => now)
    const fetchSpy = mock(async (url: string) => {
      if (url.includes('loadCodeAssist')) {
        return mockResponse({
          allowedTiers: [{ id: 'free-tier', isDefault: true }],
        })
      }
      return new Response('busy', {
        status: 503,
        statusText: 'Service Unavailable',
      })
    })
    const { fetchWithAgyCliTransport } = await import('./agy-transport.ts')
    ;(fetchWithAgyCliTransport as any).mockImplementation(fetchSpy)

    const auth = {
      type: 'oauth' as const,
      access: 'access-token',
      refresh: 'refresh-token',
      expires: now + 60_000,
    }

    const first = await ensureProjectContext(auth)
    const callsAfterFirstResolve = fetchSpy.mock.calls.length
    now += 31 * 60 * 1000

    const second = await ensureProjectContext(auth)

    expect(first.effectiveProjectId).toBe(second.effectiveProjectId)
    expect(fetchSpy.mock.calls.length).toBe(callsAfterFirstResolve)
  })
})
