import { expect, it } from 'bun:test'
import { forwardInvalidOutputResend } from './invalid-output-resend.ts'
import { enforceStreamRefusals } from './refusal-stream.ts'

it('cancelling the body stops a pending invalid-output resend before it sends', async () => {
  const reached = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  const finished = Promise.withResolvers<void>()
  let sends = 0
  const frame = { candidates: [{ finishReason: 'MALFORMED_FUNCTION_CALL' }] }
  const upstream = new Response(`data: ${JSON.stringify(frame)}\n\n`)
  const first = new Response(
    enforceStreamRefusals(upstream.body!, { log: () => {} }),
  )
  const response = forwardInvalidOutputResend(
    first,
    async (signal?: AbortSignal) => {
      reached.resolve()
      try {
        await gate.promise
        signal?.throwIfAborted()
        sends++
        return new Response('Recovered reply.')
      } finally {
        finished.resolve()
      }
    },
  )
  const reader = response.body!.getReader()
  const read = reader.read()

  try {
    expect(
      await Promise.race([
        reached.promise.then(() => 'resend pending'),
        read.then(() => 'read ended'),
      ]),
    ).toBe('resend pending')
    const cancel = reader.cancel()
    await read
    gate.resolve()
    await Promise.all([cancel, finished.promise])
    expect(sends).toBe(0)
  } finally {
    gate.resolve()
  }
})
