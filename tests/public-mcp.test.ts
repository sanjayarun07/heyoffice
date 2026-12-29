import { describe, expect, it } from 'vitest'
import { PUBLIC_TOOLS, runPublicTool } from '../server/public-mcp'

type Reply = { status: number; json: Record<string, unknown> }
function fakeApi(answers: Record<string, Reply | ((body: unknown) => Reply)>) {
  const calls: Array<{ method: string; path: string; body?: unknown }> = []
  const api = (async (method: string, path: string, body?: unknown) => {
    calls.push({ method, path, body })
    const hit = answers[`${method} ${path}`]
    if (!hit) return { status: 404, json: { error: 'Not found' } }
    return typeof hit === 'function' ? hit(body) : hit
  }) as never as Parameters<typeof runPublicTool>[0]
  api.raw = async (path: string) => {
    calls.push({ method: 'RAW', path })
    const hit = answers[`RAW ${path}`] as Reply | undefined
    if (!hit) return new Response('', { status: 404 })
    const body = hit.json.body as string
    return new Response(body, { status: 200, headers: { 'content-length': String(Buffer.byteLength(body)) } })
  }
  api.upload = async (path: string, bytes: Buffer) => {
    calls.push({ method: 'UPLOAD', path, body: bytes.toString('utf8') })
    return { status: 201, json: { file: { path: 'notes.md', size: bytes.length } } }
  }
  return { api, calls }
}
const text = (r: Awaited<ReturnType<typeof runPublicTool>>): string => (r.content[0] as { text: string }).text
const PUBLIC = 'https://office.example'

