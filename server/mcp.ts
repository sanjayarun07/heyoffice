import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { GENOFFICE_CLI, MAX_LIVE_MCP, MCP_IDLE_MS, PROJECT_ROOT } from './config'
import { filesDir } from './store'

/**
 * A tool server the agent can use. GenOffice is built in; more (a video or audio
 * pipeline, a search server) are added in tool-servers.json at the project root,
 * with no change to the agent loop.
 */
export interface ToolServer {
  id: string
  label: string
  /** one line shown in the UI */
  description?: string
  transport: 'stdio' | 'http'
  command?: string
  args?: string[]
  env?: Record<string, string>
  /** working directory of a stdio server that is not started per conversation */
  cwd?: string
  url?: string
  /** name of the environment variable that holds a bearer token for an http server */
  tokenEnv?: string
  /** conversation: one process per conversation, started in its files folder. shared: one for the whole app. */
  scope: 'conversation' | 'shared'
  /** names the model is not given */
  hidden?: string[]
  /** tool names are exposed as `<id>__<name>` unless this is false */
  prefix?: boolean
  /** its calls do not depend on each other, so several asked for in one step may run at the same time */
  parallel?: boolean
  /** most tool calls in flight at once across every conversation; the rest wait their turn */
  maxConcurrent?: number
}

const TSX_LOADER = pathToFileURL(join(PROJECT_ROOT, 'node_modules/tsx/dist/loader.mjs')).href

const BUILT_IN: ToolServer[] = [
  {
    id: 'genoffice',
    label: 'Documents',
    description: 'Create, read, edit and render Word, Excel, PowerPoint and PDF files',
    transport: 'stdio',
    command: GENOFFICE_CLI,
    // compact schemas: the three *_apply tools otherwise advertise ~60 KB of op schema on every request
    args: ['mcp', '--compact-schemas'],
    scope: 'conversation',
    // `open` and `selection` act on the desktop app's window, which is the user's call
    hidden: ['open', 'selection'],
    prefix: false,
    // a render or PDF export starts its own hidden GenOffice process (about 3 s and a few hundred MB each)
    maxConcurrent: 4,
  },
  {
    id: 'web',
    label: 'Web',
    description: 'Search the web and read pages, for current or checkable information',
    transport: 'stdio',
    command: process.execPath,
    args: ['--import', 'tsx', join(PROJECT_ROOT, 'server/tools/web.ts')],
    cwd: PROJECT_ROOT,
    scope: 'shared',
    prefix: false,
    parallel: true,
    maxConcurrent: 6,
  },
  {
    id: 'images',
    label: 'Images',
    description: 'Create images and edit them, keeping each version in the chat',
    transport: 'stdio',
    command: process.execPath,
    // the loader by absolute path: this server runs in the conversation's folder, which may be outside the project
    args: ['--import', TSX_LOADER, join(PROJECT_ROOT, 'server/tools/images.ts')],
    scope: 'conversation',
    prefix: false,
    parallel: true,
    // each call holds an image model for 5 to 30 seconds
    maxConcurrent: 4,
  },
  {
    id: 'media',
    label: 'Video',
    description: 'Make video clips and voiceovers, and assemble them into a finished video',
    transport: 'stdio',
    command: process.execPath,
    args: ['--import', TSX_LOADER, join(PROJECT_ROOT, 'server/tools/media.ts')],
    scope: 'conversation',
    prefix: false,
    parallel: true,
    // a clip holds a video model for one to three minutes
    maxConcurrent: 4,
  },
]

function loadServers(): ToolServer[] {
  const file = join(PROJECT_ROOT, 'tool-servers.json')
  if (!existsSync(file)) return BUILT_IN
  try {
    const extra = JSON.parse(readFileSync(file, 'utf8')) as ToolServer[]
    const valid = extra.filter(
      (s) =>
        /^[a-z0-9_-]+$/.test(s.id ?? '') &&
        !BUILT_IN.some((b) => b.id === s.id) &&
        (s.transport === 'stdio' ? !!s.command : s.transport === 'http' && !!s.url),
    )
    return [...BUILT_IN, ...valid.map((s) => ({ ...s, scope: s.scope ?? 'shared' }))]
  } catch (err) {
    console.error(`tool-servers.json ignored: ${(err as Error).message}`)
    return BUILT_IN
  }
}

