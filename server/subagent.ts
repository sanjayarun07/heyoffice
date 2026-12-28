import { MAX_TOOL_TEXT } from './config'
import { streamCompletion } from './gateway'
import type { ToolDef, ToolImage, Toolset } from './mcp'
import type { LlmMessage } from './types'

/** model rounds one worker may take; a piece of work that needs more was too big a piece */
export const MAX_WORKER_ROUNDS = 30
/** workers running at once across the whole app; further ones wait their turn */
export const MAX_WORKERS = 4
const MAX_REPORT = 6000
const MAX_IMAGES_PER_ROUND = 8
const MAX_IMAGE_BASE64 = 2_000_000
const IMAGE_PLACEHOLDER = '[Images were shown here earlier.]'

export const DELEGATE = 'delegate'

export const DELEGATE_TOOL: ToolDef = {
  type: 'function',
  function: {
    name: DELEGATE,
    description:
      'Hand one self-contained piece of work to a worker agent. The worker has the same tools and the same files folder as you, starts with no knowledge of this conversation, works through the piece on its own, and returns a short report. Several delegate calls made in the same step run at the same time.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'A few words naming the piece, shown to the person while it runs, such as "Scene 2: the delivery"' },
        brief: {
          type: 'string',
          description:
            'Everything the worker needs, since it sees nothing else: the goal of the piece and what it is part of, decisions already made (style, names, wording), the files to start from, the exact file names to produce, and what finished looks like.',
        },
      },
      required: ['name', 'brief'],
    },
  },
}

/** What the lead agent is told about delegating, appended to its system prompt. */
export const DELEGATE_NOTES = [
  'Delegating: the delegate tool gives a piece of work to a worker agent that has your tools and this chat\'s files folder, but a fresh context. It is worth it when a job splits into pieces that each take several steps of their own and do not depend on each other, such as the scenes of a video (stills, clips, checking and remaking each) or the sections of a researched report. For something one tool call does, call the tool yourself: a worker only adds a round trip.',
  `Workers run at the same time (up to ${MAX_WORKERS}; more wait their turn), each for at most ${MAX_WORKER_ROUNDS} model rounds, and they cannot ask you or the person anything. So the brief carries the whole handover: what the piece is for, every decision that must match across pieces (the look, the characters, the wording), which files to start from, the exact file names to save under so pieces do not collide, and what done means.`,
  'You stay the one who talks to the person: the plan, their approvals and the final assembly are yours. A worker\'s report is its own account of what it did; look at the files it names before building on them.',
].join('\n')

function workerPrompt(instructions: Array<{ label: string; text: string }>): string {
  return [
    'You are a worker agent in HeyOffice. A lead agent, which is the one talking with the person, has given you one piece of a larger job. You do not see their conversation: the brief in the first message is everything you have been told.',
    'You work in the same files folder as the lead and as other workers doing other pieces at the same moment. Save under the file names the brief gives, and leave files that are not part of your piece as they are.',
    'Do the piece completely, and look at what you made before reporting: a result the lead has to redo is worse than one that took another step. You cannot ask questions. Where the brief leaves something open, make the sensible choice and say what you chose.',
    `End with a short report, which is the only thing the lead reads from you: the paths of the files you produced, what each is, and anything that did not go as the brief asked. You have at most ${MAX_WORKER_ROUNDS} model rounds, and each tool result is cut at ${MAX_TOOL_TEXT.toLocaleString('en-US')} characters.`,
    ...instructions.map((i) => `Notes from the ${i.label} tool server:\n${i.text}`),
  ].join('\n\n')
}

// ---------- at most MAX_WORKERS at once ----------

let active = 0
const waiting: Array<() => void> = []

async function slot(signal: AbortSignal): Promise<() => void> {
  if (active >= MAX_WORKERS) {
    await new Promise<void>((resolve, reject) => {
      const go = (): void => {
        signal.removeEventListener('abort', stop)
        resolve()
      }
      const stop = (): void => {
        const i = waiting.indexOf(go)
        if (i >= 0) waiting.splice(i, 1)
        reject(signal.reason instanceof Error ? signal.reason : new Error('Stopped'))
      }
      waiting.push(go)
      signal.addEventListener('abort', stop, { once: true })
    })
  }
  active++
  let released = false
  return () => {
    if (released) return
    released = true
    active--
    waiting.shift()?.()
  }
}

function clip(text: string): string {
  return text.length <= MAX_TOOL_TEXT
    ? text
    : `${text.slice(0, MAX_TOOL_TEXT)}\n[cut by the chat harness: ${text.length - MAX_TOOL_TEXT} more characters]`
}

