import { randomUUID } from 'node:crypto'
import { runTurn } from './agent'
import { GatewayError } from './gateway'
import { db } from './db'
import { syncFiles } from './filesync'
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

/** this server process, as recorded on a conversation while it runs a turn in it */
const PROCESS_ID = `${process.pid}-${randomUUID().slice(0, 8)}`
const BEAT_MS = 25_000
const STILL_WORKING = 'This conversation is still working on the last message'

export function isRunning(conversationId: string): boolean {
  return runs.has(conversationId)
}

export async function startRun(
  conv: Conversation,
  text: string,
  attachments: FileRef[],
  tagged: FileRef[] = [],
): Promise<{ userMessage: UiMessage; assistant: UiMessage }> {
  if (runs.has(conv.id)) throw new HttpError(409, STILL_WORKING)
  // held before anything is awaited, so a second message arriving meanwhile is refused
  const run: Run = { assistant: { id: randomUUID(), role: 'assistant', text: '' }, abort: new AbortController(), listeners: new Set() }
  runs.set(conv.id, run)
  const store = await db()
  let claimed = false
  try {
    // with a shared database, another server process may be running a turn in this conversation
    claimed = await store.claimRun(conv.id, PROCESS_ID)
  } finally {
    if (!claimed) runs.delete(conv.id)
  }
  if (!claimed) throw new HttpError(409, STILL_WORKING)
  const beat = setInterval(() => void store.beatRun(conv.id, PROCESS_ID).catch(() => undefined), BEAT_MS)
  beat.unref()

  const userMessage: UiMessage = {
    id: randomUUID(),
    role: 'user',
    text,
    ...(attachments.length ? { attachments } : {}),
    ...(tagged.length ? { tagged } : {}),
  }
  const assistant = run.assistant
  if (conv.messages.length === 0) {
    const line = text.replace(/\s+/g, ' ').trim()
    conv.title = line.length > 48 ? `${line.slice(0, 47)}…` : line || 'New chat'
  }
  conv.messages.push(userMessage, assistant)

  pin(conv)
  const emit = (event: StreamEvent): void => {
    for (const listener of run.listeners) listener(event)
  }

  void (async () => {
    let stopped = false
    try {
      await saveConversation(conv)
      // the tools work on this machine's copy of the files: bring it up to date first
      await syncFiles(conv.id, { force: true, quiet: true })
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
    // what the turn made goes to object storage before the conversation is free for another server
    await syncFiles(conv.id, { force: true, quiet: true })
    // saved once more so other servers see that the chat changed after its files were stored
    await saveConversation(conv).catch(() => undefined)
    clearInterval(beat)
    await store.releaseRun(conv.id, PROCESS_ID).catch((err) => console.error(`[run ${conv.id}] release failed`, err))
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
