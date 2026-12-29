import { MATURE_CHAT_MODEL, MATURE_CHECK_MODEL, MATURE_HELD_NOTES, MATURE_NOTES, adultRequest, isMature, isUnfilteredModel } from './mature'
import { screen } from './tools/mature-lib'
import { randomUUID } from 'node:crypto'
import { MAX_AGENT_STEPS, MAX_TOOL_TEXT, setting, GATEWAY_URL, gatewayKey } from './config'
import { syncFiles } from './filesync'
import { IMAGE_PLACEHOLDER, runLoop } from './loop'
import { db } from './db'
import { FORGET, memoryNotes, memoryTools, REMEMBER, runMemoryTool } from './memory'
import { FORGET_REFERENCE, LIBRARY_TOOLS, libraryNotes, libraryTools, runLibraryTool, SAVE_REFERENCE, USE_REFERENCE } from './library'
import { getToolset, type Toolset } from './mcp'
import { findModel } from './models'
import { diffFiles, filesDir, saveConversation, scanFiles } from './store'
import { loadSkills, skillNotes, skillsFor, USE_SKILL, useSkillTool } from './skills'
import { DELEGATE, DELEGATE_NOTES, delegateTool, runWorker, REVIEW, REVIEW_NOTES, reviewBrief, reviewTool } from './subagent'
import type { Conversation, FileRef, LlmMessage, Step, StreamEvent, UiMessage } from './types'


/** The date in words, e.g. "Monday, 28 December 2026". */
export function today(): string {
  return new Date().toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
}

function systemPrompt(
  hasDocuments: boolean,
  instructions: Array<{ label: string; text: string }>,
  unavailable: Array<{ label: string; reason: string }>,
): string {
  const parts = [
    'You are the assistant in HeyOffice, a chat app. The person talks to you in a chat window and sees your replies as Markdown.',
    `Today is ${today()}. Your own knowledge stops earlier than that, so for anything that changes over time, search for what is current instead of assuming the year you remember.`,
    'The document tools are provided by an engine called GenOffice. The person knows the product only as HeyOffice, so that is the name to use with them.',
  ]
  if (hasDocuments) {
    parts.push(
      [
        'You can make and change real files for them with the tools you have: Word, Excel and PowerPoint documents, PDFs, and whatever the other connected tool servers offer.',
        'Each conversation has its own working folder. Relative paths resolve inside it, files the person attaches land in it, and the document tools cannot reach outside it.',
        'The app notices every document you create or change in that folder and shows it to the person as a card with a preview and a download button, so your reply only needs to say what you made and anything they should know about it; there is no need to paste a file’s content back into the chat.',
        'A finished document is one the person can open and use as it is. Renders are how you see what a page actually looks like, so look before you call a visual document done.',
        'Environment facts: this machine has no Calibri font, and text in a presentation that falls back to it renders blank, so give every text style in a deck an explicit font that macOS ships (for example Helvetica Neue or Arial).',
        'A tool call that takes a long time is normal here (renders and deck builds start a hidden app process). The harness stops a turn after ' +
          MAX_AGENT_STEPS +
          ' model rounds and cuts each tool result at ' +
          MAX_TOOL_TEXT.toLocaleString('en-US') +
          ' characters.',
        'When a question needs no file, just answer it.',
      ].join('\n'),
    )
  }
  for (const i of instructions) parts.push(`Notes from the ${i.label} tool server:\n${i.text}`)
  if (unavailable.length)
    parts.push(
      `These tool servers could not be started for this turn, so their tools are missing: ${unavailable
        .map((u) => `${u.label} (${u.reason})`)
        .join('; ')}. If the request depends on one, say so plainly instead of approximating.`,
    )
  return parts.join('\n\n')
}

