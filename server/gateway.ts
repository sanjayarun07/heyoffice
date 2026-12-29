import { GATEWAY_IDLE_MS, GATEWAY_URL, gatewayKey } from './config'
import type { ToolDef } from './mcp'
import type { LlmMessage, LlmToolCall } from './types'

export interface Completion {
  text: string
  toolCalls: Array<LlmToolCall & { index: number }>
  finishReason: string | null
}

export class GatewayError extends Error {}

const RETRY_STATUS = new Set([408, 429, 500, 502, 503, 504, 529])

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(t)
      reject(signal.reason)
    }
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * One streamed chat completion. Text deltas go to onText as they arrive; tool
 * calls are assembled from their fragments. A request that fails before any
 * byte of the answer arrives is retried twice; after that the stream is the
 * answer and a failure is reported.
 */
export async function streamCompletion(opts: {
  model: string
  messages: LlmMessage[]
  tools: ToolDef[]
  signal: AbortSignal
  onText: (delta: string) => void
  /** fired once per tool call, as soon as the model names the tool and before its arguments are written */
  onToolCall?: (index: number, name: string) => void
  /** how long the gateway may stay silent; the default is GATEWAY_IDLE_MS */
  idleMs?: number
}): Promise<Completion> {
  const key = gatewayKey()
  if (!key)
    throw new GatewayError(
      'No gateway key found. Set HEYCHAT_GATEWAY_KEY in the shell that starts the server, or put it in .env.local.',
    )
  const body = JSON.stringify({
    model: opts.model,
    messages: opts.messages,
    stream: true,
    ...(opts.tools.length ? { tools: opts.tools, tool_choice: 'auto' } : {}),
  })

  // Stops the request when the gateway goes quiet: re-armed for every piece that arrives.
  const stall = new AbortController()
  const signal = AbortSignal.any([opts.signal, stall.signal])
  let watchdog: NodeJS.Timeout | undefined
  const alive = (): void => {
    clearTimeout(watchdog)
    watchdog = setTimeout(() => stall.abort(), opts.idleMs ?? GATEWAY_IDLE_MS)
  }
  const stalled = (): GatewayError =>
    new GatewayError(`The gateway sent nothing for ${Math.round((opts.idleMs ?? GATEWAY_IDLE_MS) / 1000)} seconds, so the request was given up on.`)
  try {
    return await request()
  } catch (err) {
    if (stall.signal.aborted && !opts.signal.aborted) throw stalled()
    throw err
  } finally {
    clearTimeout(watchdog)
  }

  async function request(): Promise<Completion> {
  let res: Response | undefined
  for (let attempt = 0; ; attempt++) {
    alive()
    try {
      res = await fetch(`${GATEWAY_URL}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        body,
        signal,
      })
    } catch (err) {
      if (signal.aborted) throw err
      if (attempt >= 2) throw new GatewayError(`Could not reach the gateway: ${(err as Error).message}`)
      await sleep(1000 * 2 ** attempt, opts.signal)
      continue
    }
    if (res.ok) break
    const detail = (await res.text().catch(() => '')).slice(0, 600)
    if (RETRY_STATUS.has(res.status) && attempt < 2) {
      await sleep(1500 * 2 ** attempt, opts.signal)
      continue
    }
    throw new GatewayError(`Gateway returned ${res.status}${detail ? `: ${detail}` : ''}`)
  }
  if (!res.body) throw new GatewayError('Gateway returned an empty response')

  let text = ''
  let finishReason: string | null = null
  const calls: Array<{ id: string; name: string; args: string }> = []
  const decoder = new TextDecoder()
  let pending = ''

  const handle = (line: string): void => {
    if (!line.startsWith('data:')) return
    const data = line.slice(5).trim()
    if (!data || data === '[DONE]') return
    let chunk: {
      error?: { message?: string }
      choices?: Array<{
        finish_reason?: string | null
        delta?: {
          content?: string | null
          tool_calls?: Array<{
            index?: number
            id?: string
            function?: { name?: string; arguments?: string }
          }>
        }
      }>
    }
    try {
      chunk = JSON.parse(data)
    } catch {
      return
    }
    if (chunk.error) throw new GatewayError(chunk.error.message ?? 'Gateway stream error')
    const choice = chunk.choices?.[0]
    if (!choice) return
    if (choice.finish_reason) finishReason = choice.finish_reason
    const delta = choice.delta
    if (!delta) return
    if (typeof delta.content === 'string' && delta.content) {
      text += delta.content
      opts.onText(delta.content)
    }
    for (const tc of delta.tool_calls ?? []) {
      // Fragments of one call share an index; a provider that leaves the index out, or gives every call the
      // same one, still starts each new call with its id.
      let i = tc.index ?? (tc.id ? calls.length : calls.length - 1)
      if (tc.id && calls[i]?.id && calls[i]!.id !== tc.id) i = calls.length
      if (i < 0) i = 0
      const slot = (calls[i] ??= { id: '', name: '', args: '' })
      if (tc.id) slot.id = tc.id
      if (tc.function?.name) {
        const first = !slot.name
        slot.name += tc.function.name
        if (first) opts.onToolCall?.(i, slot.name)
      }
      if (tc.function?.arguments) slot.args += tc.function.arguments
    }
  }

  for await (const part of res.body as unknown as AsyncIterable<Uint8Array>) {
    alive()
    pending += decoder.decode(part, { stream: true })
    let nl: number
    while ((nl = pending.indexOf('\n')) >= 0) {
      const line = pending.slice(0, nl).replace(/\r$/, '')
      pending = pending.slice(nl + 1)
      handle(line)
    }
  }
  if (pending.trim()) handle(pending.trim())

  return {
    text,
    finishReason,
    toolCalls: calls.flatMap((c, i) =>
      c && c.name
        ? [
            {
              id: c.id || `call_${Date.now()}_${i}`,
              type: 'function' as const,
              function: { name: c.name, arguments: c.args || '{}' },
              index: i,
            },
          ]
        : [],
    ),
  }
  }
}
