import { expect } from 'bun:test'
import { fnv1a64Signed } from '../../packages/core/src/agy-request-metadata.ts'
import capture from './identity-projection.json'

export const captures = capture.runs
export const signature = 's'.repeat(64)
export const toolNames = Array.from(
  { length: capture.tools_shape[0]!.declarations },
  (_, index) => `fixture_tool_${index}`,
)

export function assertUserAgent(value: string | null): void {
  const platform = process.platform === 'win32' ? 'windows' : process.platform
  const arch = process.arch === 'x64' ? 'amd64' : process.arch
  expect(value).toBe(
    capture.user_agent
      .replace('os_type=darwin', `os_type=${platform}`)
      .replace('arch=arm64', `arch=${arch}`),
  )
}

export function assertIdentity(
  envelope: any,
  run: (typeof captures)[keyof typeof captures],
  requestIndex: number,
  previous?: any,
): void {
  const request = envelope.request
  const continued = requestIndex === 2
  // The synthetic second user turn extends the tool loop to five contents.
  const contentsCount = continued ? 5 : run.roles.length
  const [kind, cascade, timestamp, trajectory, steps] =
    envelope.requestId.split('/')
  expect([kind, cascade, timestamp, trajectory, steps]).toEqual([
    'agent',
    expect.stringMatching(/^[\da-f-]{36}$/),
    expect.stringMatching(/^\d+$/),
    expect.stringMatching(/^[\da-f-]{36}$/),
    String(contentsCount),
  ])
  if (previous) {
    expect(cascade).toBe(previous.request.labels.cascade_id)
    expect(trajectory).toBe(previous.request.labels.trajectory_id)
    expect(request.sessionId).toBe(previous.request.sessionId)
  }
  const claude = run.model.startsWith('claude-')
  const usedClaude = String(claude)
  expect(Object.keys(envelope)).toEqual(capture.envelope_keys)
  expect(Object.keys(request)).toEqual(capture.request_keys)
  expect(envelope.userAgent).toBe(capture.envelope_user_agent)
  expect(envelope.requestType).toBe(capture.request_type)
  expect(request.contents).toHaveLength(contentsCount)
  expect(request.labels).toEqual({
    cascade_id: cascade,
    ...(continued
      ? { last_execution_id: expect.stringMatching(/^[\da-f-]{36}$/) }
      : {}),
    last_step_index: String(contentsCount - 1),
    model_enum: run.model_enum,
    request_id: `${trajectory}-${requestIndex}`,
    root_cascade_id: cascade,
    trajectory_id: trajectory,
    trajectory_source: capture.trajectory_source,
    used_claude: usedClaude,
    used_claude_conservative: usedClaude,
    used_non_gemini_model: usedClaude,
  })
  expect(Object.keys(request.labels)).toEqual(
    continued ? capture.continued_label_keys : capture.label_keys,
  )
  expect(request.sessionId).toBe(fnv1a64Signed(cascade))
  expect(request).not.toHaveProperty('toolConfig')
  expect(request.generationConfig).toEqual(run.generation_config)
  expect(Object.keys(request.systemInstruction)).toEqual(
    capture.system_instruction.keys,
  )
  expect(request.systemInstruction.role).toBe(capture.system_instruction.role)
  expect(
    request.tools.map((tool: any) => ({
      keys: Object.keys(tool),
      declarations: tool.functionDeclarations.length,
      declaration_keys: Object.keys(tool.functionDeclarations[0]),
    })),
  ).toEqual(capture.tools_shape)
  for (const [index, declaration] of request.tools[0].functionDeclarations.entries()) {
    expect(Object.keys(declaration)).toEqual(capture.tools_shape[0]!.declaration_keys)
    expect(declaration.name).toBe(toolNames[index]!)
  }
  if (!continued) {
    expect(request.contents.map((content: any) => content.role)).toEqual(
      run.roles,
    )
    const callKeys = claude ? ['functionCall'] : ['functionCall', 'thoughtSignature']
    expect(
      request.contents.map((content: any) =>
        content.parts.map((part: any) => Object.keys(part)),
      ),
    ).toEqual(
      requestIndex === 0
        ? [[['text']]]
        : [[['text']], [callKeys], [['functionResponse']]],
    )
  }
}
