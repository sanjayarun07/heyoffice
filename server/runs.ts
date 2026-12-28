import { randomUUID } from 'node:crypto'
import { runTurn } from './agent'
import { db } from './db'
import { syncFiles } from './filesync'
import { GatewayError } from './gateway'
import { getConversation, HttpError, pin, saveConversation, settleInterrupted, unpin } from './store'
import type { Conversation, FileRef, StreamEvent, UiMessage } from './types'

/**
 * A turn is a server-side job, not a request: it keeps running when the browser
 * tab closes and any tab can attach to it later. That is what lets the same
 * backend carry minutes-long work (deck builds, video and audio jobs).
 *
 * A turn is also durable. The conversation is saved with a mark while a turn is
 * in progress, and after every round of tool calls. If the process dies, the
 * mark is still there: this process at its next start, or another server on the
 * same database, finds the stalled turn and continues it from the last saved
 * round.
 */
interface Run {
  assistant: UiMessage
  abort: AbortController
  listeners: Set<(event: StreamEvent) => void>
  beat?: NodeJS.Timeout
}

const runs = new Map<string, Run>()

/** this server process, as recorded on a conversation while it runs a turn in it */
const PROCESS_ID = `${process.pid}-${randomUUID().slice(0, 8)}`
const BEAT_MS = 25_000
const STILL_WORKING = 'This conversation is still working on the last message'
/** a turn that has been cut off this many times is not tried again: it may be what brings the server down */
export const MAX_RESUMES = 2
const RECOVERY_MS = 30_000
const INTERRUPTED_STEP = 'Interrupted by a server restart'
let leaving = false

export function isRunning(conversationId: string): boolean {
  return runs.has(conversationId)
}

/** Takes the conversation for this process, or throws 409 if a turn is already running in it anywhere. */
async function claim(id: string): Promise<Run> {
  if (runs.has(id)) throw new HttpError(409, STILL_WORKING)
  // held before anything is awaited, so a second message arriving meanwhile is refused
  const run: Run = { assistant: { id: randomUUID(), role: 'assistant', text: '' }, abort: new AbortController(), listeners: new Set() }
  runs.set(id, run)
  const store = await db()
  let claimed = false
  try {
    // with a shared database, another server process may be running a turn in this conversation
    claimed = await store.claimRun(id, PROCESS_ID)
  } finally {
    if (!claimed) runs.delete(id)
  }
  if (!claimed) throw new HttpError(409, STILL_WORKING)
  run.beat = setInterval(() => void store.beatRun(id, PROCESS_ID).catch(() => undefined), BEAT_MS)
  run.beat.unref()
  return run
}

async function letGo(id: string, run: Run): Promise<void> {
  clearInterval(run.beat)
  await (await db()).releaseRun(id, PROCESS_ID).catch((err) => console.error(`[run ${id}] release failed`, err))
  runs.delete(id)
  unpin(id)
}

/** Runs the turn to its end and stores the outcome. Never throws. */
function drive(
  conv: Conversation,
  run: Run,
  input: { text: string; attachments: FileRef[]; tagged: FileRef[]; resume: boolean },
): void {
  const { assistant } = run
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
        userText: input.text,
        attachments: input.attachments,
        tagged: input.tagged,
        resume: input.resume,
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
    // The process is shutting down: the turn is left marked as in progress, exactly as a crash would leave it,
    // so that it is continued after the restart or by another server.
    if (leaving) return
    // a step still marked running when the turn ends did not finish
    for (const step of assistant.steps ?? []) if (step.status === 'running') step.status = 'error'
    delete conv.turn
    try {
      await saveConversation(conv)
    } catch (err) {
      console.error(`[run ${conv.id}] save failed`, err)
    }
    // what the turn made goes to object storage before the conversation is free for another server
    await syncFiles(conv.id, { force: true, quiet: true })
    // saved once more so other servers see that the chat changed after its files were stored
    await saveConversation(conv).catch(() => undefined)
    await letGo(conv.id, run)
    if (assistant.error) emit({ type: 'error', message: assistant.error })
    emit({ type: 'done', stopped })
    run.listeners.clear()
  })()
}

