import { expect, test } from 'bun:test'
import { Buffer } from 'node:buffer'
import projection from '../../../../test-fixtures/agy-cli-1.5.23/identity-projection.json'
import { capturedSessionId } from './agy-identity.ts'
import { models, requestCases, subjects } from './cases.ts'
import { bodyOf } from './fixtures.ts'
import { runConversation } from './runner.ts'

const toolLoop = requestCases.find(({ id }) => id === 'Gemini tool loop')!
const lookup = toolLoop.tools[0]!
const tools = Array.from(
  { length: projection.tools_shape[0]!.declarations },
  (_, i) => ({ ...lookup, name: i === 0 ? lookup.name : `fixture_tool_${i}` }),
)

for (const subject of subjects) {
  for (const claude of [false, true]) {
    const capture = projection.runs[claude ? '087' : '034']
    test(`${subject} sends the agy 1.5.23 identity for ${capture.model}`, async () => {
      const observation = await runConversation({
        subject,
        custody: 'local',
        input: {
          ...toolLoop,
          model: claude ? models.claude : models.neon,
          options: { level: claude ? 'low' : 'high' },
          prompt: 'Answer briefly. Café ☕',
          tools,
          sessions: ['first', 'first', 'fresh'],
          steps: [...toolLoop.steps!, toolLoop.steps![0]!],
        },
      })
      expect(observation.wire).toHaveLength(3)
      const requests = observation.wire.map((wire, i) => {
        const envelope = bodyOf(wire)
        const request = envelope.request as {
          labels: Record<string, string>
          sessionId: string
          systemInstruction: { role: string; parts: unknown[] }
          tools: {
            functionDeclarations: {
              name: string
              parameters: { type: string }
            }[]
          }[]
        }
        const headers = Object.fromEntries(wire.headers)
        expect({
          headerOrder: Object.keys(headers),
          userAgent: headers['User-Agent'],
          contentLength: headers['Content-Length'],
          labelOrder: Object.keys(request.labels),
          source: request.labels.trajectory_source,
          role: request.systemInstruction.role,
          declarations: request.tools.map((group) =>
            group.functionDeclarations.map(({ name, parameters }) => [
              name,
              parameters.type,
            ]),
          ),
          sessionId: request.sessionId,
        }).toEqual({
          headerOrder: projection.header_order,
          userAgent: projection.user_agent.replace(
            'os_type=darwin; arch=arm64',
            'os_type=linux; arch=amd64',
          ),
          contentLength: String(Buffer.from(wire.bodyBase64, 'base64').length),
          labelOrder:
            i === 1 ? projection.continued_label_keys : projection.label_keys,
          source: projection.trajectory_source,
          role: projection.system_instruction.role,
          declarations: [tools.map(({ name }) => [name, 'OBJECT'])],
          sessionId: capturedSessionId(request.labels.cascade_id!),
        })
        expect(envelope.model).toBe(capture.model)
        return request
      })
      const [first, continued, fresh] = requests
      expect(first!.labels.cascade_id).toBe(continued!.labels.cascade_id)
      expect(first!.sessionId).toBe(continued!.sessionId)
      expect(first!.labels.cascade_id).not.toBe(fresh!.labels.cascade_id)
      expect(first!.sessionId).not.toBe(fresh!.sessionId)
    })
  }
}
