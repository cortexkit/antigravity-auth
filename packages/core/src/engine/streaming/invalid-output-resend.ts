import { EngineRefusalError, responseRefusal } from '../refusals.ts'
import { getResponseCleanup } from '../request-cancellation.ts'
import { ResendableInvalidOutput } from './refusal-stream.ts'

const answerInstruction = {
  text: 'Your previous attempt did not produce a final answer or a tool call. Continue with a final answer for the user or the next tool call.',
}

type ResendPayload = {
  contents?: {
    role: string
    parts: { functionResponse?: unknown; text?: string }[]
  }[]
}

export function appendThinkingOnlyResendInstruction(
  body: RequestInit['body'],
): string | undefined {
  if (typeof body !== 'string') return
  let envelope: { request?: ResendPayload & { request?: ResendPayload } }
  try {
    envelope = JSON.parse(body)
  } catch {
    return
  }
  const contents =
    envelope?.request?.request?.contents ?? envelope?.request?.contents
  if (!Array.isArray(contents)) return
  const last = contents.at(-1)
  // Keep tool results in their own content, as in the older wire shape with
  // a separate completion prompt after the function responses.
  if (
    last?.role === 'user' &&
    Array.isArray(last.parts) &&
    !last.parts.some((part) => part?.functionResponse !== undefined)
  ) {
    last.parts.push(answerInstruction)
  } else {
    contents.push({ role: 'user', parts: [answerInstruction] })
  }
  return JSON.stringify(envelope)
}

/** A late transport failure on the one allowed resend is also final. */
export class InvalidOutputResendFailure extends EngineRefusalError {
  constructor(error: EngineRefusalError) {
    super(error.id, { finishReason: error.rawStopReason })
    this.message = error.message
  }
}

/** Keep the published body open while the executor replaces an unusable attempt. */
export function forwardInvalidOutputResend(
  first: Response,
  resend: (
    signal: AbortSignal,
    refusal: ResendableInvalidOutput,
  ) => Promise<Response>,
): Response {
  let reader = first.body!.getReader()
  let cleanup = getResponseCleanup(first)
  let retried = false
  let cancelled = false
  const resendAbort = new AbortController()
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        while (!cancelled) {
          let refusal: ResendableInvalidOutput
          try {
            const next = await reader.read()
            if (cancelled) return
            if (next.done) {
              reader.releaseLock()
              await cleanup
              if (!cancelled) controller.close()
            } else controller.enqueue(next.value)
            return
          } catch (error) {
            if (cancelled) return
            if (retried || !(error instanceof ResendableInvalidOutput)) {
              reader.releaseLock()
              await cleanup
              if (!cancelled)
                controller.error(
                  retried && error instanceof EngineRefusalError
                    ? new InvalidOutputResendFailure(error)
                    : error,
                )
              return
            }
            retried = true
            refusal = error
          }
          try {
            reader.releaseLock()
            await cleanup
            if (cancelled) return
            const reply = await resend(resendAbort.signal, refusal)
            if (cancelled) {
              await reply.body?.cancel().catch(() => {})
              return
            }
            if (!reply.ok || !reply.body) {
              void reply.body?.cancel().catch(() => {})
              throw (
                responseRefusal(reply) ??
                new EngineRefusalError('upstream_http')
              )
            }
            reader = reply.body.getReader()
            cleanup = getResponseCleanup(reply)
          } catch (error) {
            if (!cancelled)
              controller.error(
                error instanceof EngineRefusalError
                  ? new InvalidOutputResendFailure(error)
                  : error,
              )
            return
          }
        }
      },
      async cancel(reason) {
        cancelled = true
        resendAbort.abort(new EngineRefusalError('cancelled'))
        await reader.cancel(reason).catch(() => {})
      },
    },
    { highWaterMark: 0 },
  )
  return new Response(body, { status: first.status, headers: first.headers })
}