function describe(name: string, args: Record<string, unknown>): string {
  const pretty = name.replace(/_/g, ' ')
  const target = [args.file_name, args.out, args.file, args.path, args.query, args.url].find(
    (v) => typeof v === 'string' && v,
  ) as string | undefined
  return target ? `${pretty} · ${target.slice(-40)}` : pretty
}

export interface WorkerInput {
  model: string
  brief: string
  toolset: Toolset
  signal: AbortSignal
  /** what the worker is doing right now, for the person watching */
  onProgress: (line: string) => void
}

/**
 * Runs a worker agent to its report. It throws only when stopped; a worker that
 * fails or runs out of rounds returns a report saying so, for the lead to act on.
 */
export async function runWorker(input: WorkerInput): Promise<{ report: string; ok: boolean }> {
  const { toolset, signal } = input
  input.onProgress('waiting for a free worker')
  const release = await slot(signal)
  try {
    const messages: LlmMessage[] = [
      { role: 'system', content: workerPrompt(toolset.instructions) },
      { role: 'user', content: input.brief },
    ]
    let made = 0
    input.onProgress('starting')
    for (let round = 0; round < MAX_WORKER_ROUNDS; round++) {
      let completion
      try {
        completion = await streamCompletion({
          model: input.model,
          messages,
          // workers do not delegate further: the lead holds the plan
          tools: toolset.tools,
          signal,
          onText: () => undefined,
        })
      } catch (err) {
        if (signal.aborted) throw err
        return {
          ok: false,
          report: `The worker stopped after ${made} tool calls because the model request failed: ${(err as Error).message}. Files it had already saved are still in the folder.`,
        }
      }
      const toolCalls = completion.toolCalls.map(({ index: _index, ...call }) => call)
      messages.push({
        role: 'assistant',
        content: completion.text || null,
        ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
      })
      if (!toolCalls.length) {
        const report = completion.text.trim()
        return {
          ok: true,
          report: report
            ? report.slice(0, MAX_REPORT)
            : `The worker finished after ${made} tool calls without writing a report; check the folder for what it made.`,
        }
      }

      const prepared = toolCalls.map((call) => {
        try {
          const parsed = JSON.parse(call.function.arguments || '{}') as unknown
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
            return { call, args: parsed as Record<string, unknown> }
        } catch {
          // reported to the model below
        }
        return { call, args: undefined }
      })
      const results: Array<{ text: string; images: ToolImage[] }> = []
      const runOne = async (p: (typeof prepared)[number], i: number): Promise<void> => {
        if (!p.args) {
          results[i] = { text: 'Tool arguments were not a valid JSON object.', images: [] }
          return
        }
        input.onProgress(describe(p.call.function.name, p.args))
        try {
          const outcome = await toolset.call(p.call.function.name, p.args, signal)
          results[i] = {
            text: outcome.text || (outcome.isError ? 'The tool failed without a message.' : 'Done.'),
            images: outcome.images,
          }
        } catch (err) {
          if (signal.aborted) throw err
          results[i] = { text: `Tool call failed: ${(err as Error).message}`, images: [] }
        }
        made++
      }
      if (prepared.length > 1 && prepared.every((p) => p.args && toolset.parallel(p.call.function.name))) {
        const settled = await Promise.allSettled(prepared.map(runOne))
        const failed = settled.find((r) => r.status === 'rejected')
        if (failed) throw (failed as PromiseRejectedResult).reason
      } else {
        for (const [i, p] of prepared.entries()) await runOne(p, i)
      }

      const images: ToolImage[] = []
      for (const [i, p] of prepared.entries()) {
        const done = results[i]!
        for (const img of done.images)
          if (images.length < MAX_IMAGES_PER_ROUND && img.data.length <= MAX_IMAGE_BASE64) images.push(img)
        messages.push({ role: 'tool', tool_call_id: p.call.id, content: clip(done.text) })
      }
      if (images.length) {
        // one set of pictures in view at a time, as for the lead
        for (const m of messages)
          if (m.role === 'user' && Array.isArray(m.content) && m.content.some((part) => part.type === 'image_url'))
            m.content = IMAGE_PLACEHOLDER
        messages.push({
          role: 'user',
          content: [
            { type: 'text', text: 'The images returned by the tool calls above:' },
            ...images.map((img) => ({
              type: 'image_url' as const,
              image_url: { url: `data:${img.mimeType};base64,${img.data}` },
            })),
          ],
        })
      }
      input.onProgress('deciding the next step')
    }
    return {
      ok: false,
      report: `The worker used all ${MAX_WORKER_ROUNDS} of its model rounds (${made} tool calls) without finishing. Files it saved are in the folder; the piece may need to be split smaller.`,
    }
  } finally {
    release()
  }
}
