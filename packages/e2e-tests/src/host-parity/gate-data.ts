import { Buffer } from 'node:buffer'
import type { Conversation, Custody, Subject } from './cases.ts'
import { excepts } from './exceptions.ts'
import { bodyOf, credential, type Wire } from './fixtures.ts'
import type { Observation } from './runner.ts'
import { expectedScenarioNotices, type Scenario } from './scenarios.ts'

export const baseCommit = 'b845e1a9bdf76a94f9c8869eaa43376032ba8e21'
export const caseKey = (id: string, subject: Subject, custody: Custody) =>
  JSON.stringify([id, subject, custody])
export const fieldKey = (caseKey: string, field: string) =>
  JSON.stringify([...JSON.parse(caseKey), field])

export type Captured = {
  sourceCommit: string
  host: { package: string; version: string }
  unrepresentable?: true
  wire?: Wire[]
  replaySignatures?: string[][]
}

export function replaySignatures(turns: Observation['turns']) {
  return turns.map(({ signatures }) =>
    signatures
      .filter(({ channel }) => channel === 'text')
      .map(({ value }) => value),
  )
}

export type Fields = Record<string, unknown>
export type OutcomeOracle = { record: Fields; piHooks: unknown }
export const outcomeKey = (id: string, custody: Custody) =>
  JSON.stringify([id, custody])
export type KnownFailure = readonly [
  field: string,
  observedSha: string,
  ledger?: string,
]

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (typeof value !== 'object' || value === null) return value
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => [key, canonical(item)]),
  )
}

export function digest(value: unknown): string {
  return Bun.SHA256.hash(JSON.stringify(canonical(value)) ?? 'undefined', 'hex')
}

function reportObject(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Expected a report object')
  return value as Record<string, unknown>
}

// Bridge jobs and file locks can consume UUIDs before the engine reports. The
// wire contract is a fresh billing ID and a fresh ID shared by each wait pair.
function canonicalReportIds(value: unknown) {
  if (!Array.isArray(value)) throw new Error('Expected a report trace')
  const seen = new Map<string, number>()
  const activeWaits = new Map<string, unknown>()
  function readId(id: unknown, field: string): string {
    if (
      typeof id !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        id,
      )
    )
      throw new Error(`Malformed report ${field}`)
    return id.toLowerCase()
  }
  function firstUse(id: string, field: string): number {
    if (seen.has(id)) throw new Error(`Reused report ${field}`)
    const ordinal = seen.size + 1
    seen.set(id, ordinal)
    return ordinal
  }
  const trace = value.map((entry: unknown) => {
    const envelope = reportObject(entry)
    if ('condition' in envelope && !('report' in envelope)) return entry
    const report = reportObject(envelope.report)
    if (report.kind === 'billing') {
      const id = readId(report.attempt_id, 'attempt_id')
      return {
        ...envelope,
        report: { ...report, attempt_id: firstUse(id, 'attempt_id') },
      }
    }
    if (report.kind !== 'wait') return entry
    const id = readId(report.wait_id, 'wait_id')
    if (report.phase === 'start') {
      firstUse(id, 'wait_id')
      activeWaits.set(id, envelope.sessionId)
    } else if (
      report.phase !== 'end' ||
      !activeWaits.has(id) ||
      activeWaits.get(id) !== envelope.sessionId
    ) {
      throw new Error('Unpaired report wait end')
    } else {
      activeWaits.delete(id)
    }
    return { ...envelope, report: { ...report, wait_id: seen.get(id) } }
  })
  if (activeWaits.size > 0) throw new Error('Unpaired report wait start')
  return trace
}

const ledger =
  /^(?:request-wire:D(?:[1-9]|1[01])|response-errors:D(?:[1-9]|1[0-3])|accounts-features:D[1-9])$/
export const isLedgerRow = (value: unknown): value is string =>
  typeof value === 'string' && ledger.test(value)

