import { randomUUID } from 'node:crypto'
import { MAX_AGENT_STEPS, MAX_TOOL_TEXT } from './config'
import { streamCompletion } from './gateway'
import { getToolset, type ToolImage } from './mcp'
import { findModel } from './models'
import { diffFiles, saveConversation, scanFiles } from './store'
import { DELEGATE, DELEGATE_NOTES, DELEGATE_TOOL, runWorker } from './subagent'
import type { Conversation, FileRef, LlmMessage, Step, StreamEvent, UiMessage } from './types'

const MAX_IMAGES_PER_ROUND = 8
const MAX_IMAGE_BASE64 = 2_000_000
const IMAGE_PLACEHOLDER = '[Rendered images were shown here earlier in the conversation.]'

function systemPrompt(
  hasDocuments: boolean,
  instructions: Array<{ label: string; text: string }>,
  unavailable: Array<{ label: string; reason: string }>,
): string {
  const parts = [
    'You are the assistant in HeyOffice, a chat app. The person talks to you in a chat window and sees your replies as Markdown.',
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
  if (name === DELEGATE)
    return `Agent${typeof args.name === 'string' && args.name ? ` · ${args.name.slice(0, 60)}` : ''}`
  const pretty = name.replace(/^.*__/, '').replace(/_/g, ' ')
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

function clip(text: string): string {
  if (text.length <= MAX_TOOL_TEXT) return text
  return `${text.slice(0, MAX_TOOL_TEXT)}\n[cut by the chat harness: ${text.length - MAX_TOOL_TEXT} more characters]`
}

/** Older image messages are replaced by a short note: one set of renders in context at a time. */
function dropOldImages(messages: LlmMessage[]): void {
  for (const m of messages) {
    if (m.role === 'user' && Array.isArray(m.content) && m.content.some((p) => p.type === 'image_url'))
      m.content = IMAGE_PLACEHOLDER
  }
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
  signal: AbortSignal
  emit: (event: StreamEvent) => void
}

/**
 * Runs one user turn to completion: model round, tool calls, model round, until
 * the model answers without asking for a tool. The assistant message is mutated
 * as the turn goes and saved after every round, so a crash keeps what was done.
 */
export async function runTurn(input: TurnInput): Promise<void> {
  const { conv, assistant, signal, emit } = input
  // a model the gateway does not report tool calling for gets a plain text turn
  const model = await findModel(conv.model)
  const toolset = await getToolset(conv.id, model && !model.tools ? [] : conv.tools)
  // with tools comes the option of handing pieces of work to worker agents
  const tools = toolset.tools.length ? [...toolset.tools, DELEGATE_TOOL] : []
  const system =
    systemPrompt(toolset.serverIds.includes('genoffice'), toolset.instructions, toolset.unavailable) +
    (tools.length ? `\n\n${DELEGATE_NOTES}` : '')
  const systemMessage: LlmMessage = {
    role: 'system',
    // the breakpoint lets Claude models cache the tool list and system prompt across rounds
    content: conv.model.startsWith('claude')
      ? [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }]
      : system,
  }

  const history: LlmMessage[] = [...conv.llm]
  history.push({ role: 'user', content: userContent(input.userText, input.attachments, input.tagged) })
  const persist = async (): Promise<void> => {
    conv.llm = forStorage(history)
    await saveConversation(conv)
  }

  let before = await scanFiles(conv.id)
  const reported = new Map<string, FileRef>()

  for (let round = 0; round < MAX_AGENT_STEPS; round++) {
    let roundText = ''
    let completion
    // a step appears as soon as the model names a tool: writing a long document's arguments can take a minute
    const early = new Map<number, Step>()
    try {
      completion = await streamCompletion({
        model: conv.model,
        messages: [systemMessage, ...history],
        tools,
        signal,
        onText: (delta) => {
          roundText += delta
          assistant.text += delta
          emit({ type: 'text', delta })
        },
        onToolCall: (index, name) => {
          const step: Step = {
            id: randomUUID(),
            name,
            label: `${stepLabel(name, {})} · preparing`,
            status: 'running',
          }
          early.set(index, step)
          ;(assistant.steps ??= []).push(step)
          emit({ type: 'step', step: { ...step } })
        },
      })
    } catch (err) {
      // keep what the person saw: the user message and any partial reply stay in the model's history
      if (roundText) history.push({ role: 'assistant', content: roundText })
      for (const step of early.values()) step.status = 'error'
      await persist()
      throw err
    }

    const toolCalls = completion.toolCalls.map(({ index: _index, ...call }) => call)
    history.push({
      role: 'assistant',
      content: completion.text || null,
      ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
    })

    if (!completion.toolCalls.length) {
      if (completion.finishReason === 'length')
        assistant.error = 'The model reached its output limit before finishing this reply.'
      await persist()
      return
    }

    // a paragraph break between what was said before the tools and what comes after
    if (assistant.text && !assistant.text.endsWith('\n\n')) {
      const gap = assistant.text.endsWith('\n') ? '\n' : '\n\n'
      assistant.text += gap
      emit({ type: 'text', delta: gap })
    }

    const images: ToolImage[] = []
    // every step is listed, in order, before anything runs
    const prepared = completion.toolCalls.map((call) => {
      let args: Record<string, unknown> = {}
      let parseError: string | undefined
      try {
        const parsed = JSON.parse(call.function.arguments || '{}')
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed
        else parseError = 'Tool arguments must be a JSON object.'
      } catch (err) {
        parseError = `Tool arguments were not valid JSON: ${(err as Error).message}`
      }
      let step = early.get(call.index)
      if (step) step.label = stepLabel(call.function.name, args)
      else {
        step = {
          id: randomUUID(),
          name: call.function.name,
          label: stepLabel(call.function.name, args),
          status: 'running',
        }
        ;(assistant.steps ??= []).push(step)
      }
      emit({ type: 'step', step: { ...step } })
      return { call, args, parseError, step }
    })
    type Prepared = (typeof prepared)[number]
    const results: Array<{ text: string; images: ToolImage[] } | undefined> = prepared.map(() => undefined)

    /** Runs one call. Only a stop by the user makes it throw; a failed tool is a result the model reads. */
    const runOne = async (p: Prepared, i: number): Promise<void> => {
      let text: string
      let shown: ToolImage[] = []
      if (p.parseError) {
        text = p.parseError
        p.step.status = 'error'
      } else {
        try {
          if (p.call.function.name === DELEGATE) {
            const brief = typeof p.args.brief === 'string' ? p.args.brief.trim() : ''
            if (!brief) {
              text = 'brief is required: the worker sees nothing but the brief.'
              p.step.status = 'error'
            } else {
              const title = stepLabel(DELEGATE, p.args)
              const worker = await runWorker({
                model: conv.model,
                brief,
                toolset,
                signal,
                onProgress: (line) => {
                  p.step.label = `${title} · ${line}`
                  emit({ type: 'step', step: { ...p.step } })
                },
              })
              p.step.label = title
              p.step.status = worker.ok ? 'ok' : 'error'
              text = `Report from the worker "${String(p.args.name ?? 'worker')}":\n${worker.report}`
            }
          } else {
            const outcome = await toolset.call(p.call.function.name, p.args, signal)
            text = outcome.text || (outcome.isError ? 'The tool failed without a message.' : 'Done.')
            p.step.status = outcome.isError ? 'error' : 'ok'
            shown = outcome.images
          }
        } catch (err) {
          if (signal.aborted) throw err
          text = `Tool call failed: ${(err as Error).message}`
          p.step.status = 'error'
        }
      }
      results[i] = { text, images: shown }
      p.step.detail = text.slice(0, 1200)
      emit({ type: 'step', step: { ...p.step } })
    }

    // Calls that do not depend on each other (image, video, voice, web) run at the same time; anything
    // that edits a document keeps its order, since a later edit can build on an earlier one.
    const together =
      prepared.length > 1 && prepared.every(
        (p) => !p.parseError && (p.call.function.name === DELEGATE || toolset.parallel(p.call.function.name)),
      )
    try {
      if (together) {
        const settled = await Promise.allSettled(prepared.map(runOne))
        const failed = settled.find((r) => r.status === 'rejected')
        if (failed) throw (failed as PromiseRejectedResult).reason
      } else {
        for (const [i, p] of prepared.entries()) await runOne(p, i)
      }
    } catch (err) {
      if (!signal.aborted) throw err
      // the history must stay well formed: every tool call gets a result, finished or not
      for (const [i, p] of prepared.entries()) {
        const done = results[i]
        history.push({ role: 'tool', tool_call_id: p.call.id, content: done ? clip(done.text) : 'Stopped by the user.' })
        if (!done) {
          p.step.status = 'error'
          p.step.detail = 'Stopped'
          emit({ type: 'step', step: { ...p.step } })
        }
      }
      await persist()
      throw err
    }

    for (const [i, p] of prepared.entries()) {
      const done = results[i]!
      let text = done.text
      let skipped = 0
      for (const img of done.images) {
        if (images.length < MAX_IMAGES_PER_ROUND && img.data.length <= MAX_IMAGE_BASE64) images.push(img)
        else skipped++
      }
      if (skipped > 0)
        text += `\n[the chat harness shows at most ${MAX_IMAGES_PER_ROUND} images per round; ${skipped} from this call not shown]`
      history.push({ role: 'tool', tool_call_id: p.call.id, content: clip(text) })
    }

    if (images.length) {
      dropOldImages(history)
      history.push({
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
  }

  assistant.error = `Stopped after ${MAX_AGENT_STEPS} rounds without finishing. Send a message to let it continue.`
  await persist()
}
