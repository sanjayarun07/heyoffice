import { MAX_TOOL_TEXT } from './config'
import { runLoop, type LoopOptions } from './loop'
import type { ToolDef, Toolset } from './mcp'
import type { Skill } from './skills'

/** model rounds one worker may take; a piece of work that needs more was too big a piece */
export const MAX_WORKER_ROUNDS = 30
/** workers running at once across the whole app; further ones wait their turn */
export const MAX_WORKERS = 4
const MAX_REPORT = 6000

export const DELEGATE = 'delegate'

export function delegateTool(workerSkills: Skill[]): ToolDef {
  return {
    type: 'function',
    function: {
      name: DELEGATE,
      description:
        'Hand one self-contained piece of work to a worker agent. The worker has the same tools and the same files folder as you, starts with no knowledge of this conversation, works through the piece on its own, and returns a short report. Several delegate calls made in the same step run at the same time.',
      parameters: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            description: 'A few words naming the piece, shown to the person while it runs, such as "Scene 2: the delivery"',
          },
          brief: {
            type: 'string',
            description:
              'Everything the worker needs, since it sees nothing else: the goal of the piece and what it is part of, decisions already made (style, names, wording), the files to start from, the exact file names to produce, and what finished looks like.',
          },
          ...(workerSkills.length
            ? {
                skill: {
                  type: 'string',
                  enum: workerSkills.map((s) => s.name),
                  description: 'Optional: a worker skill to start the worker with, when the piece is the kind of work it describes',
                },
              }
            : {}),
        },
        required: ['name', 'brief'],
      },
    },
  }
}

/** What the lead agent is told about delegating, appended to its system prompt. */
export const DELEGATE_NOTES = [
  'Delegating: the delegate tool gives a piece of work to a worker agent that has your tools and this chat\'s files folder, but a fresh context. It is worth it when a job splits into pieces that each take several steps of their own and do not depend on each other, such as the scenes of a video (stills, clips, checking and remaking each) or the sections of a researched report. For something one tool call does, call the tool yourself: a worker only adds a round trip.',
  `Workers run at the same time (up to ${MAX_WORKERS}; more wait their turn), each for at most ${MAX_WORKER_ROUNDS} model rounds, and they cannot ask you or the person anything. So the brief carries the whole handover: what the piece is for, every decision that must match across pieces (the look, the characters, the wording), which files to start from, the exact file names to save under so pieces do not collide, and what done means.`,
  'You stay the one who talks to the person: the plan, their approvals and the final assembly are yours. A worker\'s report is its own account of what it did; look at the files it names before building on them.',
].join('\n')

function workerPrompt(instructions: Array<{ label: string; text: string }>, skill?: Skill): string {
  return [
    'You are a worker agent in HeyOffice. A lead agent, which is the one talking with the person, has given you one piece of a larger job. You do not see their conversation: the brief in the first message is everything you have been told.',
    `Today is ${new Date().toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}. Your own knowledge stops earlier than that, so for anything that changes over time, search for what is current instead of assuming the year you remember.`,
    'You work in the same files folder as the lead and as other workers doing other pieces at the same moment. Save under the file names the brief gives, and leave files that are not part of your piece as they are.',
    'Do the piece completely, and look at what you made before reporting: a result the lead has to redo is worse than one that took another step. You cannot ask questions. Where the brief leaves something open, make the sensible choice and say what you chose.',
    `End with a short report, which is the only thing the lead reads from you: the paths of the files you produced, what each is, and anything that did not go as the brief asked. You have at most ${MAX_WORKER_ROUNDS} model rounds, and each tool result is cut at ${MAX_TOOL_TEXT.toLocaleString('en-US')} characters.`,
    ...instructions.map((i) => `Notes from the ${i.label} tool server:\n${i.text}`),
    ...(skill ? [`The lead chose the "${skill.name}" playbook for this piece. Where it and the brief differ, the brief wins:\n${skill.body}`] : []),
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
  /** a worker skill: the playbook for this kind of piece */
  skill?: Skill
  signal: AbortSignal
  /** what the worker is doing right now, for the person watching */
  onProgress: (line: string) => void
  /** replaced in tests */
  complete?: LoopOptions['complete']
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
    input.onProgress('starting')
    let made = 0
    let end
    try {
      end = await runLoop({
        model: input.model,
        system: { role: 'system', content: workerPrompt(toolset.instructions, input.skill) },
        messages: [{ role: 'user', content: input.brief }],
        // workers do not delegate further: the lead holds the plan
        tools: toolset.tools,
        maxRounds: MAX_WORKER_ROUNDS,
        signal,
        complete: input.complete,
        isParallel: (name) => toolset.parallel(name),
        onCallReady: (call) => input.onProgress(describe(call.name, call.args)),
        execute: async (call) => {
          const outcome = await toolset.call(call.name, call.args, signal)
          return {
            text: outcome.text || (outcome.isError ? 'The tool failed without a message.' : 'Done.'),
            images: outcome.images,
            isError: outcome.isError,
          }
        },
        onCallDone: () => {
          made++
        },
        afterRound: async () => input.onProgress('deciding the next step'),
      })
    } catch (err) {
      if (signal.aborted) throw err
      return {
        ok: false,
        report: `The worker stopped after ${made} tool calls because the model request failed: ${(err as Error).message}. Files it had already saved are still in the folder.`,
      }
    }
    if (end.reason === 'rounds')
      return {
        ok: false,
        report: `The worker used all ${MAX_WORKER_ROUNDS} of its model rounds (${made} tool calls) without finishing. Files it saved are in the folder; the piece may need to be split smaller.`,
      }
    const report = end.text.trim()
    return {
      ok: true,
      report: report
        ? report.slice(0, MAX_REPORT)
        : `The worker finished after ${made} tool calls without writing a report; check the folder for what it made.`,
    }
  } finally {
    release()
  }
}
