/**
 * HeyOffice as an MCP server for other AI apps: POST /mcp, signed with an access key. Every tool here asks this
 * server's own API with the caller's key, so the API and the MCP endpoint can never disagree about what a key may
 * do, and nothing is checked in two places. Stateless: each request stands alone, so any server can answer it.
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import type { IncomingMessage, ServerResponse } from 'node:http'

type Content = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }
interface Outcome {
  content: Content[]
  isError?: boolean
}

const WAIT = { type: 'number', description: 'Seconds to wait for it to finish before answering, 0 to 50. Default 30.' } as const
const CONV = { type: 'string', description: 'Id of the conversation' } as const
const TEXT_TYPES = /\.(txt|md|csv|json|html?|xml|svg|srt|vtt|ya?ml|tsv|log)$/i
const IMAGE_TYPES: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' }
const MAX_INLINE_TEXT = 100_000
const MAX_INLINE_IMAGE = 3 * 1024 * 1024
const MAX_UPLOAD = 8 * 1024 * 1024
const MAX_IMAGES = 4
const MAX_FULL_TOOLS = 8
const firstSentence = (text: string): string => {
  const cut = /^[\s\S]{20,}?[.!?](?=\s|$)/.exec(text.trim())?.[0] ?? text.trim()
  return cut.length > 240 ? `${cut.slice(0, 237)}…` : cut
}

export const PUBLIC_TOOLS = [
  {
    name: 'send_message',
    description:
      'Ask HeyOffice to do something, as a message in a chat: write a document, deck or sheet, research a question, make pictures, video, voice or music, or run a multi-step job. The assistant plans and uses its tools itself, and its reply names the files it made. Without conversation_id a new chat is started. Work that is not finished within wait_seconds carries on: call get_conversation to collect it.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'What to do, with everything the assistant needs to know' },
        conversation_id: { type: 'string', description: 'Continue this chat, so its files and history are used. Leave out to start a new one.' },
        model: { type: 'string', description: 'A model id from list_models. Default: the chat\'s current model (new chats: Auto).' },
        tools: { type: 'array', items: { type: 'string' }, description: 'Tool groups the assistant may use, from list_models. Default: all.' },
        attachments: { type: 'array', items: { type: 'string' }, description: 'Paths of files in this chat to attach, as upload_file or list_files gave them' },
        wait_seconds: WAIT,
      },
      required: ['text'],
    },
  },
  {
    name: 'get_conversation',
    description: 'The state of a chat: whether it is still working, the steps taken so far, the latest reply and the files in it. Waits up to wait_seconds for a running turn to finish.',
    inputSchema: { type: 'object', properties: { conversation_id: CONV, wait_seconds: WAIT, all_messages: { type: 'boolean', description: 'Include every message, not only the last exchange' } }, required: ['conversation_id'] },
    annotations: { readOnlyHint: true },
  },
  { name: 'list_conversations', description: 'The chats of this account, newest first.', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
  { name: 'stop_conversation', description: 'Stop the turn a chat is working on. What it has made so far is kept.', inputSchema: { type: 'object', properties: { conversation_id: CONV }, required: ['conversation_id'] } },
  {
    name: 'delete_conversation',
    description: 'Delete a chat and every file in it. This cannot be undone.',
    inputSchema: { type: 'object', properties: { conversation_id: CONV }, required: ['conversation_id'] },
    annotations: { destructiveHint: true },
  },
  { name: 'list_models', description: 'The models a chat can use and the tool groups it can be given.', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
  { name: 'list_files', description: 'The files in a chat, with size and a download address.', inputSchema: { type: 'object', properties: { conversation_id: CONV }, required: ['conversation_id'] }, annotations: { readOnlyHint: true } },
  {
    name: 'get_file',
    description: 'One file of a chat. Text files come back as text and pictures as pictures; anything else (video, audio, Office files, large files) comes back as a download address, fetched with the same access key in an Authorization header.',
    inputSchema: { type: 'object', properties: { conversation_id: CONV, path: { type: 'string', description: 'Path as list_files gave it' } }, required: ['conversation_id', 'path'] },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'upload_file',
    description: 'Put a file into a chat, to attach to a message or pass to a tool. Give text, or content_base64 for anything else, up to 8 MB. Returns the path the file was saved under.',
    inputSchema: {
      type: 'object',
      properties: { conversation_id: CONV, name: { type: 'string', description: 'File name with extension, such as brief.md or product.jpg' }, text: { type: 'string' }, content_base64: { type: 'string' } },
      required: ['conversation_id', 'name'],
    },
  },
  {
    name: 'get_workspace',
    description: 'Every picture, clip and sound in a chat with how it was made, the request that made it and what it was made from: the data behind the board, timeline and assets views.',
    inputSchema: { type: 'object', properties: { conversation_id: CONV }, required: ['conversation_id'] },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'list_tools',
    description: 'The tools that can be called directly in a chat with call_tool: image generation and editing, video clips, voice, music, motion graphics, captions, assembly, Office documents, web search and page reading. Without names it lists every tool with a one-line description; with names it gives those tools in full, with their input schemas. Read a tool in full before calling it.',
    inputSchema: {
      type: 'object',
      properties: { conversation_id: CONV, names: { type: 'array', items: { type: 'string' }, description: 'Tools to describe in full, up to 8. Leave out for the short list of all tools.' } },
      required: ['conversation_id'],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'call_tool',
    description:
      'Call one HeyOffice tool directly, without the assistant: you choose the tool and its inputs (see list_tools). It runs in the chat\'s files, so paths are paths in that chat and results are saved there. Picture, video, voice and music tools spend the account\'s credit. A call still running after wait_seconds answers with a job id for get_tool_result.',
    inputSchema: {
      type: 'object',
      properties: { conversation_id: CONV, name: { type: 'string', description: 'Tool name from list_tools' }, arguments: { type: 'object', description: 'The tool\'s inputs' }, wait_seconds: WAIT },
      required: ['conversation_id', 'name'],
    },
  },
  {
    name: 'get_tool_result',
    description: 'The result of a call_tool that was still running. A result is handed over once and kept for an hour.',
    inputSchema: { type: 'object', properties: { conversation_id: CONV, job: { type: 'string' }, wait_seconds: WAIT }, required: ['conversation_id', 'job'] },
  },
  { name: 'list_memory', description: 'What HeyOffice remembers about this account across chats.', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
  { name: 'remove_memory', description: 'Forget one remembered item.', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] }, annotations: { destructiveHint: true } },
  { name: 'list_library', description: 'The saved reference pictures of this account (products, characters, styles) that chats can reuse.', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
] as const

const say = (value: unknown): Outcome => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 1) }] })
const fail = (text: string): Outcome => ({ content: [{ type: 'text', text }], isError: true })
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
const seconds = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? Math.min(50, Math.max(0, v)) : 30)
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

interface Api {
  (method: string, path: string, body?: unknown): Promise<{ status: number; json: Record<string, any> }>
  raw(path: string): Promise<Response>
  upload(path: string, bytes: Buffer): Promise<{ status: number; json: Record<string, any> }>
}

/** This server's own API, asked with the caller's key. */
function apiFor(base: string, key: string): Api {
  const headers = { Authorization: `Bearer ${key}` }
  const read = async (r: Response): Promise<{ status: number; json: Record<string, any> }> => ({ status: r.status, json: (await r.json().catch(() => ({}))) as Record<string, any> })
  const api = (async (method: string, path: string, body?: unknown) =>
    read(await fetch(base + path, { method, headers: body === undefined ? headers : { ...headers, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }))) as Api
  api.raw = (path) => fetch(base + path, { headers })
  api.upload = async (path, bytes) => read(await fetch(base + path, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/octet-stream' }, body: new Uint8Array(bytes) }))
  return api
}

const enc = encodeURIComponent

/** What a caller needs from a chat: is it working, what was said last, which files exist. */
async function conversationView(api: Api, publicUrl: string, id: string, wait: number, all: boolean): Promise<Outcome> {
  const until = Date.now() + wait * 1000
  let got = await api('GET', `/api/conversations/${enc(id)}`)
  while (got.status === 200 && got.json.running && Date.now() < until) {
    await sleep(Math.min(1500, Math.max(200, until - Date.now())))
    got = await api('GET', `/api/conversations/${enc(id)}`)
  }
  if (got.status !== 200) return fail(got.json.error ?? `Could not read the conversation (${got.status})`)
  const conv = got.json.conversation as { id: string; title: string; model: string; tools: string[]; messages: Array<Record<string, any>> }
  const brief = (m: Record<string, any>): Record<string, unknown> => ({
    role: m.role,
    text: m.text,
    ...(m.steps?.length ? { steps: m.steps.map((s: Record<string, any>) => `${s.status}: ${s.label}${s.detail ? ` — ${String(s.detail).slice(0, 300)}` : ''}`) } : {}),
    ...(m.files?.length ? { files: m.files.map((f: Record<string, any>) => f.path) } : {}),
  })
  const messages = all ? conv.messages : conv.messages.slice(-2)
  return say({
    conversation_id: conv.id,
    title: conv.title,
    running: got.json.running === true,
    ...(got.json.running ? { note: 'Still working. Call get_conversation again to collect the reply.' } : {}),
    model: conv.model,
    tools: conv.tools,
    messages: messages.map(brief),
    files: (got.json.files as Array<{ path: string; size: number }>).map((f) => ({ path: f.path, size: f.size, url: `${publicUrl}/api/conversations/${conv.id}/file?path=${enc(f.path)}` })),
  })
}

function toolAnswer(json: Record<string, any>): Outcome {
  if (json.status === 'running') return say({ status: 'running', job: json.job, note: 'Still running. Call get_tool_result with this job to collect the result.' })
  const content: Content[] = [{ type: 'text', text: [json.text, json.files?.length ? `Files made or changed: ${json.files.map((f: { path: string }) => f.path).join(', ')}` : ''].filter(Boolean).join('\n\n') || 'Done.' }]
  for (const image of (json.images ?? []).slice(0, MAX_IMAGES)) content.push({ type: 'image', data: image.data, mimeType: image.mimeType })
  return { content, isError: json.isError === true }
}

export async function runPublicTool(api: Api, publicUrl: string, name: string, args: Record<string, unknown>): Promise<Outcome> {
  const id = str(args.conversation_id)
  const needsConversation = !['send_message', 'list_conversations', 'list_models', 'list_memory', 'remove_memory', 'list_library'].includes(name)
  if (needsConversation && !id) return fail('conversation_id is required')
  const check = (r: { status: number; json: Record<string, any> }): Outcome | undefined => (r.status >= 400 ? fail(r.json.error ?? `Request failed (${r.status})`) : undefined)

  if (name === 'send_message') {
    const text = str(args.text)
    if (!text) return fail('text is required')
    let conversation = id
    if (!conversation) {
      const made = await api('POST', '/api/conversations', { model: args.model, tools: args.tools })
      const bad = check(made)
      if (bad) return bad
      conversation = made.json.conversation.id
    }
    const sent = await api('POST', `/api/conversations/${enc(conversation)}/messages`, { text, model: args.model, tools: args.tools, attachments: args.attachments ?? [], tagged: [] })
    const bad = check(sent)
    if (bad) return bad
    return conversationView(api, publicUrl, conversation, seconds(args.wait_seconds), false)
  }
  if (name === 'get_conversation') return conversationView(api, publicUrl, id, typeof args.wait_seconds === 'number' ? seconds(args.wait_seconds) : 0, args.all_messages === true)
  if (name === 'list_conversations') {
    const r = await api('GET', '/api/conversations')
    return check(r) ?? say(r.json.conversations)
  }
  if (name === 'stop_conversation') {
    const r = await api('POST', `/api/conversations/${enc(id)}/stop`)
    return check(r) ?? say(r.json.stopped ? 'Stopped.' : 'It was not working on anything.')
  }
  if (name === 'delete_conversation') {
    const r = await api('DELETE', `/api/conversations/${enc(id)}`)
    return check(r) ?? say('Deleted.')
  }
  if (name === 'list_models') {
    const r = await api('GET', '/api/config')
    return check(r) ?? say({ default_model: r.json.defaultModel, models: (r.json.models as Array<Record<string, unknown>>).map((m) => ({ id: m.id, name: m.name ?? m.label })), tool_groups: r.json.servers })
  }
  if (name === 'list_files') {
    const r = await api('GET', `/api/conversations/${enc(id)}`)
    return check(r) ?? say((r.json.files as Array<{ path: string; size: number }>).map((f) => ({ path: f.path, size: f.size, url: `${publicUrl}/api/conversations/${id}/file?path=${enc(f.path)}` })))
  }
  if (name === 'get_file') {
    const path = str(args.path)
    if (!path) return fail('path is required')
    const url = `/api/conversations/${enc(id)}/file?path=${enc(path)}`
    const link = `Download it from ${publicUrl}${url} with this access key in an Authorization: Bearer header.`
    const ext = path.split('.').pop()?.toLowerCase() ?? ''
    const inline = TEXT_TYPES.test(path) ? MAX_INLINE_TEXT : IMAGE_TYPES[ext] ? MAX_INLINE_IMAGE : 0
    const r = await api.raw(url)
    if (!r.ok) {
      await r.body?.cancel()
      return fail(r.status === 404 ? `There is no file ${path} in this conversation` : `Could not read ${path} (${r.status})`)
    }
    const size = Number(r.headers.get('content-length') ?? 0)
    if (!inline || size > inline) {
      await r.body?.cancel()
      return say(`${path} is ${size} bytes. ${link}`)
    }
    const bytes = Buffer.from(await r.arrayBuffer())
    return IMAGE_TYPES[ext] ? { content: [{ type: 'image', data: bytes.toString('base64'), mimeType: IMAGE_TYPES[ext]! }] } : say(bytes.toString('utf8'))
  }
  if (name === 'upload_file') {
    const fileName = str(args.name)
    if (!fileName) return fail('name is required: the file name with its extension')
    const bytes = typeof args.content_base64 === 'string' ? Buffer.from(args.content_base64, 'base64') : typeof args.text === 'string' ? Buffer.from(args.text, 'utf8') : undefined
    if (!bytes?.length) return fail('Give text or content_base64: the file would be empty')
    if (bytes.length > MAX_UPLOAD) return fail(`The file is ${bytes.length} bytes; uploads through this tool take up to ${MAX_UPLOAD}. Larger files go to POST /api/conversations/<id>/upload.`)
    const r = await api.upload(`/api/conversations/${enc(id)}/upload?name=${enc(fileName)}`, bytes)
    return check(r) ?? say(`Saved as ${r.json.file.path} (${r.json.file.size} bytes)`)
  }
  if (name === 'get_workspace') {
    const r = await api('GET', `/api/conversations/${enc(id)}/workspace`)
    return check(r) ?? say(r.json.items)
  }
  if (name === 'list_tools') {
    const r = await api('GET', `/api/conversations/${enc(id)}/tools`)
    const bad = check(r)
    if (bad) return bad
    const all = r.json.tools as Array<{ name: string; description: string; parameters: unknown }>
    const wanted = Array.isArray(args.names) ? args.names.map(str).filter(Boolean).slice(0, MAX_FULL_TOOLS) : []
    if (wanted.length) {
      const found = all.filter((t) => wanted.includes(t.name))
      const missing = wanted.filter((n) => !found.some((t) => t.name === n))
      return say({ tools: found, ...(missing.length ? { not_found: missing } : {}) })
    }
    // every schema at once is some 70,000 characters, more than a client will take in one answer
    return say({
      tools: all.map((t) => ({ name: t.name, description: firstSentence(t.description) })),
      unavailable: r.json.unavailable,
      note: 'Call list_tools again with names to get a tool\'s full description and input schema before calling it.',
    })
  }
  if (name === 'call_tool') {
    const tool = str(args.name)
    if (!tool) return fail('name is required: a tool name from list_tools')
    const r = await api('POST', `/api/conversations/${enc(id)}/tools/call`, { name: tool, arguments: args.arguments ?? {}, wait_seconds: seconds(args.wait_seconds) })
    return check(r) ?? toolAnswer(r.json)
  }
  if (name === 'get_tool_result') {
    const job = str(args.job)
    if (!job) return fail('job is required')
    const r = await api('GET', `/api/conversations/${enc(id)}/tools/jobs/${enc(job)}?wait_seconds=${seconds(args.wait_seconds)}`)
    return check(r) ?? toolAnswer(r.json)
  }
  if (name === 'list_memory') {
    const r = await api('GET', '/api/memory')
    return check(r) ?? say(r.json.memories)
  }
  if (name === 'remove_memory') {
    const memory = str(args.id)
    if (!memory) return fail('id is required')
    const r = await api('DELETE', `/api/memory/${enc(memory)}`)
    return check(r) ?? say('Forgotten.')
  }
  if (name === 'list_library') {
    const r = await api('GET', '/api/library')
    return check(r) ?? say(r.json)
  }
  return fail(`Unknown tool: ${name}`)
}

const INSTRUCTIONS =
  'HeyOffice makes documents, decks, sheets, pictures, video, voice, music and motion graphics. Two ways to use it. send_message hands a job to its assistant, which plans and uses the tools itself: the simple way, and the right one for anything with several steps. call_tool runs one tool with inputs you choose: for when you know exactly which piece you want. Either way the work lives in a conversation, which holds the files; start one with send_message, then list_files, get_file or get_workspace to collect results. Long work does not block: an answer that says it is still running names what to call next.'

/** Answers one MCP request. `base` is this server's own address; `publicUrl` is the one callers reach it by. */
export async function handlePublicMcp(req: IncomingMessage, res: ServerResponse, body: unknown, key: string, base: string, publicUrl: string): Promise<void> {
  const server = new Server({ name: 'heyoffice', version: '1.0.0' }, { capabilities: { tools: {} }, instructions: INSTRUCTIONS })
  const api = apiFor(base, key)
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: PUBLIC_TOOLS as unknown as Array<Record<string, unknown>> }) as never)
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    try {
      return (await runPublicTool(api, publicUrl, request.params.name, (request.params.arguments ?? {}) as Record<string, unknown>)) as never
    } catch (err) {
      console.error(err)
      return fail('HeyOffice could not complete that call') as never
    }
  })
  // plain JSON answers and no session: a request needs nothing a previous one left behind
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
  res.on('close', () => {
    void transport.close()
    void server.close()
  })
  await server.connect(transport)
  await transport.handleRequest(req, res, body)
}
