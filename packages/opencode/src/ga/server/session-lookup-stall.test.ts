import { expect, it, jest, mock } from 'bun:test'
import { placeholderSecret } from '../../common-auth-embedded/opencode2/index.js'
import {
  type GaBridgeJob,
  type GaHttpRequestEvent,
  GaRequestOwnership,
  rewriteGaHttpRequest,
} from './index.ts'

function ownedRequest(signal?: AbortSignal): GaHttpRequestEvent {
  return {
    sessionID: 'session-lookup-stall',
    kind: 'primary',
    model: { providerID: 'google', id: 'antigravity-gemini-3.8-flash' },
    request: new Request(
      'https://generativelanguage.googleapis.com/v1beta/models/antigravity-gemini-3.8-flash:generateContent',
      {
        method: 'POST',
        headers: { 'x-goog-api-key': placeholderSecret('google') },
        body: '{"contents":[{"role":"user","parts":[{"text":"hello"}]}]}',
        ...(signal ? { signal } : {}),
      },
    ),
  }
}

function stalledLookup() {
  const parentSession = mock(
    (_sessionID: string, _signal: AbortSignal) =>
      new Promise<string | null>(() => {}),
  )
  const bridge = {
    rewrite: mock((request: Request, _job: GaBridgeJob) => request),
  }
  return {
    bridge,
    ownership: new GaRequestOwnership(),
    isRegisteredModel: () => true,
    env: {},
    parentSession,
  }
}

it('rewrites an owned generation request when the parent session lookup stalls', async () => {
  const lookup = stalledLookup()
  jest.useFakeTimers()
  try {
    const rewriting = rewriteGaHttpRequest(ownedRequest(), lookup)
    expect(lookup.parentSession).toHaveBeenCalledTimes(1)
    const signal = lookup.parentSession.mock.calls[0]?.[1]
    jest.advanceTimersByTime(9_999)
    expect(signal?.aborted).toBe(false)
    expect(lookup.bridge.rewrite).not.toHaveBeenCalled()
    jest.advanceTimersByTime(1)
    for (let i = 0; i < 40; i += 1) await Promise.resolve()
    expect(signal?.aborted).toBe(true)
    expect(lookup.bridge.rewrite).toHaveBeenCalledTimes(1)
    expect(lookup.bridge.rewrite.mock.calls[0]?.[1].parentSessionID).toBeNull()
    await rewriting
  } finally {
    jest.useRealTimers()
  }
})

it('does not rewrite a request cancelled during a stalled parent session lookup', async () => {
  const lookup = stalledLookup()
  const controller = new AbortController()
  const rewriting = rewriteGaHttpRequest(
    ownedRequest(controller.signal),
    lookup,
  )
  const reason = new Error('Request cancelled')
  controller.abort(reason)

  await expect(rewriting).rejects.toBe(reason)
  expect(lookup.parentSession.mock.calls[0]?.[1].reason).toBe(reason)
  expect(lookup.bridge.rewrite).not.toHaveBeenCalled()
})
