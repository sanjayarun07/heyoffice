/**
 * Calling one tool directly, without a chat turn: the way a program (through the API or the MCP endpoint) makes a
 * picture, a clip or a document itself. The tool runs in the conversation's own files folder, exactly as it does
 * for the assistant. A call that takes longer than the caller wants to wait carries on as a job to ask about later.
 */
import { randomUUID } from 'node:crypto'
import { syncFiles } from './filesync'
import { SERVERS, getToolset, type ToolImage } from './mcp'
import { HttpError, filesDir, scanFiles } from './store'
import { fileUrl, notify } from './webhooks'
import { isMature } from './mature'
import type { Conversation } from './types'

export interface DirectTool {
  name: string
  description: string
  parameters: unknown
}

export interface DirectResult {
  status: 'done'
  text: string
  isError: boolean
  images: ToolImage[]
  /** files of the conversation that the call made or changed */
  files: Array<{ path: string; size: number; mtime: number }>
}

export type DirectAnswer = DirectResult | { status: 'running'; job: string }

interface Job {
  conversationId: string
  startedAt: number
  result?: DirectResult
  done: Promise<void>
}

const ALL_SERVERS = SERVERS.map((s) => s.id)
export const MAX_WAIT_SECONDS = 50
const MAX_JOBS_PER_CONVERSATION = 4
const MAX_JOBS = 200
const KEEP_RESULT_MS = 60 * 60 * 1000
const jobs = new Map<string, Job>()

function forget(): void {
  const now = Date.now()
  for (const [id, job] of jobs) if (job.result && now - job.startedAt > KEEP_RESULT_MS) jobs.delete(id)
}

export async function listDirectTools(conv: Conversation): Promise<{ tools: DirectTool[]; unavailable: string[] }> {
  const toolset = await getToolset(conv.id, ALL_SERVERS, await isMature(conv))
  try {
    return {
      tools: toolset.tools.map((t) => ({ name: t.function.name, description: t.function.description, parameters: t.function.parameters })),
      unavailable: toolset.unavailable.map((u) => `${u.label}: ${u.reason}`),
    }
  } finally {
    toolset.release()
  }
}

async function run(conv: Conversation, name: string, args: Record<string, unknown>): Promise<DirectResult> {
  const before = await scanFiles(conv.id)
  const toolset = await getToolset(conv.id, ALL_SERVERS, await isMature(conv))
  try {
    if (!toolset.tools.some((t) => t.function.name === name)) {
      const missing = toolset.unavailable.length ? ` Not reachable right now: ${toolset.unavailable.map((u) => u.label).join(', ')}.` : ''
      return { status: 'done', text: `There is no tool called ${name}.${missing} List the tools to see the names.`, isError: true, images: [], files: [] }
    }
    const outcome = await toolset.call(name, args)
    const after = await scanFiles(conv.id)
    const files = [...after]
      .filter(([path, f]) => {
        const was = before.get(path)
        return !was || was.mtime !== f.mtime || was.size !== f.size
      })
      .map(([path, f]) => ({ path, ...f }))
    // The conversation itself is not saved here: a chat turn may have run meanwhile, and this copy of it would
    // write over that turn's messages. The files are pushed to object storage, as after an upload.
    if (files.length) await syncFiles(conv.id, { force: true, quiet: true })
    // some tools answer with the file's full path on this server: a caller gets the path inside the chat, which is
    // what every other call takes, and does not learn how the server's disk is laid out
    const root = filesDir(conv.id)
    const text = outcome.text.split(`${root}/`).join('').split(root).join('.')
    return { status: 'done', text, isError: outcome.isError, images: outcome.images, files }
  } finally {
    toolset.release()
  }
}

/** Starts the call and waits up to `waitSeconds` for it. */
export async function callDirectTool(conv: Conversation, name: string, args: Record<string, unknown>, waitSeconds: number): Promise<DirectAnswer> {
  forget()
  const mine = [...jobs.values()].filter((j) => j.conversationId === conv.id && !j.result).length
  if (mine >= MAX_JOBS_PER_CONVERSATION)
    throw new HttpError(429, `This conversation already has ${MAX_JOBS_PER_CONVERSATION} tool calls running. Wait for one to finish.`)
  if (jobs.size >= MAX_JOBS) throw new HttpError(429, 'Too many tool calls are waiting to be collected. Try again shortly.')
  const id = randomUUID()
  const job: Job = { conversationId: conv.id, startedAt: Date.now(), done: Promise.resolve() }
  job.done = run(conv, name, args)
    .catch((err: unknown): DirectResult => {
      if (!(err instanceof HttpError)) console.error(err)
      return { status: 'done', text: err instanceof Error ? err.message : String(err), isError: true, images: [], files: [] }
    })
    .then((result) => {
      job.result = result
      notify(conv.userId, 'tool.completed', {
        conversation: { id: conv.id, title: conv.title },
        job: id,
        tool: name,
        status: result.isError ? 'failed' : 'completed',
        text: result.text.slice(0, 4000),
        files: result.files.map((f) => ({ path: f.path, size: f.size, url: fileUrl(conv.id, f.path) })),
      })
    })
  jobs.set(id, job)
  return waitFor(id, conv.id, waitSeconds)
}

/** The result of a call that was still running, waiting up to `waitSeconds` more. A collected result is forgotten. */
export function directJob(id: string, conversationId: string, waitSeconds: number): Promise<DirectAnswer> {
  return waitFor(id, conversationId, waitSeconds)
}

async function waitFor(id: string, conversationId: string, waitSeconds: number): Promise<DirectAnswer> {
  const job = jobs.get(id)
  if (!job || job.conversationId !== conversationId)
    throw new HttpError(404, 'No such tool call. Results are kept for an hour, are handed over once, and do not survive a server restart.')
  const wait = Math.min(MAX_WAIT_SECONDS, Math.max(0, waitSeconds)) * 1000
  let timer: NodeJS.Timeout | undefined
  await Promise.race([job.done, new Promise<void>((resolve) => (timer = setTimeout(resolve, wait)))])
  clearTimeout(timer)
  if (!job.result) return { status: 'running', job: id }
  jobs.delete(id)
  return job.result
}
