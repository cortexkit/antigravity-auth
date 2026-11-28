import { expect, it } from 'bun:test'
import { EngineRefusalError } from '@cortexkit/antigravity-auth-core/engine'
import { createRequestExecutor } from './request-executor'
import {
  CHAT_INIT,
  disposePools,
  harness,
  routedTime,
  STREAM_URL,
} from './request-services-harness.test'

const malformedOutput = () =>
  new Response(
    'data: {"response":{"candidates":[{"finishReason":"MALFORMED_FUNCTION_CALL"}]}}\n\n',
    { headers: { 'content-type': 'text/event-stream' } },
  )

it('preserves the slowdown refusal on the one invalid-output resend', async () => {
  const clock = routedTime(1000, 2000)
  const h = harness({
    respond: async (_, index) =>
      index === 0
        ? malformedOutput()
        : Response.json(
            {
              error: {
                code: 429,
                status: 'RESOURCE_EXHAUSTED',
                details: [
                  {
                    '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
                    reason: 'RATE_LIMIT_EXCEEDED',
                  },
                  {
                    '@type': 'type.googleapis.com/google.rpc.RetryInfo',
                    retryDelay: '2s',
                  },
                ],
              },
            },
            { status: 429 },
          ),
  })
  const executor = createRequestExecutor(h.deps)
  try {
    const response = await executor.execute(STREAM_URL, CHAT_INIT())
    const refusal = await response.text().catch((error: unknown) => error)
    expect(h.calls).toHaveLength(2)
    expect(refusal).toBeInstanceOf(EngineRefusalError)
    expect(refusal).toMatchObject({
      id: 'rate_limit_exceeded',
      message:
        'Antigravity asked to slow down. Wait before sending another request.',
    })
  } finally {
    clock.restore()
    await executor.dispose()
    await disposePools()
  }
})

it('cancelling the published response aborts the executor before it resends', async () => {
  const reachedResend = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let payloads = 0
  const h = harness({ respond: async () => malformedOutput() })
  const executor = createRequestExecutor(h.deps)
  try {
    const response = await executor.execute(STREAM_URL, CHAT_INIT(), {
      async onPayload() {
        if (++payloads === 2) {
          reachedResend.resolve()
          await release.promise
        }
      },
    })
    const reader = response.body!.getReader()
    const reading = reader.read()
    expect(
      await Promise.race([
        reachedResend.promise.then(() => 'resend pending'),
        reading.then(() => 'read ended'),
      ]),
    ).toBe('resend pending')

    await reader.cancel()
    expect(h.calls[0]?.options?.signal?.aborted).toBe(true)
    release.resolve()
    expect((await reading).done).toBe(true)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(h.calls).toHaveLength(1)
  } finally {
    release.resolve()
    await executor.dispose()
    await disposePools()
  }
})