export async function startRun(
  conv: Conversation,
  text: string,
  attachments: FileRef[],
  tagged: FileRef[] = [],
): Promise<{ userMessage: UiMessage; assistant: UiMessage }> {
  // a turn that was cut off and is waiting to be continued still owns the conversation
  if (conv.turn) throw new HttpError(409, STILL_WORKING)
  const run = await claim(conv.id)
  const userMessage: UiMessage = {
    id: randomUUID(),
    role: 'user',
    text,
    ...(attachments.length ? { attachments } : {}),
    ...(tagged.length ? { tagged } : {}),
  }
  if (conv.messages.length === 0) {
    const line = text.replace(/\s+/g, ' ').trim()
    conv.title = line.length > 48 ? `${line.slice(0, 47)}…` : line || 'New chat'
  }
  conv.messages.push(userMessage, run.assistant)
  conv.turn = { startedAt: Date.now(), resumes: 0 }
  pin(conv)
  drive(conv, run, { text, attachments, tagged, resume: false })
  return { userMessage, assistant: run.assistant }
}

/**
 * Continues a turn that was cut off. Returns what happened, for the log:
 * resumed, gave-up (cut off too many times), nothing (no turn was waiting) or
 * busy (someone else has it).
 */
export async function resumeRun(id: string): Promise<'resumed' | 'gave-up' | 'nothing' | 'busy'> {
  let run: Run
  try {
    run = await claim(id)
  } catch (err) {
    if (err instanceof HttpError) return 'busy'
    throw err
  }
  try {
    const conv = await getConversation(id, true)
    const last = conv.messages[conv.messages.length - 1]
    if (!conv.turn || !last || last.role !== 'assistant') {
      // nothing to continue: a turn that ended cleanly but whose server died before saying so
      await letGo(id, run)
      return 'nothing'
    }
    for (const step of last.steps ?? []) {
      if (step.status === 'running') {
        step.status = 'error'
        step.detail = INTERRUPTED_STEP
      }
    }
    if (conv.turn.resumes >= MAX_RESUMES) {
      settleInterrupted(conv, 'This reply was interrupted by server restarts more than once and was not tried again. Send a message to continue.')
      last.error ??= 'This reply was interrupted by server restarts more than once and was not tried again. Send a message to continue.'
      await saveConversation(conv)
      await letGo(id, run)
      return 'gave-up'
    }
    conv.turn.resumes++
    delete last.error
    delete last.stopped
    run.assistant = last
    pin(conv)
    drive(conv, run, { text: '', attachments: [], tagged: [], resume: true })
    return 'resumed'
  } catch (err) {
    await letGo(id, run)
    throw err
  }
}

/** Stops the turn. For a turn that was cut off and is waiting to be continued, cancels the wait. */
export async function stopRun(conversationId: string): Promise<boolean> {
  const run = runs.get(conversationId)
  if (run) {
    run.abort.abort(new Error('Stopped by the user'))
    return true
  }
  const conv = await getConversation(conversationId, true).catch(() => undefined)
  if (!conv?.turn) return false
  let held: Run
  try {
    held = await claim(conversationId)
  } catch {
    return false // another server is running it: it has to be stopped there
  }
  try {
    const fresh = await getConversation(conversationId, true)
    if (!fresh.turn) return false
    settleInterrupted(fresh)
    const last = fresh.messages[fresh.messages.length - 1]
    if (last?.role === 'assistant') {
      delete last.error
      last.stopped = true
    }
    await saveConversation(fresh)
    return true
  } finally {
    await letGo(conversationId, held)
  }
}

/**
 * Looks for turns that were cut off and continues them: shortly after start,
 * then every half minute. With a shared database this is also how a turn moves
 * to another server when the one running it dies.
 */
export function startRecovery(): void {
  let working = false
  const tick = async (): Promise<void> => {
    if (working || leaving) return
    working = true
    try {
      for (const id of await (await db()).stalledRuns()) {
        if (leaving) break
        try {
          const outcome = await resumeRun(id)
          if (outcome === 'resumed') console.log(`[run ${id}] continuing a turn that was cut off`)
          else if (outcome === 'gave-up') console.warn(`[run ${id}] cut off too many times, not tried again`)
        } catch (err) {
          console.error(`[run ${id}] could not be resumed: ${(err as Error).message}`)
        }
      }
    } catch (err) {
      console.error(`[recovery] ${(err as Error).message}`)
    } finally {
      working = false
    }
  }
  setTimeout(() => void tick(), 1500).unref()
  setInterval(() => void tick(), RECOVERY_MS).unref()
}

/**
 * The process is about to exit: its turns are left marked as in progress and
 * offered for pickup at once, so a restart or deploy costs seconds, not the
 * turn.
 */
export async function handOver(): Promise<void> {
  leaving = true
  for (const run of runs.values()) clearInterval(run.beat)
  if (runs.size) await (await db()).abandonRuns(PROCESS_ID).catch(() => undefined)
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
