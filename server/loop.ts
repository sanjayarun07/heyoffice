import { MAX_HISTORY_CHARS, MAX_TOOL_TEXT } from './config'
import { streamCompletion, type Completion } from './gateway'
import type { ToolDef, ToolImage } from './mcp'
import type { LlmMessage } from './types'

/** pictures passed on to the model after one round of tool calls */
export const MAX_IMAGES_PER_ROUND = 8
/** larger pictures are not passed on (base64 characters) */
export const MAX_IMAGE_BASE64 = 2_000_000
export const REPEAT_NOTE = '[From the chat harness, not the person: your last reply started repeating the same sentence and was cut off there. Do not announce the next step again. Take it now by calling the tool, or if the work is finished, give the person your final answer.]'
export const EMPTY_REPLY = '[The model returned an empty reply.]'
export const IMAGE_PLACEHOLDER = '[Rendered images were shown here earlier in the conversation.]'

export interface ToolResult {
  text: string
  images: ToolImage[]
  isError: boolean
}

export interface CallInfo {
  /** position among the calls of this round */
  index: number
  /** the model's stream index for the call, which is what `onToolNamed` reported */
  streamIndex: number
  id: string
  name: string
  args: Record<string, unknown>
}

export interface LoopOptions {
  /** most characters of history sent in one request; the default is MAX_HISTORY_CHARS */
  historyBudget?: number
  model: string
  system: LlmMessage
  /** the conversation so far; the loop appends to it, so the caller can store it at any point */
  messages: LlmMessage[]
  tools: ToolDef[]
  maxRounds: number
  signal: AbortSignal
  /** Runs one tool. A tool that fails returns an error result; it throws only when the run is stopped. */
  execute(call: CallInfo): Promise<ToolResult>
  /** whether calls to this tool may run alongside the other calls of the same round */
  isParallel(name: string): boolean
  onText?(delta: string): void
  /** which model the gateway says answered a round */
  onModel?(model: string): void
  /** the last `chars` characters sent to onText were the repeats of a looping reply and are not part of it */
  onTextCut?(chars: number): void
  /** the model has named a tool and is still writing its arguments */
  onToolNamed?(streamIndex: number, name: string): void
  /** text is about to be followed by tool calls */
  onBeforeTools?(): void
  /** every call of the round, in order, before any of them runs */
  onCallReady?(call: CallInfo, parseError: string | undefined): void
  onCallDone?(call: CallInfo, result: ToolResult): void
  /** the run was stopped before this call finished */
  onCallStopped?(call: CallInfo): void
  /** after a round's tool results are in the conversation */
  afterRound?(): Promise<void>
  /** replaced in tests */
  complete?: typeof streamCompletion
}

export interface LoopEnd {
  /** answered: the model replied without asking for a tool. rounds: maxRounds were used up. */
  reason: 'answered' | 'rounds'
  /** the text of the last model round */
  text: string
  finishReason: string | null
  toolCalls: number
}

export function clip(text: string): string {
  if (text.length <= MAX_TOOL_TEXT) return text
  return `${text.slice(0, MAX_TOOL_TEXT)}\n[cut by the chat harness: ${text.length - MAX_TOOL_TEXT} more characters]`
}

/** Older picture messages become a short note: one set of pictures in the model's view at a time. */
function dropOldImages(messages: LlmMessage[]): void {
  for (const m of messages) {
    if (m.role === 'user' && Array.isArray(m.content) && m.content.some((p) => p.type === 'image_url'))
      m.content = IMAGE_PLACEHOLDER
  }
}

export const DROPPED_RESULT = '[This tool result was removed by the chat harness to keep the conversation within the model\'s limit. Run the tool again if its content is needed.]'

function sizeOf(m: LlmMessage): number {
  let n = 0
  if (typeof m.content === 'string') n += m.content.length
  // a picture costs the model a fixed amount, not its size in base64
  else if (Array.isArray(m.content)) for (const p of m.content) n += p.type === 'text' ? p.text.length : 6_000
  if ('tool_calls' in m && m.tool_calls) for (const c of m.tool_calls) n += c.function.arguments.length + c.function.name.length
  return n
}

/**
 * Keeps the conversation under the budget by replacing the oldest tool results with a short note. Calls and
 * results stay paired, and the newest results are left alone since the model is still working from them.
 * It cuts down to three quarters of the budget, so it happens once in a while, not on every round.
 */
export function fitHistory(messages: LlmMessage[], budget = MAX_HISTORY_CHARS, keepLast = 6): number {
  let total = 0
  for (const m of messages) total += sizeOf(m)
  if (total <= budget) return 0
  let dropped = 0
  const stopAt = Math.max(0, messages.length - keepLast)
  for (let i = 0; i < stopAt && total > budget * 0.75; i++) {
    const m = messages[i]!
    if (m.role !== 'tool' || typeof m.content !== 'string' || m.content.length <= DROPPED_RESULT.length) continue
    total -= m.content.length - DROPPED_RESULT.length
    m.content = DROPPED_RESULT
    dropped++
  }
  return dropped
}

