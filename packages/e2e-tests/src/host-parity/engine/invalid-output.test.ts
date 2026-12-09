import { expect, test } from 'bun:test'
import { ENGINE_REFUSALS } from '@cortexkit/antigravity-auth-core/engine'
import { type Custody, conversation, type Subject } from '../cases.ts'
import { bodyOf, candidate, type Reply, sse } from '../fixtures.ts'
import { runConversation } from '../runner.ts'
import { openCode1WouldRetry } from './vendor/opencode1-retry.ts'
import { isRetryableAssistantError as pi152WouldRetry } from './vendor/pi-1.5.2-retry.ts'
import { isRetryableAssistantError as pi160WouldRetry } from './vendor/pi-1.6.0-retry.ts'
import { isRetryableAssistantError as pi170WouldRetry } from './vendor/pi-1.7.0-retry.ts'
import { isRetryableAssistantError as pi180WouldRetry } from './vendor/pi-1.8.0-retry.ts'
import { isRetryableAssistantError as pi190WouldRetry } from './vendor/pi-1.9.0-retry.ts'

const invalid = candidate([{ text: '' }], 'MALFORMED_FUNCTION_CALL')
const secondText = candidate([{ text: 'Recovered reply.' }], 'STOP')
const rejected = 'failure:stopped_by_google'
const instruction =
  'Your previous attempt did not produce a final answer or a tool call. Continue with a final answer for the user or the next tool call.'

test('the thinking-only resend instruction cannot induce a host resend', () => {
  expect(instruction).not.toMatch(
    /too_many_requests|exhausted|unavailable|429|5\d\d/i,
  )
  expect(openCode1WouldRetry({ message: instruction })).toBe(false)
  const pi = { stopReason: 'error', errorMessage: instruction }
  for (const wouldRetry of [
    pi152WouldRetry,
    pi160WouldRetry,
    pi170WouldRetry,
    pi180WouldRetry,
    pi190WouldRetry,
  ]) {
    expect(wouldRetry(pi)).toBe(false)
  }
})

for (const subject of ['opencode1', 'opencode2', 'pi'] satisfies Subject[]) {
  test(`${subject} treats an unstructured 403 on the invalid-output resend as final`, async () => {
    const result = await runConversation({
      subject,
      custody: 'local',
      input: conversation('invalid-output finish'),
      reply: (_, index) =>
        index === 0
          ? { body: sse(invalid) }
          : {
              status: 403,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                error: { code: 403, message: 'Verify your account.' },
              }),
            },
    })
    expect(result.physicalSends).toHaveLength(2)
    expect(result.turns[0]?.terminal).toEqual(['failure:upstream_http'])
    expect(result.turns[0]?.errors).toEqual([
      'Google refused the Antigravity request. Check the plugin log for details.',
    ])
  })
}

const cases = [
  {
    name: 'resends a malformed tool call and publishes the new reply once',
    replies: [{ body: sse(invalid) }, { body: sse(secondText) }],
    terminal: 'stop',
    text: 'Recovered reply.',
  },
  {
    name: 'surfaces the second invalid finish and does not send a third time',
    replies: [
      { body: sse(invalid) },
      { body: sse(candidate([], 'UNEXPECTED_TOOL_CALL')) },
    ],
    terminal: rejected,
    code: 'UNEXPECTED_TOOL_CALL',
  },
  {
    name: 'preserves visible text and does not resend a malformed response',
    replies: [
      {
        body: sse(
          candidate([{ text: 'Partial.' }]),
          candidate([], 'MALFORMED_RESPONSE'),
        ),
      },
    ],
    terminal: rejected,
    code: 'MALFORMED_RESPONSE',
    text: 'Partial.',
  },
  {
    name: 'resends after thinking and keeps thinking from both attempts',
    replies: [
      {
        body: sse(
          candidate([{ thought: true, text: 'First thought. ' }]),
          invalid,
        ),
      },
      {
        body: sse(
          candidate([{ thought: true, text: 'Second thought.' }]),
          secondText,
        ),
      },
    ],
    terminal: 'stop',
    thinking: 'First thought. Second thought.',
    text: 'Recovered reply.',
  },
  {
    name: 'resends a thinking-only STOP with one instruction and publishes the answer',
    replies: [
      {
        body: sse(
          candidate([{ thought: true, text: 'First thought. ' }]),
          candidate([], 'STOP'),
        ),
      },
      {
        body: sse(
          candidate([{ thought: true, text: 'Second thought.' }]),
          secondText,
        ),
      },
    ],
    terminal: 'stop',
    text: 'Recovered reply.',
    thinking: 'First thought. Second thought.',
    addsInstruction: true,
  },
  {
    name: 'classifies a quota refusal on the resend without a third send',
    replies: [
      { body: sse(invalid) },
      {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': '1' },
        body: JSON.stringify({ error: { status: 'RESOURCE_EXHAUSTED' } }),
      },
    ],
    terminal: 'failure:quota_wait_exhausted',
  },
] satisfies {
  name: string
  replies: Reply[]
  terminal: string
  text?: string
  thinking?: string
  code?: string
  addsInstruction?: boolean
}[]

for (const subject of ['opencode1', 'opencode2', 'pi'] satisfies Subject[]) {
  for (const custody of ['local', 'vault'] satisfies Custody[]) {
    for (const scenario of cases) {
      test(`${subject}/${custody} invalid-output finish: ${scenario.name}`, async () => {
        const result = await runConversation({
          subject,
          custody,
          input: conversation('invalid-output finish'),
          reply: (_, index) =>
            scenario.replies[index] ?? { body: sse(secondText) },
        })
        const turn = result.turns[0]!
        expect(result.physicalSends).toHaveLength(scenario.replies.length)
        if (scenario.replies.length === 2) {
          expect(result.physicalSends[1]).toEqual(result.physicalSends[0])
          if (scenario.addsInstruction) {
            const first = bodyOf(result.wire[0]!)
            const request = first.request as {
              contents: { role: string; parts: object[] }[]
            }
            const last = request.contents.at(-1)!
            expect(last.role).toBe('user')
            last.parts.push({ text: instruction })
            expect(bodyOf(result.wire[1]!)).toEqual(first)
          } else {
            expect(result.wire[1]?.bodyBase64).toBe(result.wire[0]?.bodyBase64)
          }
        }
        if (scenario.terminal === 'failure:quota_wait_exhausted')
          expect(turn.errors).toEqual([
            ENGINE_REFUSALS.quota_wait_exhausted.text,
          ])
        expect(turn.terminal).toEqual([scenario.terminal])
        expect(turn.text).toBe(scenario.text ?? '')
        expect(turn.thinking).toBe(scenario.thinking ?? '')
        if (scenario.code) expect(turn.errors[0]).toContain(scenario.code)
        expect(result.notices).toEqual([])
        if (custody === 'vault') {
          const reports = result.reports.map(
            (entry) =>
              (
                entry as {
                  report: { kind?: string; outcome?: string }
                }
              ).report,
          )
          expect(reports.filter(({ kind }) => kind === 'billing')).toHaveLength(
            scenario.replies.length,
          )
          expect(
            reports.filter(({ outcome }) => outcome === 'served'),
          ).toHaveLength(
            scenario.terminal === 'failure:quota_wait_exhausted'
              ? 1
              : scenario.replies.length,
          )
        }
      })
    }
  }
}