export function caseLedger(input: Conversation): string | undefined {
  if (
    input.id.startsWith('Claude tool reply') ||
    input.id.startsWith('empty and whitespace')
  )
    return 'request-wire:D4'
  if (
    input.id.includes('tool loop') ||
    input.id === 'parallel calls' ||
    input.id === 'unsigned call'
  )
    return 'request-wire:D1'
  if (
    input.id.includes('thinking on') ||
    input.id.includes('thinking off') ||
    input.id.includes(' → ')
  )
    return 'request-wire:D2'
  if (input.id.includes('union types')) return 'request-wire:D3'
  if (input.id.includes('budgets')) return 'request-wire:D5'
  if (input.id.includes('sessions') || input.id.includes('session id'))
    return 'request-wire:D6'
  if (input.id.includes('tool-result image')) return 'request-wire:D8'
  if (input.id.includes('thinking key')) return 'request-wire:D9'
  if (input.id.endsWith('xhigh')) return 'accounts-features:D1'
  if (input.id === 'plain chat' || input.id === 'user image')
    return 'request-wire:D11'
  return undefined
}

const inner = (wire: Wire) =>
  bodyOf(wire).request as {
    labels?: { cascade_id?: string; trajectory_id?: string }
    contents?: {
      parts?: { functionCall?: { args?: Record<string, unknown> } }[]
    }[]
    systemInstruction?: { parts?: unknown[] }
    tools?: { functionDeclarations?: { description?: string }[] }[]
    generationConfig?: { thinkingConfig?: { thinkingLevel?: unknown } }
  }

type WirePart = Record<string, unknown> & {
  functionCall?: Record<string, unknown>
  functionResponse?: {
    id?: string
    response?: { content?: string }
    parts?: WirePart[]
  }
}
type WireContent = { role: string; parts: WirePart[] }
const contentsOf = (body: Record<string, unknown>) =>
  (body.request as { contents?: WireContent[] })?.contents

function limitedBodies(
  wire: Wire[],
  input: Conversation,
  { host, reference }: { host: Subject; reference?: boolean },
) {
  const lacksToolIds = excepts(input.id, host, 'wire.toolIds')
  const lacksEmptySignature = excepts(input.id, host, 'wire.emptyTextSignature')
  const lacksAttachmentLayout = excepts(
    input.id,
    host,
    'wire.toolResultAttachmentLayout',
  )
  if (!lacksToolIds && !lacksEmptySignature && !lacksAttachmentLayout) return
  return wire.map((item) => {
    const body = bodyOf(item)
    for (const content of contentsOf(body) ?? []) {
      content.parts = content.parts.flatMap((part) => {
        const result = part.functionResponse
        if (lacksToolIds) {
          if (part.functionCall) delete part.functionCall.id
          if (result) delete result.id
        }
        if (
          reference &&
          lacksEmptySignature &&
          part.text === '' &&
          part.thoughtSignature
        ) {
          delete part.thoughtSignature
          part.text = '.'
        }
        if (reference && lacksAttachmentLayout && result?.parts?.length) {
          // Reconstruct only the legacy SDK's layout in the reference. The
          // observed request must still carry the same image bytes and text.
          content.role = 'user'
          const images = result.parts
          delete result.parts
          return [
            ...(result.response?.content === '' ? [] : [part]),
            ...images.flatMap((image) => [
              image,
              {
                text: 'Tool executed successfully and returned this image as a response',
              },
            ]),
          ]
        }
        return [part]
      })
    }
    return body
  })
}

function headersForDifferentPayloadLengths({ headers, bodyBase64 }: Wire) {
  const expected = String(Buffer.from(bodyBase64, 'base64').length)
  const lengths = headers.filter(([key]) => key === 'Content-Length')
  if (lengths.length !== 1 || lengths[0]?.[1] !== expected)
    throw new Error('Content-Length must match the captured request body bytes')
  return headers.map(([key, value]) => [
    key,
    key === 'Content-Length' ? '<verified body length>' : value,
  ])
}

/**
 * The request fields compared across hosts.
 *
 * - Claude tool-reply cases compare the conversation turns (including the
 *   continuation), system instruction parts, and function descriptions across
 *   raw and wrapped inputs.
 * - Gemini text-reply replay cases compare the parsed body without the
 *   signature on replayed text parts. OpenCode 1's ai library drops that
 *   signature (see exceptions.ts), so its frozen capture can't be the
 *   reference for it. The gate checks the signature separately against
 *   OpenCode 2 as `replay.textSignature`.
 * - For those cases only, check Content-Length against each actual body size
 *   instead of requiring different bodies to declare the same length.
 */
