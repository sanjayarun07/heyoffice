import { randomUUID } from 'node:crypto'
import { runTurn } from './agent'
import { GatewayError } from './gateway'
import { HttpError, pin, saveConversation, unpin } from './store'
import type { Conversation, FileRef, StreamEvent, UiMessage } from './types'

/**
 * A turn is a server-side job, not a request: it keeps running when the browser
 * tab closes and any tab can attach to it later. That is what lets the same
 * backend carry minutes-long work (deck builds, video and audio jobs).
 */
interface Run {
  assistant: UiMessage
  abort: AbortController
  listeners: Set<(event: StreamEvent) => void>
}

const runs = new Map<string, Run>()

export function isRunning(conversationId: string): boolean {
  return runs.has(conversationId)
}

export function startRun(
  conv: Conversation,
  text: string,
  attachments: FileRef[],
  tagged: FileRef[] = [],
): { userMessage: UiMessage; assistant: UiMessage } {
  if (runs.has(conv.id)) throw new HttpError(409, 'This conversation is still working on the last message')

  const userMessage: UiMessage = {
    id: randomUUID(),
    role: 'user',
    text,
    ...(attachments.length ? { attachments } : {}),
    ...(tagged.length ? { tagged } : {}),
  }
  const assistant: UiMessage = { id: randomUUID(), role: 'assistant', text: '' }
  if (conv.messages.length === 0) {
    const line = text.replace(/\s+/g, ' ').trim()
    conv.title = line.length > 48 ? `${line.slice(0, 47)}…` : line || 'New chat'
  }
  conv.messages.push(userMessage, assistant)

  const run: Run = { assistant, abort: new AbortController(), listeners: new Set() }
  runs.set(conv.id, run)
  pin(conv)
  const emit = (event: StreamEvent): void => {
    for (const listener of run.listeners) listener(event)
  }

  void (async () => {
    let stopped = false
    try {
      await saveConversation(conv)
      await runTurn({
        conv,
        assistant,
        userText: text,
        attachments,
        tagged,
        signal: run.abort.signal,
        emit,
      })
    } catch (err) {
      if (run.abort.signal.aborted) {
        stopped = true
        assistant.stopped = true
      } else {
        assistant.error =
          err instanceof GatewayError || err instanceof HttpError
            ? err.message
            : `Something went wrong: ${(err as Error).message}`
        console.error(`[run ${conv.id}]`, err)
      }
    }
    // a step still marked running when the turn ends did not finish
    for (const step of assistant.steps ?? []) if (step.status === 'running') step.status = 'error'
    try {
      await saveConversation(conv)
    } catch (err) {
      console.error(`[run ${conv.id}] save failed`, err)
    }
    runs.delete(conv.id)
    unpin(conv.id)
    if (assistant.error) emit({ type: 'error', message: assistant.error })
    emit({ type: 'done', stopped })
    run.listeners.clear()
  })()

  return { userMessage, assistant }
}

export function stopRun(conversationId: string): boolean {
  const run = runs.get(conversationId)
  if (!run) return false
  run.abort.abort(new Error('Stopped by the user'))
  return true
}

/**
 * Attaches to the running turn. The listener first gets a snapshot of the
 * assistant message so far, then live events; both happen in one tick, so
 * nothing falls between them. Returns undefined when nothing is running.
 */
export function subscribe(
  conversationId: string,
  listener: (event: StreamEvent) => void,
): (() => void) | undefined {
  const run = runs.get(conversationId)
  if (!run) return undefined
  listener({ type: 'snapshot', message: structuredClone(run.assistant) })
  run.listeners.add(listener)
  return () => run.listeners.delete(listener)
}
