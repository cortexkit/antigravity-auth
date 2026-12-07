import { expect, it } from 'bun:test'
import { AgyResponseIdleTimeoutError } from '../../agy-transport.ts'
import { enforceStreamRefusals } from './refusal-stream.ts'

const encoder = new TextEncoder()
const decoder = new TextDecoder()
const partialText =
  'data: {"response":{"candidates":[{"content":{"parts":[{"text":"partial reply"}]}}]}}\n\n'
const stop = 'data: {"response":{"candidates":[{"finishReason":"STOP"}]}}\n\n'

it('refuses a named SSE error before STOP after forwarding text', async () => {
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of [
        partialText,
        'event: error\r\ndata: {}\r\n\r\n',
        stop,
      ])
        controller.enqueue(encoder.encode(frame))
      controller.close()
    },
  })
  const reader = enforceStreamRefusals(source, { log: () => {} }).getReader()

  const first = await reader.read()
  expect(first.done).toBe(false)
  expect(decoder.decode(first.value)).toBe(partialText)
  await expect(reader.read()).rejects.toMatchObject({ id: 'embedded_error' })
})

it('forwards STOP text before waiting for trailing usage and does not repeat it', async () => {
  const waiting = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  const source = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        controller.enqueue(
          encoder.encode(
            'data: {"response":{"candidates":[{"index":0,"content":{"parts":[{"text":"Four."}]},"finishReason":"STOP"}]}}\n\n',
          ),
        )
      },
      async pull(controller) {
        waiting.resolve()
        await gate.promise
        controller.enqueue(
          encoder.encode(
            'data: {"response":{"usageMetadata":{"totalTokenCount":8}}}\n\n',
          ),
        )
        controller.close()
      },
    },
    { highWaterMark: 0 },
  )
  const reader = enforceStreamRefusals(source, { log: () => {} }).getReader()

  try {
    const first = await Promise.race([
      reader.read().then(({ value }) => decoder.decode(value)),
      waiting.promise.then(() => 'trailing usage read is pending'),
    ])
    expect(first).toContain('"text":"Four."')
    expect(first).not.toContain('finishReason')
    gate.resolve()
    const terminal = decoder.decode((await reader.read()).value)
    expect(JSON.parse(terminal.slice(5))).toEqual({
      response: {
        candidates: [{ index: 0, finishReason: 'STOP' }],
        usageMetadata: { totalTokenCount: 8 },
      },
    })
    expect((await reader.read()).done).toBe(true)
  } finally {
    gate.resolve()
    await reader.cancel().catch(() => {})
  }
})

it('reports an incomplete reply instead of a deadline when the stream stalls after text', async () => {
  const source = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        controller.enqueue(encoder.encode(partialText))
      },
      pull(controller) {
        controller.error(new AgyResponseIdleTimeoutError('test body stall'))
      },
    },
    { highWaterMark: 0 },
  )
  const reader = enforceStreamRefusals(source, { log: () => {} }).getReader()

  const first = await reader.read()
  expect(first.done).toBe(false)
  expect(decoder.decode(first.value)).toBe(partialText)
  await expect(reader.read()).rejects.toMatchObject({ id: 'incomplete' })
})

it('keeps a thinking-only STOP when a caller allows an empty reply', async () => {
  const source = new Response(
    'data: {"candidates":[{"content":{"parts":[{"thought":true,"text":"Thinking."}]},"finishReason":"STOP"}]}\n\n',
  )
  const body = enforceStreamRefusals(source.body!, {
    log: () => {},
    allowEmpty: true,
    resendThinkingOnly: true,
  })
  const text = await new Response(body).text()
  expect(text).toContain('Thinking.')
  expect(text).toContain('"finishReason":"STOP"')
})