export const SERVERS = loadServers()

export interface ToolDef {
  type: 'function'
  function: { name: string; description: string; parameters: unknown }
}

export interface ToolImage {
  mimeType: string
  data: string
}

export interface ToolOutcome {
  text: string
  images: ToolImage[]
  isError: boolean
}

interface Conn {
  server: ToolServer
  client: Client
  tools: ToolDef[]
  /** exposed name -> the server's own tool name */
  names: Map<string, string>
  /** exposed names of tools their server marks as changing nothing */
  readOnly: Set<string>
  instructions: string
  lastUsed: number
  busy: number
  /** turns that are using this process right now, between tool calls as well as during them */
  held: number
}

const conns = new Map<string, Promise<Conn>>()

/** Per-server gate: at most maxConcurrent calls run, later ones queue in order; a stopped turn leaves the queue. */
const gates = new Map<string, { active: number; waiting: Array<() => void> }>()

async function gated<T>(server: ToolServer, signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> {
  const max = server.maxConcurrent
  if (!max) return run()
  let gate = gates.get(server.id)
  if (!gate) gates.set(server.id, (gate = { active: 0, waiting: [] }))
  if (gate.active >= max) {
    await new Promise<void>((resolve, reject) => {
      const g = gate!
      const go = (): void => {
        signal?.removeEventListener('abort', cancel)
        resolve()
      }
      const cancel = (): void => {
        const i = g.waiting.indexOf(go)
        if (i >= 0) g.waiting.splice(i, 1)
        reject(signal!.reason)
      }
      signal?.addEventListener('abort', cancel, { once: true })
      g.waiting.push(go)
    })
  } else gate.active++
  try {
    return await run()
  } finally {
    // hand the slot straight to the next waiter, or free it
    const next = gate.waiting.shift()
    if (next) next()
    else gate.active--
  }
}

/** the servers that call image and video models: a chat in the mature lane gets its own processes of these */
const LANE_SERVERS = new Set(['images', 'media'])
const inLane = (server: ToolServer, mature: boolean): boolean => mature && server.scope === 'conversation' && LANE_SERVERS.has(server.id)

function keyOf(server: ToolServer, conversationId: string, mature = false): string {
  // the chat's id stays last: closing a chat finds its processes by that ending
  return server.scope === 'conversation' ? `${server.id}${inLane(server, mature) ? '+mature' : ''}:${conversationId}` : server.id
}

async function connect(server: ToolServer, conversationId: string, mature = false): Promise<Conn> {
  const client = new Client({ name: 'heyoffice', version: '0.1.0' })
  if (server.transport === 'stdio') {
    const env: Record<string, string> = {}
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v
    Object.assign(env, server.env)
    // never inherited from the shell that started the app: only a chat in the lane gets it
    delete env.HEYOFFICE_MATURE
    if (inLane(server, mature)) env.HEYOFFICE_MATURE = '1'
    let cwd: string | undefined = server.cwd
    if (server.scope === 'conversation') {
      cwd = filesDir(conversationId)
      await mkdir(cwd, { recursive: true })
      // GenOffice confines every tool to the folders listed here
      if (server.id === 'genoffice') env.GENOFFICE_ALLOWED_ROOTS = cwd
    }
    await client.connect(
      new StdioClientTransport({
        command: server.command!,
        args: server.args ?? [],
        cwd,
        env,
        stderr: 'ignore',
      }),
    )
  } else {
    const token = server.tokenEnv ? process.env[server.tokenEnv] : undefined
    await client.connect(
      new StreamableHTTPClientTransport(new URL(server.url!), {
        requestInit: token ? { headers: { Authorization: `Bearer ${token}` } } : undefined,
      }),
    )
  }
  const hidden = new Set(server.hidden ?? [])
  const names = new Map<string, string>()
  const readOnly = new Set<string>()
  const tools: ToolDef[] = []
  try {
    let cursor: string | undefined
    do {
      const page = await client.listTools(cursor ? { cursor } : undefined)
      for (const t of page.tools) {
        if (hidden.has(t.name)) continue
        const exposed = server.prefix === false ? t.name : `${server.id}__${t.name}`
        names.set(exposed, t.name)
        if (t.annotations?.readOnlyHint === true) readOnly.add(exposed)
        tools.push({
          type: 'function',
          function: { name: exposed, description: t.description ?? '', parameters: t.inputSchema },
        })
      }
      cursor = page.nextCursor
    } while (cursor)
  } catch (err) {
    // the process started but cannot be used: without this it would keep running, one more for every retry
    await client.close().catch(() => undefined)
    throw err
  }
  return {
    server,
    client,
    tools,
    names,
    readOnly,
    instructions: client.getInstructions() ?? '',
    lastUsed: Date.now(),
    busy: 0,
    held: 0,
  }
}

function getConn(server: ToolServer, conversationId: string, mature = false): Promise<Conn> {
  const key = keyOf(server, conversationId, mature)
  let pending = conns.get(key)
  if (!pending) {
    const mine = (pending = connect(server, conversationId, mature))
    conns.set(key, mine)
    mine.then(
      (c) => {
        // a tool process that exits is forgotten, so the next turn starts a new one instead of failing forever
        c.client.onclose = () => {
          if (conns.get(key) === mine) conns.delete(key)
        }
      },
      () => {
        if (conns.get(key) === mine) conns.delete(key)
      },
    )
    void evict(key)
  }
  return pending
}

export interface Toolset {
  tools: ToolDef[]
  /** ids of the servers that are connected for this turn */
  serverIds: string[]
  /** each connected server's own usage notes, for the system prompt */
  instructions: Array<{ label: string; text: string }>
  /** servers that could not be reached, reported to the user rather than failing the turn */
  unavailable: Array<{ label: string; reason: string }>
  call(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolOutcome>
  /** whether calls to this tool may run alongside other calls of the same step */
  parallel(name: string): boolean
  /** whether the tool only looks: its server marks it as changing nothing */
  readOnly(name: string): boolean
  /** The turn is over: its tool processes may be closed when idle. Until then they are kept alive. */
  release(): void
}

/** Connects the servers enabled for this turn. No enabled server gives an empty toolset: plain text chat. */
export async function getToolset(conversationId: string, enabled: string[], mature = false): Promise<Toolset> {
  const wanted = SERVERS.filter((s) => enabled.includes(s.id))
  // each process is held from the moment it is ready: while a slower one is still starting, an unheld one
  // could be closed as idle by another chat and this turn would be left with a dead connection
  const settled = await Promise.allSettled(
    wanted.map((s) =>
      getConn(s, conversationId, mature).then((c) => {
        c.held++
        c.lastUsed = Date.now()
        return c
      }),
    ),
  )
  const live: Conn[] = []
  const unavailable: Toolset['unavailable'] = []
  settled.forEach((r, i) => {
    if (r.status === 'fulfilled') live.push(r.value)
    else unavailable.push({ label: wanted[i]!.label, reason: (r.reason as Error).message })
  })
  const owner = new Map<string, Conn>()
  // held for the whole turn: a process that is idle between two model rounds is still in use
  let released = false
  for (const c of live) {
    for (const name of c.names.keys()) if (!owner.has(name)) owner.set(name, c)
  }
  return {
    serverIds: live.map((c) => c.server.id),
    tools: live.flatMap((c) => c.tools.filter((t) => owner.get(t.function.name) === c)),
    instructions: live
      .filter((c) => c.instructions)
      .map((c) => ({ label: c.server.label, text: c.instructions })),
    unavailable,
    parallel: (name) => owner.get(name)?.server.parallel === true,
    readOnly: (name) => owner.get(name)?.readOnly.has(name) === true,
    release() {
      if (released) return
      released = true
      for (const c of live) {
        c.held--
        c.lastUsed = Date.now()
      }
    },
    async call(name, args, signal) {
      const conn = owner.get(name)
      if (!conn) return { text: `Unknown tool: ${name}`, images: [], isError: true }
      conn.busy++
      try {
        const result = await gated(conn.server, signal, () =>
          conn.client.callTool(
            { name: conn.names.get(name)!, arguments: args },
            undefined,
            // renders, deck builds and media jobs can take minutes
            { signal, timeout: 15 * 60 * 1000, resetTimeoutOnProgress: true },
          ),
        )
        const texts: string[] = []
        const images: ToolImage[] = []
        const content = Array.isArray(result.content) ? result.content : []
        for (const part of content as Array<Record<string, unknown>>) {
          if (part.type === 'text' && typeof part.text === 'string') texts.push(part.text)
          else if (part.type === 'image' && typeof part.data === 'string')
            images.push({ mimeType: String(part.mimeType ?? 'image/png'), data: part.data })
        }
        return { text: texts.join('\n'), images, isError: result.isError === true }
      } finally {
        conn.busy--
        conn.lastUsed = Date.now()
      }
    },
  }
}

/** Calls one GenOffice tool outside a model turn (previews, "open in GenOffice"). */
export async function callGenOffice(
  conversationId: string,
  name: string,
  args: Record<string, unknown>,
  /**
   * Aborted when nobody wants the result any more: a call still waiting its turn leaves the queue. One that has
   * started runs to its end, because GenOffice finishes a render whether or not it is told to stop.
   */
  signal?: AbortSignal,
): Promise<ToolOutcome> {
  const conn = await getConn(BUILT_IN[0]!, conversationId)
  signal?.throwIfAborted()
  conn.busy++
  try {
    const result = await gated(conn.server, signal, () =>
      conn.client.callTool({ name, arguments: args }, undefined, { timeout: 5 * 60 * 1000 }),
    )
    const content = (Array.isArray(result.content) ? result.content : []) as Array<
      Record<string, unknown>
    >
    return {
      text: content
        .filter((p) => p.type === 'text')
        .map((p) => String(p.text))
        .join('\n'),
      images: [],
      isError: result.isError === true,
    }
  } finally {
    conn.busy--
    conn.lastUsed = Date.now()
  }
}

async function close(key: string): Promise<void> {
  const pending = conns.get(key)
  if (!pending) return
  conns.delete(key)
  try {
    await (await pending).client.close()
  } catch {
    // already gone
  }
}

/**
 * Keeps at most MAX_LIVE_MCP per-conversation processes when it can: the least recently used idle one goes
 * first. Processes a running turn holds are never closed, so many chats working at once go over the number.
 */
async function evict(keep: string): Promise<void> {
  const perConversation = [...conns.keys()].filter((k) => k.includes(':'))
  if (perConversation.length <= MAX_LIVE_MCP) return
  const idle: Array<[string, number]> = []
  for (const key of perConversation) {
    if (key === keep) continue
    const c = await conns.get(key)?.catch(() => undefined)
    if (c && c.busy === 0 && c.held === 0) idle.push([key, c.lastUsed])
  }
  idle.sort((a, b) => a[1] - b[1])
  let over = perConversation.length - MAX_LIVE_MCP
  while (over-- > 0 && idle.length) await close(idle.shift()![0])
}

const sweeper = setInterval(() => {
  const now = Date.now()
  for (const [key, pending] of conns) {
    if (!key.includes(':')) continue
    void pending
      .then((c) => {
        if (c.busy === 0 && c.held === 0 && now - c.lastUsed > MCP_IDLE_MS) return close(key)
      })
      .catch(() => undefined)
  }
}, 60_000)
sweeper.unref()

export async function closeConversation(conversationId: string): Promise<void> {
  await Promise.all(
    [...conns.keys()].filter((k) => k.endsWith(`:${conversationId}`)).map(close),
  )
}

export async function closeAll(): Promise<void> {
  await Promise.all([...conns.keys()].map(close))
}
