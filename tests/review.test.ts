import { afterEach, describe, expect, it, vi } from 'vitest'
import { DROPPED_RESULT, EMPTY_REPLY, fitHistory, runLoop } from '../server/loop'
import { htmlToText } from '../server/tools/web-lib'
import type { LlmMessage } from '../server/types'

process.env.HEYCHAT_GATEWAY_KEY = 'test-key'
const { streamCompletion, GatewayError } = await import('../server/gateway')

const line = (delta: unknown, finish: string | null = null) =>
  `data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }] })}\n\n`

function sse(body: string): Response {
  return new Response(new TextEncoder().encode(body), { status: 200 })
}
const run = (extra: Partial<Parameters<typeof streamCompletion>[0]> = {}) =>
  streamCompletion({ model: 'm', messages: [], tools: [], signal: new AbortController().signal, onText: () => undefined, ...extra })

afterEach(() => vi.unstubAllGlobals())

describe('tool calls from providers that number them badly', () => {
  it('keeps two calls apart when both arrive with index 0', async () => {
    const body =
      line({ tool_calls: [{ index: 0, id: 'a', function: { name: 'one', arguments: '{"x":1}' } }] }) +
      line({ tool_calls: [{ index: 0, id: 'b', function: { name: 'two', arguments: '{"y":2}' } }] }) +
      line({}, 'tool_calls')
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sse(body)))
    const result = await run()
    expect(result.toolCalls.map((c) => [c.id, c.function.name, c.function.arguments])).toEqual([
      ['a', 'one', '{"x":1}'],
      ['b', 'two', '{"y":2}'],
    ])
  })

  it('keeps a call that arrives with no index at all', async () => {
    const body =
      line({ tool_calls: [{ id: 'a', function: { name: 'one', arguments: '{"x"' } }] }) +
      line({ tool_calls: [{ function: { arguments: ':1}' } }] }) +
      line({ tool_calls: [{ id: 'b', function: { name: 'two', arguments: '{}' } }] })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sse(body)))
    const result = await run()
    expect(result.toolCalls.map((c) => [c.function.name, c.function.arguments])).toEqual([
      ['one', '{"x":1}'],
      ['two', '{}'],
    ])
  })
})

describe('a gateway that goes quiet', () => {
  it('gives up on a stream that stops sending, with a message that says so', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (_url: string, init: RequestInit) => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(line({ content: 'Hi' })))
            init.signal!.addEventListener('abort', () => controller.error(init.signal!.reason))
          },
        })
        return new Response(body, { status: 200 })
      }),
    )
    const started = Date.now()
    await expect(run({ idleMs: 80 })).rejects.toThrow(GatewayError)
    expect(Date.now() - started).toBeLessThan(2000)
  })

  it('still reports a stop by the person as a stop, not as a quiet gateway', async () => {
    const abort = new AbortController()
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(
        (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason))),
      ),
    )
    setTimeout(() => abort.abort(new Error('Stopped by the user')), 20)
    await expect(run({ signal: abort.signal, idleMs: 5000 })).rejects.toThrow('Stopped by the user')
  })
})

describe('fitHistory', () => {
  const tool = (id: string, size: number): LlmMessage => ({ role: 'tool', tool_call_id: id, content: 'x'.repeat(size) })

  it('leaves a conversation under the budget alone', () => {
    const messages: LlmMessage[] = [{ role: 'user', content: 'hi' }, tool('a', 500)]
    expect(fitHistory(messages, 10_000)).toBe(0)
    expect(messages[1]!.content).toHaveLength(500)
  })

  it('replaces the oldest tool results first, keeps every message and leaves the newest alone', () => {
    const messages: LlmMessage[] = []
    for (let i = 0; i < 10; i++) {
      messages.push({ role: 'assistant', content: null, tool_calls: [{ id: `c${i}`, type: 'function', function: { name: 't', arguments: '{}' } }] })
      messages.push(tool(`c${i}`, 10_000))
    }
    const dropped = fitHistory(messages, 60_000, 4)
    expect(dropped).toBeGreaterThan(0)
    expect(messages).toHaveLength(20)
    expect(messages[1]!.content).toBe(DROPPED_RESULT)
    expect(messages[19]!.content).toHaveLength(10_000)
    expect(messages[17]!.content).toHaveLength(10_000)
    const total = messages.reduce((n, m) => n + (typeof m.content === 'string' ? m.content.length : 0), 0)
    expect(total).toBeLessThanOrEqual(60_000)
    // every call still has its result
    for (let i = 0; i < 10; i++) expect((messages[i * 2 + 1] as { tool_call_id: string }).tool_call_id).toBe(`c${i}`)
  })
})