function stepLabel(name: string, args: Record<string, unknown>): string {
  if (name === USE_SKILL) return `Skill${typeof args.name === 'string' && args.name ? ` · ${args.name}` : ''}`
  if (name === REMEMBER)
    return `Saved to memory${typeof args.text === 'string' && args.text ? ` · ${args.text.slice(0, 70)}` : ''}`
  if (name === FORGET) return 'Removed from memory'
  if (name === SAVE_REFERENCE || name === USE_REFERENCE || name === FORGET_REFERENCE) {
    const what = typeof args.name === 'string' && args.name ? ` · ${args.name.slice(0, 40)}` : ''
    return `${name === SAVE_REFERENCE ? 'Saved to library' : name === USE_REFERENCE ? 'From library' : 'Removed from library'}${what}`
  }
  if (name === REVIEW) {
    const n = Array.isArray(args.files) ? args.files.length : 0
    return `Review${n ? ` · ${n} file${n === 1 ? '' : 's'}` : ''}`
  }
  if (name === DELEGATE)
    return `Agent${typeof args.name === 'string' && args.name ? ` · ${args.name.slice(0, 60)}` : ''}`
  // a single-purpose image job is named by what it does ("upscale"), not by the tool that carries it
  const pretty =
    /edit_image$/.test(name) && typeof args.method === 'string' && args.method
      ? args.method.replace(/_/g, ' ')
      : name.replace(/^.*__/, '').replace(/_/g, ' ')
  const target = [
    args.out,
    args.file,
    args.query,
    args.url,
    args.dir,
    args.topic,
    args.domain,
    args.path,
    Array.isArray(args.images) ? args.images[0] : undefined,
    args.file_name,
    args.prompt,
    args.text,
  ].find((v) => typeof v === 'string' && v) as string | undefined
  if (!target) return pretty
  // a path is recognised by its end, a prompt by its start
  const short =
    target.length <= 60 ? target : target === args.prompt || target === args.text ? `${target.slice(0, 58)}…` : `…${target.slice(-58)}`
  return `${pretty} · ${short}`
}

function forStorage(messages: LlmMessage[]): LlmMessage[] {
  return messages.map((m) =>
    Array.isArray(m.content) && m.content.some((p) => p.type === 'image_url')
      ? { ...m, content: IMAGE_PLACEHOLDER }
      : m,
  )
}

function userContent(text: string, attachments: FileRef[], tagged: FileRef[]): string {
  let out = text
  if (attachments.length)
    out += `\n\nFiles attached to this message (in the working folder):\n${attachments.map((a) => `- ${a.path}`).join('\n')}`
  if (tagged.length)
    out += `\n\nFiles from this chat that the person tagged in this message, in the order they tagged them. "This", "these", "the first" and the like mean exactly these files. A tag picks one version on purpose, so use the tagged file itself even where a newer version of it exists:\n${tagged.map((a, i) => `${i + 1}. ${a.path}`).join('\n')}`
  return out
}

export interface TurnInput {
  conv: Conversation
  assistant: UiMessage
  userText: string
  attachments: FileRef[]
  tagged: FileRef[]
  /** continue a turn that was cut off: the conversation already holds the message and the rounds that finished */
  resume?: boolean
  signal: AbortSignal
  emit: (event: StreamEvent) => void
}

const RESUME_NOTE =
  '[Note from the chat harness, not from the person: the server restarted in the middle of this turn. Everything above is what had finished. Tool calls that were running at that moment did not finish, and a file they were making may be missing or incomplete, so check what exists before building on it. Continue the work from here without starting over.]'

/**
 * Prepares stored history for continuing a cut-off turn. The history is saved
 * only at points where it is well formed, but a turn that cannot be continued
 * is worse than a repeated step, so anything dangling at the end is dropped.
 */
export function resumeHistory(history: LlmMessage[]): 'answered' | 'continue' {
  for (;;) {
    const last = history[history.length - 1]
    if (last?.role !== 'assistant' || !last.tool_calls?.length) break
    // tool calls with no results after them: that round never finished
    history.pop()
  }
  const last = history[history.length - 1]
  if (last?.role === 'assistant') return 'answered'
  if (last?.role === 'tool') {
    const asked = [...history].reverse().find((m) => m.role === 'assistant')
    const results = new Set(history.filter((m) => m.role === 'tool').map((m) => m.tool_call_id))
    // a round with some results missing is removed whole, results included
    if (asked?.tool_calls?.some((c) => !results.has(c.id))) {
      while (history.length && history[history.length - 1] !== asked) history.pop()
      history.pop()
      return resumeHistory(history)
    }
  }
  const end = history[history.length - 1]
  if (end?.role === 'user' && typeof end.content === 'string') {
    if (!end.content.endsWith(RESUME_NOTE)) end.content = `${end.content}\n\n${RESUME_NOTE}`
  } else history.push({ role: 'user', content: RESUME_NOTE })
  return 'continue'
}