export function wireFields(
  wire: Wire[],
  input?: Conversation,
  limits?: { host: Subject; reference?: boolean; sameHostWire?: Wire[] },
): Fields {
  const caseId = input?.id
  // The same-host byte check remains in force even for a cited SDK loss.
  const bodies =
    input && limits ? limitedBodies(wire, input, limits) : undefined
  if (caseId?.startsWith('Claude tool reply ending the history'))
    return {
      'wire.target': wire.map(({ target }) => target),
      'wire.headers': wire.map(headersForDifferentPayloadLengths),
      'wire.contents': bodies
        ? bodies.map((body) => contentsOf(body) ?? null)
        : wire.map((w) => inner(w).contents ?? null),
      'wire.systemParts': wire.map(
        (w) => inner(w).systemInstruction?.parts ?? null,
      ),
      'wire.toolDescriptions': wire.map(
        (w) =>
          inner(w).tools?.flatMap(
            ({ functionDeclarations }) =>
              functionDeclarations?.map(({ description }) => description) ?? [],
          ) ?? [],
      ),
    }
  if (input?.replayText)
    return {
      'wire.target': wire.map(({ target }) => target),
      'wire.headers': wire.map(headersForDifferentPayloadLengths),
      'wire.bodyWithoutTextSignature': (bodies ?? wire.map(bodyOf)).map(
        (body) => {
          for (const content of contentsOf(body) ?? [])
            for (const part of content.parts ?? [])
              if (typeof part.text === 'string' && !part.functionCall)
                delete part.thoughtSignature
          return body
        },
      ),
    }
  const headers = wire.map((item, index) => {
    // For cases where OpenCode 1's bundled Google library drops tool ids or
    // signatures, or lays out attachments differently (the host limits this
    // corpus records), the body differs from the reference, so its length can't
    // match. Use the exact length from the projected same-host capture instead.
    const sameHost = bodies && limits?.reference && limits.sameHostWire?.[index]
    if (!sameHost) return item.headers
    const length = sameHost.headers.find(([key]) => key === 'Content-Length')
    if (!length) throw new Error('Same-host capture is missing Content-Length')
    return item.headers.map(([key, value]) =>
      key === 'Content-Length' ? length : [key, value],
    )
  })
  return {
    'wire.target': wire.map(({ target }) => target),
    'wire.headers': headers,
    'wire.body': bodies ?? wire.map(({ bodyBase64 }) => bodyBase64),
  }
}

export function wireSemantics(
  input: Conversation,
  wire: Wire[],
): { actual: Fields; expected: Fields } {
  const actual: Fields = {}
  const expected: Fields = {}
  if (input.id.startsWith('two ')) {
    const labels = wire.map((w) => inner(w).labels)
    actual['wire.freshScope'] =
      labels.length === 2 &&
      labels.every((value) => value?.cascade_id && value.trajectory_id)
        ? labels[0]?.cascade_id !== labels[1]?.cascade_id &&
          labels[0]?.trajectory_id !== labels[1]?.trajectory_id
        : null
    expected['wire.freshScope'] = input.sessions.every(
      (session) => session === undefined,
    )
  }
  if (input.id.includes('thinking key')) {
    actual['wire.toolArguments'] = wire.flatMap(
      (w) =>
        inner(w).contents?.flatMap(({ parts }) =>
          (parts ?? []).flatMap(({ functionCall }) =>
            functionCall ? [functionCall.args] : [],
          ),
        ) ?? [],
    )
    expected['wire.toolArguments'] = [{ thinking: { effort: 'short' } }]
  }
  if (input.id.endsWith('xhigh')) {
    actual['wire.thinkingLevel'] = wire.map(
      (w) => inner(w).generationConfig?.thinkingConfig?.thinkingLevel,
    )
    expected['wire.thinkingLevel'] = [100]
  }
  return { actual, expected }
}