describe('runLoop', () => {
  it('stores an empty reply with content, so later requests are not refused', async () => {
    const messages: LlmMessage[] = [{ role: 'user', content: 'hi' }]
    await runLoop({
      model: 'm',
      system: { role: 'system', content: 's' },
      messages,
      tools: [],
      signal: new AbortController().signal,
      maxRounds: 3,
      execute: async () => ({ text: '', images: [], isError: false }),
      isParallel: () => false,
      complete: async () => ({ text: '', toolCalls: [], finishReason: 'length' }),
    })
    expect(messages[messages.length - 1]).toEqual({ role: 'assistant', content: EMPTY_REPLY })
  })

  it('trims old tool results before a request that would be too large', async () => {
    const messages: LlmMessage[] = [{ role: 'user', content: 'go' }]
    let round = 0
    const sizes: number[] = []
    await runLoop({
      model: 'm',
      system: { role: 'system', content: 's' },
      messages,
      tools: [],
      signal: new AbortController().signal,
      maxRounds: 30,
      historyBudget: 50_000,
      execute: async () => ({ text: 'y'.repeat(9_000), images: [], isError: false }),
      isParallel: () => false,
      complete: async (opts) => {
        sizes.push(JSON.stringify(opts.messages).length)
        round++
        return round > 20
          ? { text: 'done', toolCalls: [], finishReason: 'stop' }
          : { text: '', finishReason: 'tool_calls', toolCalls: [{ index: 0, id: `c${round}`, type: 'function', function: { name: 't', arguments: '{}' } }] }
      },
    })
    expect(Math.max(...sizes)).toBeLessThan(70_000)
  })
})

describe('htmlToText on pages built to be slow', () => {
  it('stays fast when openers have no closers', () => {
    for (const unit of ['<nav>x ', '<!-- x ', '<li x ', '<title>x ', '<', '<script>a</style><nav>']) {
      const html = unit.repeat(Math.floor(1_000_000 / unit.length))
      const started = performance.now()
      htmlToText(html)
      expect(performance.now() - started).toBeLessThan(1500)
    }
  })

  it('still removes scripts, comments and navigation and keeps the text', () => {
    const { title, text } = htmlToText(
      '<html><head><title>My page</title><style>p{}</style></head><body><!-- hidden --><nav><a>Menu</a></nav>' +
        '<h1>Head</h1><p>One <b>two</b></p><SCRIPT>alert(1)</SCRIPT ><ul><li>a</li><li>b</li></ul><p>after <nav>unclosed</p></body></html>',
    )
    expect(title).toBe('My page')
    expect(text).not.toMatch(/hidden|Menu|alert|p\{\}/)
    expect(text).toContain('Head')
    expect(text).toContain('One two')
    expect(text).toContain('- a')
    expect(text).toContain('after unclosed')
  })
})