describe('the MCP endpoint\'s tools', () => {
  it('names every tool once and describes its inputs', () => {
    const names = PUBLIC_TOOLS.map((t) => t.name)
    expect(new Set(names).size).toBe(names.length)
    for (const t of PUBLIC_TOOLS) {
      expect(t.description.length).toBeGreaterThan(20)
      expect(t.inputSchema.type).toBe('object')
    }
  })

  it('starts a chat for a message with no conversation, sends it and reports the reply and files', async () => {
    const { api, calls } = fakeApi({
      'POST /api/conversations': { status: 201, json: { conversation: { id: 'c1' } } },
      'POST /api/conversations/c1/messages': { status: 202, json: {} },
      'GET /api/conversations/c1': {
        status: 200,
        json: {
          running: false,
          conversation: { id: 'c1', title: 'T', model: 'auto-model', tools: [], messages: [{ role: 'user', text: 'old' }, { role: 'user', text: 'hi' }, { role: 'assistant', text: 'done', files: [{ path: 'a b.docx' }], steps: [{ status: 'ok', label: 'create docx', detail: 'Saved' }] }] },
          files: [{ path: 'a b.docx', size: 10 }],
        },
      },
    })
    const out = JSON.parse(text(await runPublicTool(api, PUBLIC, 'send_message', { text: ' hi ', wait_seconds: 0 })))
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(['POST /api/conversations', 'POST /api/conversations/c1/messages', 'GET /api/conversations/c1'])
    expect(calls[1]!.body).toMatchObject({ text: 'hi', attachments: [], tagged: [] })
    expect(out).toMatchObject({ conversation_id: 'c1', running: false })
    expect(out.messages).toHaveLength(2)
    expect(out.messages[1]).toMatchObject({ text: 'done', files: ['a b.docx'], steps: ['ok: create docx — Saved'] })
    expect(out.files[0].url).toBe('https://office.example/api/conversations/c1/file?path=a%20b.docx')
  })

  it('says so when the work is still running, and passes the API\'s own refusals on', async () => {
    const { api } = fakeApi({
      'POST /api/conversations/c1/messages': { status: 409, json: { error: 'This conversation is still working on the last message' } },
      'GET /api/conversations/c2': { status: 200, json: { running: true, conversation: { id: 'c2', title: 'T', model: 'm', tools: [], messages: [] }, files: [] } },
    })
    const busy = await runPublicTool(api, PUBLIC, 'send_message', { text: 'again', conversation_id: 'c1' })
    expect(busy.isError).toBe(true)
    expect(text(busy)).toContain('still working')
    const view = JSON.parse(text(await runPublicTool(api, PUBLIC, 'get_conversation', { conversation_id: 'c2' })))
    expect(view).toMatchObject({ running: true, note: expect.stringContaining('get_conversation') })
    expect((await runPublicTool(api, PUBLIC, 'get_conversation', { conversation_id: 'other' })).isError).toBe(true)
  })

  it('needs a conversation for the tools that work inside one', async () => {
    const { api, calls } = fakeApi({})
    for (const name of ['get_file', 'call_tool', 'list_tools', 'upload_file', 'delete_conversation']) {
      const r = await runPublicTool(api, PUBLIC, name, {})
      expect(r.isError).toBe(true)
      expect(text(r)).toContain('conversation_id')
    }
    expect(calls).toHaveLength(0)
  })

  it('returns text files as text and other files as an address', async () => {
    const { api } = fakeApi({
      'RAW /api/conversations/c1/file?path=notes.md': { status: 200, json: { body: '# hello' } },
      'RAW /api/conversations/c1/file?path=videos%2Fa.mp4': { status: 200, json: { body: 'xxxx' } },
    })
    expect(text(await runPublicTool(api, PUBLIC, 'get_file', { conversation_id: 'c1', path: 'notes.md' }))).toBe('# hello')
    const video = text(await runPublicTool(api, PUBLIC, 'get_file', { conversation_id: 'c1', path: 'videos/a.mp4' }))
    expect(video).toContain('https://office.example/api/conversations/c1/file?path=videos%2Fa.mp4')
    expect((await runPublicTool(api, PUBLIC, 'get_file', { conversation_id: 'c1', path: 'gone.md' })).isError).toBe(true)
  })

  it('uploads text, and refuses an empty or oversized file before sending anything', async () => {
    const { api, calls } = fakeApi({})
    expect(text(await runPublicTool(api, PUBLIC, 'upload_file', { conversation_id: 'c1', name: 'notes.md', text: 'hi' }))).toContain('notes.md')
    expect(calls[0]).toMatchObject({ method: 'UPLOAD', path: '/api/conversations/c1/upload?name=notes.md', body: 'hi' })
    expect((await runPublicTool(api, PUBLIC, 'upload_file', { conversation_id: 'c1', name: 'x.bin' })).isError).toBe(true)
    const big = await runPublicTool(api, PUBLIC, 'upload_file', { conversation_id: 'c1', name: 'x.bin', text: 'x'.repeat(9 * 1024 * 1024) })
    expect(big.isError).toBe(true)
    expect(calls).toHaveLength(1)
  })

  it('lists tools briefly, and in full only the ones asked for', async () => {
    const long = 'Makes a picture from a description. ' + 'More detail. '.repeat(400)
    const { api } = fakeApi({
      'GET /api/conversations/c1/tools': { status: 200, json: { unavailable: [], tools: [{ name: 'generate_image', description: long, parameters: { type: 'object', properties: { prompt: {} } } }, { name: 'trim_video', description: 'Cut a clip.', parameters: { type: 'object' } }] } },
    })
    const brief = text(await runPublicTool(api, PUBLIC, 'list_tools', { conversation_id: 'c1' }))
    expect(brief.length).toBeLessThan(600)
    expect(JSON.parse(brief).tools).toEqual([{ name: 'generate_image', description: 'Makes a picture from a description.' }, { name: 'trim_video', description: 'Cut a clip.' }])
    const full = JSON.parse(text(await runPublicTool(api, PUBLIC, 'list_tools', { conversation_id: 'c1', names: ['generate_image', 'nope'] })))
    expect(full.tools).toHaveLength(1)
    expect(full.tools[0].parameters.properties).toHaveProperty('prompt')
    expect(full.not_found).toEqual(['nope'])
  })

  it('hands a finished tool call back with its pictures, and a running one as a job', async () => {
    const { api } = fakeApi({
      'POST /api/conversations/c1/tools/call': (body) =>
        (body as { name: string }).name === 'slow'
          ? { status: 202, json: { status: 'running', job: 'j1' } }
          : { status: 200, json: { status: 'done', text: 'Saved', isError: false, files: [{ path: 'images/a.png' }], images: Array.from({ length: 6 }, () => ({ mimeType: 'image/png', data: 'AAAA' })) } },
    })
    const done = await runPublicTool(api, PUBLIC, 'call_tool', { conversation_id: 'c1', name: 'generate_image', arguments: { prompt: 'x' } })
    expect(text(done)).toContain('Files made or changed: images/a.png')
    expect(done.content.filter((c) => c.type === 'image')).toHaveLength(4)
    const running = JSON.parse(text(await runPublicTool(api, PUBLIC, 'call_tool', { conversation_id: 'c1', name: 'slow' })))
    expect(running).toMatchObject({ status: 'running', job: 'j1' })
  })
})