export function outcomeFields(result: Observation, scenarioId: string): Fields {
  return {
    physicalSends: result.physicalSends,
    delays: result.delays,
    aborts: result.aborts,
    cancellations: result.cancellations,
    reports: result.reports,
    text: result.turns.map(({ text }) => text),
    thinking: result.turns.map(({ thinking }) => thinking),
    signatures: result.turns.map(({ signatures }) => signatures),
    calls: result.turns.map(({ calls }) => calls),
    usage: result.turns.map(
      ({ usage }) =>
        usage ?? { input: 0, output: 0, cacheRead: 0, reasoning: 0, total: 0 },
    ),
    terminal: result.turns.map(({ terminal }) => terminal),
    notices: result.notices,
    ...(scenarioId === 'unlisted finish code'
      ? {
          finishCode: result.turns.map(({ errors }) => {
            if (
              errors.some((message) => message.includes('PRIVATE_FIXTURE_CODE'))
            )
              return 'PRIVATE_FIXTURE_CODE'
            return errors.some((message) => /\bunknown\b/i.test(message))
              ? 'unknown'
              : null
          }),
        }
      : {}),
    compaction: result.turns.some(({ compaction }) => compaction),
    hooks: result.hooks.map((item) => {
      const hook = item as {
        payload?: unknown
        response?: { status: number; headers?: Record<string, string> }
      }
      if ('payload' in hook) {
        const clean =
          typeof hook.payload === 'object' &&
          hook.payload !== null &&
          'contents' in hook.payload &&
          !JSON.stringify(hook.payload).includes(credential.accessToken) &&
          !JSON.stringify(hook.payload).includes(credential.projectId) &&
          !('project' in hook.payload || 'requestId' in hook.payload)
        return {
          payload: clean ? digest(hook.payload) : 'invalid inner request',
        }
      }
      return {
        response: hook.response?.status,
        headers: hook.response?.headers,
      }
    }),
  }
}

export function expectedOutcome(
  scenario: Scenario,
  baseline: Observation,
  subject: Subject,
): Fields {
  const record = outcomeFields(baseline, scenario.input.id)
  const expected = scenario.expected
  const tool = expected.tool
  const sends =
    baseline.physicalSends.length === expected.sends
      ? baseline.physicalSends
      : Array.from(
          { length: expected.sends },
          (_, i) => baseline.physicalSends[i] ?? baseline.physicalSends[0],
        )
  return {
    ...record,
    physicalSends: sends,
    delays: expected.delays,
    terminal: expected.terminal,
    notices: expectedScenarioNotices(scenario, subject) ?? record.notices,
    ...(scenario.input.id === 'unlisted finish code'
      ? { finishCode: ['unknown'] }
      : {}),
    text: expected.text,
    thinking: expected.thinking ?? expected.text.map(() => ''),
    compaction: expected.compaction ?? false,
    ...(tool
      ? {
          calls: [
            [
              {
                name: tool,
                input: { key: 'value' },
                signature: 'response-thought-signature-'.repeat(6),
              },
            ],
          ],
        }
      : {}),
    ...(expected.usage ? { usage: [expected.usage] } : {}),
    hooks: subject.startsWith('pi')
      ? sends.flatMap((_, i) => {
          const reply =
            scenario.replies[Math.min(i, scenario.replies.length - 1)]
          return [
            {
              payload: baseline.wire[i]
                ? digest(bodyOf(baseline.wire[i]).request)
                : 'inner retry request',
            },
            ...(reply?.transportError || reply?.stall === 'before-headers'
              ? []
              : [
                  {
                    response: reply?.status ?? 200,
                    headers: {
                      'content-type': 'text/event-stream',
                      ...reply?.headers,
                      ...(reply?.stall
                        ? {}
                        : {
                            'content-length': String(
                              Buffer.byteLength(reply?.body ?? ''),
                            ),
                          }),
                    },
                  },
                ]),
          ]
        })
      : [],
  }
}

export function compareFields({
  key,
  actual,
  expected,
  known,
  mismatches,
  ledger,
}: {
  key: string
  actual: Fields
  expected: Fields
  known: Map<string, KnownFailure>
  mismatches: string[]
  ledger?: string
}) {
  for (const [field, value] of Object.entries(expected)) {
    const name = fieldKey(key, field)
    const knownFailure = known.get(name)
    known.delete(name)
    const observed = digest(actual[field])
    const equal =
      field === 'reports'
        ? digest(canonicalReportIds(actual[field])) ===
          digest(canonicalReportIds(value))
        : observed === digest(value)
    if (equal) {
      if (knownFailure)
        mismatches.push(`${name} passes now: remove the known failure`)
    } else if (
      !knownFailure ||
      knownFailure[1] !== observed ||
      (ledger !== undefined && knownFailure[2] !== ledger)
    ) {
      mismatches.push(
        `${name}: expected ${JSON.stringify(value)?.slice(0, 180)}, observed ${JSON.stringify(actual[field])?.slice(0, 180)} [${observed}]`,
      )
    }
  }
}