describe('a model stuck repeating itself', () => {
  it('finds where the repeats start, and leaves ordinary text and lists alone', async () => {
    const { repeatStart } = await import('../server/gateway')
    const sentence = 'I’ll use the script to ensure the captions are accurate. Let’s proceed with adding the captions to the video. '
    const text = 'Here is the plan for the ad. ' + sentence.repeat(12)
    const cut = repeatStart(text)
    expect(cut).toBeGreaterThan(0)
    expect(text.slice(0, cut).split(sentence.trim()).length - 1).toBeLessThanOrEqual(2)
    expect(repeatStart('A normal reply. '.repeat(3) + 'Then something else entirely, with no repetition at all in it.')).toBe(-1)
    const list = Array.from({ length: 60 }, (_, i) => `${i + 1}. Shot ${i + 1}: the creator holds the bottle, ${i * 3} seconds in.`).join('\n')
    expect(repeatStart(list)).toBe(-1)
    const table = Array.from({ length: 40 }, (_, i) => `| row ${i} | ${i * 7} | ok |`).join('\n')
    expect(repeatStart(table)).toBe(-1)
  })

  it('cuts the stream and reports it', async () => {
    const sentence = 'Let’s proceed with adding the captions to the video now. '
    let body = ''
    for (let i = 0; i < 200; i++) body += line({ content: sentence })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sse(body)))
    const result = await run()
    expect(result.finishReason).toBe('repetition')
    expect(result.text.length).toBeLessThan(sentence.length * 4)
  })

  it('is told once and carries on with the work', async () => {
    const { REPEAT_NOTE } = await import('../server/loop')
    const messages: LlmMessage[] = [{ role: 'user', content: 'go' }]
    let round = 0
    const end = await runLoop({
      model: 'm',
      system: { role: 'system', content: 's' },
      messages,
      tools: [],
      signal: new AbortController().signal,
      maxRounds: 10,
      execute: async () => ({ text: 'captioned', images: [], isError: false }),
      isParallel: () => false,
      complete: async () => {
        round++
        if (round === 1) return { text: 'Let’s proceed.', toolCalls: [], finishReason: 'repetition' }
        if (round === 2) return { text: '', finishReason: 'tool_calls', toolCalls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'add_captions', arguments: '{}' } }] }
        return { text: 'Done.', toolCalls: [], finishReason: 'stop' }
      },
    })
    expect(end.text).toBe('Done.')
    expect(end.toolCalls).toBe(1)
    expect(messages.filter((m) => m.content === REPEAT_NOTE)).toHaveLength(1)
  })
})

describe('a loop of long passages', () => {
  const block =
    'Let me create the presentation with the correct layout and ensure it has the proper structure. I will use the "Blank" layout.\n' +
    'I will create a five-slide presentation with the following structure:\n\n1. Title slide\n2. Who We Are\n3. What We Do\n4. Proof\n5. Pricing and Next Steps\n\n' +
    'Let me create this presentation with the correct formatting and ensure it is properly structured. '.repeat(1) +
    'I will use the correct slide indices for the setTransform operations and ensure the text is properly formatted. '.padEnd(600, 'x') + '\n'

  it('is cut at the third copy of a passage of several paragraphs', async () => {
    const { repeatStart } = await import('../server/gateway')
    expect(block.length).toBeGreaterThan(900)
    const intro = 'Here is the plan.\n'
    expect(repeatStart(intro + block.repeat(2))).toBe(-1)
    expect(repeatStart(intro + block.repeat(3))).toBe(intro.length + block.length)
    // caught mid-copy as well, wherever the check happens to fall
    expect(repeatStart(intro + block.repeat(3) + block.slice(0, 137))).toBeGreaterThan(0)
  })

  it('leaves long text that only shares phrases alone', async () => {
    const { repeatStart } = await import('../server/gateway')
    const rows = Array.from({ length: 400 }, (_, i) => `| Item ${i} | ${i * 3} units | in stock at the main warehouse |`).join('\n')
    expect(repeatStart(rows)).toBe(-1)
    const paras = Array.from({ length: 30 }, (_, i) => `Section ${i}. ` + 'The quarterly figures are summarised below and compared with the plan. '.repeat(2) + `Result ${i * 7}.`).join('\n\n')
    expect(repeatStart(paras)).toBe(-1)
  })
})

describe('the copies of a looping reply', () => {
  it('are reported to the caller so they can be taken off the page', async () => {
    const { runLoop } = await import('../server/loop')
    let shown = ''
    let round = 0
    const end = await runLoop({
      model: 'm',
      system: { role: 'system', content: 's' },
      messages: [{ role: 'user', content: 'go' }],
      tools: [],
      maxRounds: 5,
      signal: new AbortController().signal,
      isParallel: () => false,
      execute: async () => ({ text: '', images: [], isError: false }),
      onText: (d) => (shown += d),
      onTextCut: (n) => (shown = shown.slice(0, shown.length - n)),
      complete: async (o) => {
        if (round++ === 0) {
          o.onText('Plan. ' + 'again and again. '.repeat(10))
          return { text: 'Plan. again and again. ', toolCalls: [], finishReason: 'repetition' }
        }
        o.onText('Done.')
        return { text: 'Done.', toolCalls: [], finishReason: 'stop' }
      },
    })
    expect(shown).toBe('Plan. again and again. Done.')
    expect(end.text).toBe('Done.')
  })
})
