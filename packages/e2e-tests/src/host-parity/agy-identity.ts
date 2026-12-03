import { Buffer } from 'node:buffer'
import projection from '../../../../test-fixtures/agy-cli-1.5.23/identity-projection.json'
import { bodyOf, type Wire } from './fixtures.ts'

export function capturedSessionId(cascadeId: string): string {
  // Hash the cascade ID with FNV-1a 64-bit, then read it as a signed integer.
  let hash = 0xcbf29ce484222325n
  for (const byte of new TextEncoder().encode(cascadeId)) {
    hash = ((hash ^ BigInt(byte)) * 0x100000001b3n) & 0xffffffffffffffffn
  }
  return String(hash < 0x8000000000000000n ? hash : hash - 0x10000000000000000n)
}

export const parityUserAgent = projection.user_agent.replace(
  'os_type=darwin; arch=arm64',
  'os_type=linux; arch=amd64',
)

/** Projects the admitted older request onto the six agy 1.5.23 wire changes. */
export function projectAgyIdentity(wire: Wire): Wire {
  const body = bodyOf(wire)
  const request = body.request as {
    labels: Record<string, string>
    sessionId: string
    systemInstruction?: { role?: string; parts: unknown[] }
    tools?: { functionDeclarations?: unknown[] }[]
  }
  if (request.systemInstruction) {
    const { role: _role, ...instruction } = request.systemInstruction
    request.systemInstruction = { role: 'user', ...instruction }
  }
  const declarations = request.tools?.flatMap(
    (tool) => tool.functionDeclarations ?? [],
  )
  if (declarations?.length) {
    const original = request.tools!
    const start = original.findIndex(
      (tool) => tool.functionDeclarations?.length,
    )
    const keep = (tool: (typeof original)[number]) => !tool.functionDeclarations
    request.tools = [
      ...original.slice(0, start).filter(keep),
      { functionDeclarations: declarations },
      ...original.slice(start).filter(keep),
    ]
  }
  request.labels = Object.fromEntries(
    Object.entries({
      ...request.labels,
      trajectory_source: projection.trajectory_source,
    }).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  )
  request.sessionId = capturedSessionId(request.labels.cascade_id!)
  const bytes = Buffer.from(JSON.stringify(body))
  const headers = wire.headers.map(([key, value]): [string, string] => {
    if (key === 'User-Agent') return [key, parityUserAgent]
    if (key === 'Transfer-Encoding' || key === 'Content-Length')
      return ['Content-Length', String(bytes.length)]
    return [key, value]
  })
  return { ...wire, headers, bodyBase64: bytes.toString('base64') }
}