/**
 * The agent loop shared by the lead agent and its workers: model round, tool
 * calls, model round, until the model answers without asking for a tool.
 *
 * It throws when the model request fails or the run is stopped. In both cases
 * `messages` is left well formed (every tool call has a result), so the caller
 * can store it and a later turn can continue from it.
 */
export async function runLoop(opts: LoopOptions): Promise<LoopEnd> {
  const { messages, signal } = opts
  const complete = opts.complete ?? streamCompletion
  let made = 0
  let nudged = false
  let last: Completion | undefined

  for (let round = 0; round < opts.maxRounds; round++) {
    let roundText = ''
    let completion: Completion
    fitHistory(messages, opts.historyBudget)
    try {
      completion = await complete({
        model: opts.model,
        messages: [opts.system, ...messages],
        tools: opts.tools,
        signal,
        onText: (delta) => {
          roundText += delta
          opts.onText?.(delta)
        },
        onToolCall: opts.onToolNamed,
      })
    } catch (err) {
      // what was already said stays in the conversation
      if (roundText) messages.push({ role: 'assistant', content: roundText })
      throw err
    }
    last = completion
    if (completion.model) opts.onModel?.(completion.model)
    if (completion.finishReason === 'repetition' && roundText.length > completion.text.length)
      opts.onTextCut?.(roundText.length - completion.text.length)

    const toolCalls = completion.toolCalls.map(({ index: _index, ...call }) => call)
    messages.push({
      role: 'assistant',
      // a reply with neither text nor a tool call still needs content: providers refuse an empty stored message on every later request
      content: completion.text || (toolCalls.length ? null : EMPTY_REPLY),
      ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
    })
    if (completion.finishReason === 'repetition' && !nudged && round + 1 < opts.maxRounds) {
      // once per run: told plainly what happened, a model usually picks the work up again with its next tool call
      nudged = true
      messages.push({ role: 'user', content: REPEAT_NOTE })
      continue
    }
    if (!toolCalls.length)
      return { reason: 'answered', text: completion.text, finishReason: completion.finishReason, toolCalls: made }

    opts.onBeforeTools?.()

    const prepared = completion.toolCalls.map((raw, index) => {
      let args: Record<string, unknown> = {}
      let parseError: string | undefined
      try {
        const parsed = JSON.parse(raw.function.arguments || '{}') as unknown
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed as Record<string, unknown>
        else parseError = 'Tool arguments must be a JSON object.'
      } catch (err) {
        parseError = `Tool arguments were not valid JSON: ${(err as Error).message}`
      }
      const call: CallInfo = { index, streamIndex: raw.index, id: raw.id, name: raw.function.name, args }
      opts.onCallReady?.(call, parseError)
      return { call, parseError }
    })
    const results: Array<ToolResult | undefined> = prepared.map(() => undefined)

    const runOne = async (p: (typeof prepared)[number]): Promise<void> => {
      let result: ToolResult
      if (p.parseError) result = { text: p.parseError, images: [], isError: true }
      else {
        try {
          result = await opts.execute(p.call)
        } catch (err) {
          if (signal.aborted) throw err
          result = { text: `Tool call failed: ${(err as Error).message}`, images: [], isError: true }
        }
      }
      results[p.call.index] = result
      made++
      opts.onCallDone?.(p.call, result)
    }

    // Calls that do not depend on each other run at the same time; anything else keeps its order,
    // since a later call (a document edit, say) can build on an earlier one.
    const together = prepared.length > 1 && prepared.every((p) => !p.parseError && opts.isParallel(p.call.name))
    try {
      if (together) {
        const settled = await Promise.allSettled(prepared.map(runOne))
        const failed = settled.find((r) => r.status === 'rejected')
        if (failed) throw (failed as PromiseRejectedResult).reason
      } else {
        for (const p of prepared) await runOne(p)
      }
    } catch (err) {
      // every tool call gets a result, finished or not, so the conversation can be continued later
      for (const p of prepared) {
        const done = results[p.call.index]
        messages.push({ role: 'tool', tool_call_id: p.call.id, content: done ? clip(done.text) : 'Stopped by the user.' })
        if (!done) opts.onCallStopped?.(p.call)
      }
      throw err
    }

    const images: ToolImage[] = []
    for (const p of prepared) {
      const done = results[p.call.index]!
      let text = done.text
      let skipped = 0
      for (const img of done.images) {
        if (images.length < MAX_IMAGES_PER_ROUND && img.data.length <= MAX_IMAGE_BASE64) images.push(img)
        else skipped++
      }
      if (skipped > 0)
        text += `\n[the chat harness shows at most ${MAX_IMAGES_PER_ROUND} images per round; ${skipped} from this call not shown]`
      messages.push({ role: 'tool', tool_call_id: p.call.id, content: clip(text) })
    }
    if (images.length) {
      dropOldImages(messages)
      messages.push({
        role: 'user',
        content: [
          { type: 'text', text: 'Images returned by the tool calls above:' },
          ...images.map((img) => ({
            type: 'image_url' as const,
            image_url: { url: `data:${img.mimeType};base64,${img.data}` },
          })),
        ],
      })
    }
    await opts.afterRound?.()
  }
  return { reason: 'rounds', text: last?.text ?? '', finishReason: last?.finishReason ?? null, toolCalls: made }
}
