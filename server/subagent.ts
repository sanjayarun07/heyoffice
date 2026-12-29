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
export const REVIEW = 'review'
/** a review looks at a handful of files; one that needs more rounds than this was given too much at once */
export const MAX_REVIEW_ROUNDS = 14
const MAX_REVIEW_FILES = 20

export function reviewTool(): ToolDef {
  return {
    type: 'function',
    function: {
      name: REVIEW,
      description:
        'Give finished work to a reviewer agent before the person sees it. The reviewer has not seen this conversation or how the work was made; it opens the files itself with the tools that only look (read, render, view, listen), checks them against what was asked, and returns a verdict with findings. It changes nothing.',
      parameters: {
        type: 'object',
        properties: {
          request: {
            type: 'string',
            description:
              'What the person asked for and what was agreed since, as the reviewer\'s yardstick: their request in their own words, the facts they supplied (names, numbers, prices, claims), and the brief they approved. The reviewer sees nothing else, so leave out your opinion of the result.',
          },
          files: {
            type: 'array',
            items: { type: 'string' },
            minItems: 1,
            maxItems: MAX_REVIEW_FILES,
            description: 'Paths of the finished files to review: the deliverables, not every intermediate file',
          },
          sources: {
            type: 'array',
            items: { type: 'string' },
            maxItems: MAX_REVIEW_FILES,
            description: 'Optional: paths of files the work had to stay true to, such as a product photo or a document the person attached',
          },
        },
        required: ['request', 'files'],
      },
    },
  }
}

/** What the lead agent is told about reviews, appended to its system prompt. */
export const REVIEW_NOTES = [
  'Review: the review tool hands finished files to a reviewer agent that did not watch them being made, so it sees what is in them and not what you meant to put there. That is the look you cannot give your own work. It is worth it for a deliverable that took several steps: a deck, a report, a video, a set of images, anything made from a skill. A one-line answer or a single small edit does not need it.',
  'Call it once you believe the work is finished and before your final reply. Then check each finding against the file, since a reviewer can be wrong, fix the ones marked must-fix that hold up, and reply. Tell the person about anything it found that you left as it is. One review per deliverable is the rule; a second is for a remake that changed most of the work.',
].join('\n')

/** The first message a reviewer gets: the yardstick and the files, nothing of the maker's own view. */
export function reviewBrief(args: Record<string, unknown>): string | undefined {
  const request = typeof args.request === 'string' ? args.request.trim() : ''
  const list = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && !!x.trim()).slice(0, MAX_REVIEW_FILES) : []
  const files = list(args.files)
  if (!request || !files.length) return undefined
  const sources = list(args.sources)
  return [
    `What was asked for:\n${request}`,
    `Files to review:\n${files.map((f) => `- ${f}`).join('\n')}`,
    ...(sources.length ? [`Files the work had to stay true to:\n${sources.map((f) => `- ${f}`).join('\n')}`] : []),
  ].join('\n\n')
}

