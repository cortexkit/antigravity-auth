import { expect, it } from 'bun:test'
import {
  EngineRefusalError,
  InvalidOutputResendFailure,
} from '@cortexkit/antigravity-auth-core/engine'
import { createRequestExecutor } from './request-executor'
import {
  CHAT_INIT,
  disposePools,
  harness,
  modelUrl,
} from './request-services-harness.test'

const instruction = {
  text: 'Your previous attempt did not produce a final answer or a tool call. Continue with a final answer for the user or the next tool call.',
}
const emptyMessage = 'Antigravity finished without any reply text.'
const neon = modelUrl('gemini-4-neon')
const claude = modelUrl('claude-sonnet-5-5-low')
const user = { role: 'user', parts: [{ text: 'Look up the value.' }] }
const toolResult = {
  role: 'user',
  parts: [{ functionResponse: { name: 'lookup', response: { value: 4 } } }],
}
const toolCall = (signed: boolean) => ({
  role: 'model',
  parts: [
    {
      functionCall: { name: 'lookup', args: {} },
      ...(signed ? { thoughtSignature: 'test-signature-'.repeat(10) } : {}),
    },
  ],
})

function frame(parts: object[], finishReason?: string) {
  return `data: ${JSON.stringify({ response: { candidates: [{ content: { role: 'model', parts }, finishReason }] } })}\n\n`
}
function stream(...frames: string[]) {
  return new Response(frames.join(''), {
    headers: { 'content-type': 'text/event-stream' },
  })
}
const thought = frame([{ thought: true, text: 'First thought.' }])
const stop = frame([], 'STOP')
const invalid = frame([], 'MALFORMED_FUNCTION_CALL')

for (const { name, contents, role, part, separate } of [
  {
    name: 'normal user turn',
    contents: [user],
    role: 'user',
    part: user.parts[0],
    separate: false,
  },
  {
    name: 'plugin [Continue] turn',
    contents: [user, { role: 'model', parts: [{ text: 'Earlier answer.' }] }],
    role: 'user',
    part: { text: '[Continue]' },
    separate: false,
  },
  ...[false, true].map((signed) => ({
    name: `${signed ? 'model' : 'user'} function-response turn`,
    contents: [user, toolCall(signed), toolResult],
    role: signed ? 'model' : 'user',
    part: toolResult.parts[0],
    separate: true,
  })),
]) {
  it(`resends a thinking-only STOP with the instruction after the ${name}`, async () => {
    const h = harness({
      respond: async (_, attempt) =>
        attempt === 0
          ? stream(thought, stop)
          : stream(frame([{ text: 'Recovered answer.' }], 'STOP')),
    })
    const executor = createRequestExecutor(h.deps)
    try {
      const response = await executor.execute(neon, {
        ...CHAT_INIT(),
        body: JSON.stringify({ contents }),
      })
      const text = await response.text()
      expect(h.calls).toHaveLength(2)
      const parts = text
        .split('\n')
        .filter((line) => line.startsWith('data: '))
        .flatMap(
          (line) =>
            JSON.parse(line.slice(6)).candidates[0]?.content?.parts ?? [],
        )
      expect(
        parts.filter((part) => part.thought).map((part) => part.text),
      ).toEqual(['First thought.'])
      expect(
        parts.filter((part) => !part.thought).map((part) => part.text),
      ).toEqual(['Recovered answer.'])

      const first = String(h.calls[0]?.init?.body)
      const retry = String(h.calls[1]?.init?.body)
      const firstContents = JSON.parse(first).request.contents
      expect(firstContents.at(-1)).toMatchObject({ role, parts: [part] })
      const retryEnvelope = JSON.parse(retry)
      const retryContents = retryEnvelope.request.contents
      expect(retryContents).toHaveLength(
        firstContents.length + (separate ? 1 : 0),
      )
      const last = retryContents.at(-1)
      expect(last.role).toBe('user')
      expect(last.parts.at(-1)).toEqual(instruction)
      const suffix = separate
        ? `,${JSON.stringify({ role: 'user', parts: [instruction] })}`
        : `,${JSON.stringify(instruction)}`
      expect(retry).toContain(suffix)
      expect(retry.replace(suffix, '')).toBe(first)
    } finally {
      await executor.dispose()
      await disposePools()
    }
  })
}

for (const { name, url, attempts, errorType } of [
  {
    name: 'makes a second thinking-only STOP final',
    url: neon,
    attempts: [
      [thought, stop],
      [thought, stop],
    ],
    errorType: InvalidOutputResendFailure,
  },
  {
    name: 'does not resend a STOP with no parts',
    url: neon,
    attempts: [[stop]],
    errorType: EngineRefusalError,
  },
  {
    name: 'does not resend a thinking-only STOP after an invalid-output resend',
    url: neon,
    attempts: [[invalid], [thought, stop]],
    errorType: InvalidOutputResendFailure,
  },
  {
    name: 'keeps the empty refusal for a Claude thinking-only STOP',
    url: claude,
    attempts: [[thought, stop]],
    errorType: EngineRefusalError,
  },
]) {
  it(name, async () => {
    const h = harness({
      respond: async (_, attempt) => stream(...(attempts[attempt] ?? [stop])),
    })
    const executor = createRequestExecutor(h.deps)
    try {
      const response = await executor.execute(url, CHAT_INIT())
      const refusal = await response.text().catch((error: unknown) => error)
      expect(h.calls).toHaveLength(attempts.length)
      expect(refusal).toBeInstanceOf(errorType)
      expect(refusal).toMatchObject({ id: 'empty', message: emptyMessage })
      if (attempts[0]?.[0] === invalid)
        expect(h.calls[1]?.init?.body).toBe(h.calls[0]?.init?.body)
    } finally {
      await executor.dispose()
      await disposePools()
    }
  })
}