/** HEYOFFICE_AUTO_TOOLS_MODEL: the model that runs tool work when the chat's model is Auto; unset, Auto runs it. */
export const AUTO_TOOLS_MODEL = setting('HEYOFFICE_AUTO_TOOLS_MODEL')

/**
 * Runs one user turn to completion: model round, tool calls, model round, until
 * the model answers without asking for a tool. The assistant message is mutated
 * as the turn goes and saved after every round, so a crash keeps what was done.
 */
export async function runTurn(input: TurnInput): Promise<void> {
  // a model the gateway does not report tool calling for gets a plain text turn
  const model = await findModel(input.conv.model)
  const lane = await laneFor(input)
  const toolset = await getToolset(input.conv.id, model && !model.tools ? [] : input.conv.tools, lane === 'on')
  try {
    await turn(input, toolset, !model || model.tools, lane)
  } finally {
    toolset.release()
  }
}

/** the last few things the person said, this turn's request last */
const recentWords = (input: TurnInput): string[] =>
  [...input.conv.messages.filter((m) => m.role === 'user').map((m) => m.text ?? ''), input.userText].filter(Boolean).slice(-3)

/**
 * Whether this turn runs with mature content: 'off' for a chat that does not have it, 'on' for one that does,
 * and 'held' when the chat has it but what the person is asking for crosses one of its limits. The check is on
 * the person's own words: the model that writes the prompts could otherwise reword "my coworker" into "a
 * fictional woman" and the tools would see nothing wrong. A held turn runs on the ordinary models only.
 */
async function laneFor(input: TurnInput): Promise<'off' | 'on' | 'held'> {
  if (!(await isMature(input.conv))) return 'off'
  const key = gatewayKey()
  if (!key) return 'held'
  const said = recentWords(input)
    .map((text, i) => `Message ${i + 1}: ${text.slice(0, 2000)}`)
    .join('\n')
  const verdict = await screen(GATEWAY_URL, key, MATURE_CHECK_MODEL, said, input.signal)
  return verdict.allow ? 'on' : 'held'
}