function reviewerPrompt(instructions: Array<{ label: string; text: string }>): string {
  return [
    'You are the reviewer in HeyOffice. Another agent made the files named in the first message for a person, and is about to hand them over. You are the last look before that. You did not see the work being made, which is the point: you report what is in the files, not what the maker believes is there.',
    `Today is ${new Date().toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}.`,
    'Open every file named, with the tools you have. You have only the tools that look: reading documents and sheets, rendering pages and slides to pictures, viewing images and video frames, listening to the words in audio and video, and reading web pages to check a fact. A document is checked by reading it and rendering its pages; a deck by rendering every slide; a video by its frames and by what is said in it; an image by looking at it and reading every word in it.',
    [
      'Check the work against what was asked for:',
      '- everything asked for is there, in the form asked for (kind of file, length, shape, number of slides or shots)',
      '- names, numbers, prices, dates and quotes match what the person supplied, letter for letter',
      '- nothing is stated as fact that the person did not supply and that you cannot confirm: an invented figure, claim, customer quote or result',
      '- nothing is visibly broken: garbled or misspelled words in a picture, text running off a slide or over other text, an empty placeholder, a table with missing cells, speech cut off mid-sentence, a product or person that changes between shots',
      '- where files the work had to stay true to are named, the work matches them',
    ].join('\n'),
    'A must-fix is something the person would send back: wrong, missing, broken or untrue. Taste is not a finding: do not report a colour, a wording or a layout you would have chosen differently when the one used does the job. A review that invents problems costs the person a remake as surely as one that misses them, so when a file is right, say so and move on.',
    [
      'End with your report, which is the only thing the maker reads from you:',
      '- first line: "VERDICT: PASS" when there is no must-fix finding, otherwise "VERDICT: FIX"',
      '- then the findings, numbered, each with: must-fix or minor; the file and where in it (page, slide, second); what is wrong; what you saw that shows it; what would put it right',
      '- last, one line naming anything you could not check and why',
    ].join('\n'),
    `You cannot change files or ask questions. You have at most ${MAX_REVIEW_ROUNDS} model rounds, and each tool result is cut at ${MAX_TOOL_TEXT.toLocaleString('en-US')} characters, so look at several files in one step where you can.`,
    ...instructions.map((i) => `Notes from the ${i.label} tool server (written for the maker; the tools that change files are not available to you):\n${i.text}`),
  ].join('\n\n')
}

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
  /** reviewer: only the tools that look, its own instructions, fewer rounds */
  role?: 'worker' | 'reviewer'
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
  const reviewer = input.role === 'reviewer'
  const who = reviewer ? 'reviewer' : 'worker'
  const maxRounds = reviewer ? MAX_REVIEW_ROUNDS : MAX_WORKER_ROUNDS
  input.onProgress('waiting for a free worker')
  const release = await slot(signal)
  try {
    input.onProgress('starting')
    let made = 0
    let end
    try {
      end = await runLoop({
        model: input.model,
        system: { role: 'system', content: reviewer ? reviewerPrompt(toolset.instructions) : workerPrompt(toolset.instructions, input.skill) },
        messages: [{ role: 'user', content: input.brief }],
        // workers do not delegate further: the lead holds the plan. A reviewer gets only the tools that look.
        tools: reviewer ? toolset.tools.filter((t) => toolset.readOnly(t.function.name)) : toolset.tools,
        maxRounds,
        signal,
        complete: input.complete,
        isParallel: (name) => toolset.parallel(name),
        onCallReady: (call) => input.onProgress(describe(call.name, call.args)),
        execute: async (call) => {
          // a model can name a tool it was not given; for a reviewer that must not change a file
          if (reviewer && !toolset.readOnly(call.name))
            return { text: `${call.name} is not available to a reviewer: it changes files. Report the problem instead.`, images: [], isError: true }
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
        report: reviewer
          ? `The review did not finish: the model request failed after ${made} tool calls (${(err as Error).message}). Nothing was reviewed; the work is as you left it.`
          : `The worker stopped after ${made} tool calls because the model request failed: ${(err as Error).message}. Files it had already saved are still in the folder.`,
      }
    }
    if (end.reason === 'rounds')
      return {
        ok: false,
        report: reviewer
          ? `The reviewer used all ${MAX_REVIEW_ROUNDS} of its model rounds without writing its report. Review fewer files at a time.`
          : `The worker used all ${MAX_WORKER_ROUNDS} of its model rounds (${made} tool calls) without finishing. Files it saved are in the folder; the piece may need to be split smaller.`,
      }
    const report = end.text.trim()
    return {
      ok: true,
      report: report
        ? report.slice(0, MAX_REPORT)
        : `The ${who} finished after ${made} tool calls without writing a report${reviewer ? '.' : '; check the folder for what it made.'}`,
    }
  } finally {
    release()
  }
}