async function turn(input: TurnInput, toolset: Toolset, modelCallsTools: boolean, laneState: 'off' | 'on' | 'held' = 'off'): Promise<void> {
  const { conv, assistant, signal, emit } = input
  // read once, so the system prompt (and its cache) stays the same for the whole turn
  const memories = conv.userId
    ? await (await db()).listMemories(conv.userId).catch((err: Error) => {
        // a turn is worth more than its background notes
        console.error(`[memory ${conv.id}] could not be read: ${err.message}`)
        return []
      })
    : []
  // saving notes does not depend on which tool groups the person switched on
  // the library is pictures, so it comes with the tools that make or use pictures
  const withLibrary = Boolean(conv.userId) && modelCallsTools && toolset.serverIds.some((id) => id === 'images' || id === 'media')
  const saved = withLibrary
    ? await (await db()).listReferences(conv.userId!).catch((err: Error) => {
        console.error(`[library ${conv.id}] could not be read: ${err.message}`)
        return []
      })
    : []
  const memTools = conv.userId && modelCallsTools ? [...memoryTools(), ...(withLibrary ? libraryTools() : [])] : []
  // with tools comes the option of handing pieces of work to worker agents
  // and of loading the playbook for the kind of work asked for
  const skills = toolset.tools.length ? skillsFor(await loadSkills(), toolset.serverIds) : []
  const leadSkills = skills.filter((s) => s.role === 'lead')
  const workerSkills = skills.filter((s) => s.role === 'worker')
  const tools = toolset.tools.length
    ? [
        ...toolset.tools,
        delegateTool(workerSkills),
        reviewTool(),
        ...(leadSkills.length ? [useSkillTool(leadSkills)] : []),
        ...memTools,
      ]
    : memTools
  const lane = laneState === 'on'
  const system = [
    systemPrompt(toolset.serverIds.includes('genoffice'), toolset.instructions, toolset.unavailable),
    ...(toolset.tools.length ? [skillNotes(leadSkills, workerSkills), DELEGATE_NOTES, REVIEW_NOTES] : []),
    memoryNotes(memories, memTools.length > 0),
    libraryNotes(saved, withLibrary),
    ...(lane ? [MATURE_NOTES] : laneState === 'held' ? [MATURE_HELD_NOTES] : []),
  ]
    .filter(Boolean)
    .join('\n\n')
  // "Auto" lets the gateway pick a model for each request, and for work with tools it often picks one that
  // announces steps without taking them. When a model is named for that case, tool work runs on it; plain
  // text chat stays on Auto.
  // In a chat with mature content on and the model left on Auto, the turn runs on the model suited to the
  // request: the unfiltered chat model when it asks for adult content, the usual choice for everything else.
  // A model the person picked by name is always respected.
  const recent = recentWords(input)
  const adult = lane && conv.model === 'auto-model' && (await findModel(MATURE_CHAT_MODEL)) ? await adultRequest(recent, signal) : false
  // An unfiltered chat model picked by name writes only in a chat with mature content on. Anywhere else (the
  // switch is off, or the account was taken off the list) the turn runs on Auto instead.
  const chosen = !lane && isUnfilteredModel(conv.model) ? 'auto-model' : conv.model
  const agentModel = adult ? MATURE_CHAT_MODEL : chosen === 'auto-model' && toolset.tools.length > 0 && AUTO_TOOLS_MODEL ? AUTO_TOOLS_MODEL : chosen
  const systemMessage: LlmMessage = {
    role: 'system',
    // the breakpoint lets Claude models cache the tool list and system prompt across rounds
    content: agentModel.startsWith('claude')
      ? [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }]
      : system,
  }

  const history: LlmMessage[] = [...conv.llm]
  if (input.resume) {
    if (resumeHistory(history) === 'answered') {
      // the reply was complete when the server went down; only the end of the turn was missing
      return
    }
  } else history.push({ role: 'user', content: userContent(input.userText, input.attachments, input.tagged) })
  const persist = async (): Promise<void> => {
    conv.llm = forStorage(history)
    await saveConversation(conv)
  }

  let before = await scanFiles(conv.id)
  // on a resumed turn, the files reported before the cut stay on the reply
  const reported = new Map<string, FileRef>((assistant.files ?? []).map((f) => [f.path, f]))
  // stored before the first round, so a turn cut off this early still has its message to continue from
  await persist()
  // a step appears as soon as the model names a tool: writing a long document's arguments can take a minute
  const early = new Map<number, Step>()
  const steps = new Map<string, Step>()
  const show = (step: Step): void => emit({ type: 'step', step: { ...step } })

  let end
  try {
    end = await runLoop({
      model: agentModel,
      system: systemMessage,
      messages: history,
      tools,
      maxRounds: MAX_AGENT_STEPS,
      signal,
      isParallel: (name) => name === DELEGATE || name === USE_SKILL || toolset.parallel(name),
      onText: (delta) => {
        assistant.text += delta
        emit({ type: 'text', delta })
      },
      onModel: (name) => {
        assistant.model = name
      },
      onTextCut: (chars) => {
        // the copies the person watched arrive are taken back out, on the page and in what is saved
        assistant.text = assistant.text.slice(0, Math.max(0, assistant.text.length - chars))
        emit({ type: 'snapshot', message: structuredClone(assistant) })
      },
      onToolNamed: (streamIndex, name) => {
        const step: Step = { id: randomUUID(), name, label: `${stepLabel(name, {})} · preparing`, status: 'running' }
        early.set(streamIndex, step)
        ;(assistant.steps ??= []).push(step)
        show(step)
      },
      onBeforeTools: () => {
        // a paragraph break between what was said before the tools and what comes after
        if (assistant.text && !assistant.text.endsWith('\n\n')) {
          const gap = assistant.text.endsWith('\n') ? '\n' : '\n\n'
          assistant.text += gap
          emit({ type: 'text', delta: gap })
        }
      },
      onCallReady: (call) => {
        let step = early.get(call.streamIndex)
        if (step) step.label = stepLabel(call.name, call.args)
        else {
          step = { id: randomUUID(), name: call.name, label: stepLabel(call.name, call.args), status: 'running' }
          ;(assistant.steps ??= []).push(step)
        }
        steps.set(call.id, step)
        show(step)
      },
      execute: async (call) => {
        if (call.name === USE_SKILL) {
          const skill = leadSkills.find((s) => s.name === call.args.name)
          return skill
            ? { text: `The "${skill.name}" skill:\n\n${skill.body}`, images: [], isError: false }
            : {
                text: `There is no skill named "${String(call.args.name)}". The skills are: ${leadSkills.map((s) => s.name).join(', ')}.`,
                images: [],
                isError: true,
              }
        }
        if (call.name === REMEMBER || call.name === FORGET) return runMemoryTool(conv.userId, call.name, call.args)
        if (LIBRARY_TOOLS.includes(call.name)) return runLibraryTool(conv.userId, filesDir(conv.id), call.name, call.args)
        if (call.name !== DELEGATE && call.name !== REVIEW) {
          const outcome = await toolset.call(call.name, call.args, signal)
          return {
            text: outcome.text || (outcome.isError ? 'The tool failed without a message.' : 'Done.'),
            images: outcome.images,
            isError: outcome.isError,
          }
        }
        if (call.name === REVIEW) {
          const brief = reviewBrief(call.args)
          if (!brief)
            return { text: 'request and files are both required: the reviewer sees nothing else.', images: [], isError: true }
          const step = steps.get(call.id)!
          const title = stepLabel(REVIEW, call.args)
          const review = await runWorker({
            model: agentModel,
            brief,
            toolset,
            role: 'reviewer',
            signal,
            onProgress: (line) => {
              step.label = `${title} · ${line}`
              show(step)
            },
          })
          step.label = title
          return { text: `Report from the reviewer:\n${review.report}`, images: [], isError: !review.ok }
        }
        const brief = typeof call.args.brief === 'string' ? call.args.brief.trim() : ''
        if (!brief)
          return { text: 'brief is required: the worker sees nothing but the brief.', images: [], isError: true }
        const step = steps.get(call.id)!
        const title = stepLabel(DELEGATE, call.args)
        const worker = await runWorker({
          model: agentModel,
          brief,
          toolset,
          skill: workerSkills.find((s) => s.name === call.args.skill),
          signal,
          onProgress: (line) => {
            step.label = `${title} · ${line}`
            show(step)
          },
        })
        step.label = title
        return {
          text: `Report from the worker "${String(call.args.name ?? 'worker')}":\n${worker.report}`,
          images: [],
          isError: !worker.ok,
        }
      },
      onCallDone: (call, result) => {
        const step = steps.get(call.id)!
        step.status = result.isError ? 'error' : 'ok'
        step.detail = result.text.slice(0, 1200)
        show(step)
      },
      onCallStopped: (call) => {
        const step = steps.get(call.id)!
        step.status = 'error'
        step.detail = 'Stopped'
        show(step)
      },
      afterRound: async () => {
        early.clear()
        const after = await scanFiles(conv.id)
        const changed = diffFiles(before, after)
        before = after
        if (changed.length) {
          for (const f of changed) {
            // a file made and then edited in the same turn stays "created"
            const first = reported.get(f.path)
            reported.set(f.path, first ? { ...f, change: first.change } : f)
          }
          assistant.files = [...reported.values()]
          emit({ type: 'files', files: assistant.files })
        }
        await persist()
        // files made this round are stored as the turn goes, so a crash later loses none of them
        void syncFiles(conv.id, { force: true, quiet: true })
      },
    })
  } catch (err) {
    // steps the model had named but not finished writing never ran
    for (const step of early.values()) if (step.status === 'running') step.status = 'error'
    // keep what the person saw: their message, any partial reply and every finished tool result
    await persist()
    throw err
  }

  if (end.reason === 'rounds')
    assistant.error = `Stopped after ${MAX_AGENT_STEPS} rounds without finishing. Send a message to let it continue.`
  else if (end.finishReason === 'length')
    assistant.error = 'The model reached its output limit before finishing this reply.'
  await persist()
}
