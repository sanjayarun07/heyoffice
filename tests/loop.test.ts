import { describe, expect, it } from 'vitest'
import { resumeHistory } from '../server/agent'
import type { Completion } from '../server/gateway'
import { IMAGE_PLACEHOLDER, MAX_IMAGES_PER_ROUND, runLoop, type LoopOptions, type ToolResult } from '../server/loop'
import type { Toolset } from '../server/mcp'
import { MAX_WORKERS, MAX_WORKER_ROUNDS, runWorker } from '../server/subagent'
import type { LlmMessage } from '../server/types'

type Script = Array<Completion | Error | ((messages: LlmMessage[]) => Completion)>

const say = (text: string): Completion => ({ text, toolCalls: [], finishReason: 'stop' })
const ask = (...calls: Array<[name: string, args: string]>): Completion => ({
  text: '',
  finishReason: 'tool_calls',
  toolCalls: calls.map(([name, args], index) => ({
    index,
    id: `call_${name}_${index}_${Math.random().toString(36).slice(2, 8)}`,
    type: 'function' as const,
    function: { name, arguments: args },
  })),
})

/** A gateway that replays a script, one entry per model round. */
function fake(script: Script): { complete: NonNullable<LoopOptions['complete']>; rounds: () => number } {
  let i = 0
  return {
    rounds: () => i,
    complete: async (opts) => {
      const next = script[Math.min(i, script.length - 1)]!
      i++
      if (next instanceof Error) {
        opts.onText('partial ')
        throw next
      }
      const completion = typeof next === 'function' ? next(opts.messages) : next
      if (completion.text) opts.onText(completion.text)
      completion.toolCalls.forEach((c) => opts.onToolCall?.(c.index, c.function.name))
      return completion
    },
  }
}

const ok = (text: string): ToolResult => ({ text, images: [], isError: false })

function base(script: Script, over: Partial<LoopOptions> = {}): LoopOptions & { messages: LlmMessage[] } {
  return {
    model: 'test',
    system: { role: 'system', content: 'sys' },
    messages: [{ role: 'user', content: 'hi' }],
    tools: [],
    maxRounds: 10,
    signal: new AbortController().signal,
    execute: async (call) => ok(`ran ${call.name}`),
    isParallel: () => false,
    complete: fake(script).complete,
    ...over,
  }
}

/** every tool call in the conversation has exactly one result, right after its assistant message */
function wellFormed(messages: LlmMessage[]): boolean {
  const wanted: string[] = []
  const got: string[] = []
  for (const m of messages) {
    if (m.role === 'assistant' && 'tool_calls' in m && m.tool_calls) wanted.push(...m.tool_calls.map((c) => c.id))
    if (m.role === 'tool') got.push(m.tool_call_id ?? '')
  }
  return wanted.length === got.length && wanted.every((id, i) => got[i] === id)
}

describe('runLoop', () => {
  it('returns the answer when the model asks for no tool', async () => {
    const opts = base([say('hello')])
    const end = await runLoop(opts)
    expect(end).toMatchObject({ reason: 'answered', text: 'hello', toolCalls: 0 })
    expect(opts.messages.at(-1)).toEqual({ role: 'assistant', content: 'hello' })
  })

  it('runs a tool with its parsed arguments and feeds the result back', async () => {
    const seen: unknown[] = []
    const opts = base([ask(['make', '{"a":1}']), (messages) => say(`saw ${String(messages.at(-1)?.content)}`)], {
      execute: async (call) => {
        seen.push(call.args)
        return ok('made it')
      },
    })
    const end = await runLoop(opts)
    expect(seen).toEqual([{ a: 1 }])
    expect(end.text).toBe('saw made it')
    expect(end.toolCalls).toBe(1)
    expect(wellFormed(opts.messages)).toBe(true)
  })

  it('runs parallel-safe calls together and others in order', async () => {
    const run = async (parallel: boolean): Promise<number> => {
      let live = 0
      let peak = 0
      const opts = base([ask(['a', '{}'], ['b', '{}'], ['c', '{}']), say('done')], {
        isParallel: () => parallel,
        execute: async () => {
          peak = Math.max(peak, ++live)
          await new Promise((r) => setTimeout(r, 15))
          live--
          return ok('x')
        },
      })
      await runLoop(opts)
      expect(wellFormed(opts.messages)).toBe(true)
      return peak
    }
    expect(await run(true)).toBe(3)
    expect(await run(false)).toBe(1)
  })

  it('keeps the order when one call of the round is not parallel-safe', async () => {
    const order: string[] = []
    const opts = base([ask(['fast', '{}'], ['edit', '{}']), say('done')], {
      isParallel: (name) => name === 'fast',
      execute: async (call) => {
        order.push(`start ${call.name}`)
        await new Promise((r) => setTimeout(r, 5))
        order.push(`end ${call.name}`)
        return ok('x')
      },
    })
    await runLoop(opts)
    expect(order).toEqual(['start fast', 'end fast', 'start edit', 'end edit'])
  })

  it('reports bad arguments to the model without running the tool', async () => {
    let ran = 0
    const opts = base([ask(['make', '{not json']), ask(['make', '[1]']), say('ok')], {
      execute: async () => {
        ran++
        return ok('x')
      },
    })
    await runLoop(opts)
    expect(ran).toBe(0)
    const tools = opts.messages.filter((m) => m.role === 'tool').map((m) => String(m.content))
    expect(tools[0]).toMatch(/not valid JSON/)
    expect(tools[1]).toMatch(/must be a JSON object/)
  })

  it('turns a tool that throws into an error result and carries on', async () => {
    const done: boolean[] = []
    const opts = base([ask(['boom', '{}']), say('recovered')], {
      execute: async () => {
        throw new Error('disk full')
      },
      onCallDone: (_c, r) => done.push(r.isError),
    })
    const end = await runLoop(opts)
    expect(end.text).toBe('recovered')
    expect(done).toEqual([true])
    expect(String(opts.messages.find((m) => m.role === 'tool')?.content)).toContain('disk full')
  })

  it('leaves a continuable conversation when stopped in the middle of parallel tools', async () => {
    const ac = new AbortController()
    const stopped: string[] = []
    const opts = base([ask(['quick', '{}'], ['slow', '{}']), say('never')], {
      signal: ac.signal,
      isParallel: () => true,
      onCallStopped: (c) => stopped.push(c.name),
      execute: async (call) => {
        if (call.name === 'quick') return ok('quick result')
        ac.abort(new Error('Stopped'))
        throw new Error('Stopped')
      },
    })
    await expect(runLoop(opts)).rejects.toThrow('Stopped')
    expect(wellFormed(opts.messages)).toBe(true)
    const tools = opts.messages.filter((m) => m.role === 'tool').map((m) => String(m.content))
    expect(tools).toEqual(['quick result', 'Stopped by the user.'])
    expect(stopped).toEqual(['slow'])
  })

  it('stops after maxRounds', async () => {
    const gateway = fake([ask(['again', '{}'])])
    const opts = base([], { complete: gateway.complete, maxRounds: 3 })
    const end = await runLoop(opts)
    expect(end).toMatchObject({ reason: 'rounds', toolCalls: 3 })
    expect(gateway.rounds()).toBe(3)
    expect(wellFormed(opts.messages)).toBe(true)
  })

  it('keeps partial text when the model request fails', async () => {
    const opts = base([new Error('gateway down')])
    await expect(runLoop(opts)).rejects.toThrow('gateway down')
    expect(opts.messages.at(-1)).toEqual({ role: 'assistant', content: 'partial ' })
  })

  it('shows one set of pictures at a time and at most the cap per round', async () => {
    const img = { mimeType: 'image/png', data: 'AAAA' }
    const opts = base([ask(['draw', '{}']), ask(['draw', '{}']), say('done')], {
      execute: async () => ({ text: 'drew', images: Array.from({ length: MAX_IMAGES_PER_ROUND + 2 }, () => img), isError: false }),
    })
    await runLoop(opts)
    const pictureMessages = opts.messages.filter((m) => m.role === 'user' && Array.isArray(m.content))
    expect(pictureMessages).toHaveLength(1)
    expect((pictureMessages[0]!.content as unknown[]).length).toBe(MAX_IMAGES_PER_ROUND + 1)
    expect(opts.messages.filter((m) => m.content === IMAGE_PLACEHOLDER)).toHaveLength(1)
    expect(String(opts.messages.find((m) => m.role === 'tool')?.content)).toMatch(/2 from this call not shown/)
  })

  it('does not pass on a picture that is too large', async () => {
    const opts = base([ask(['draw', '{}']), say('done')], {
      execute: async () => ({ text: 'drew', images: [{ mimeType: 'image/png', data: 'A'.repeat(2_000_001) }], isError: false }),
    })
    await runLoop(opts)
    expect(opts.messages.some((m) => m.role === 'user' && Array.isArray(m.content))).toBe(false)
  })
})

describe('continuing a turn that was cut off', () => {
  const user: LlmMessage = { role: 'user', content: 'make a deck' }
  const asked = (...ids: string[]): LlmMessage => ({
    role: 'assistant',
    content: null,
    tool_calls: ids.map((id) => ({ id, type: 'function' as const, function: { name: 't', arguments: '{}' } })),
  })
  const result = (id: string): LlmMessage => ({ role: 'tool', tool_call_id: id, content: 'ok' })
  const note = (m: LlmMessage | undefined): boolean => typeof m?.content === 'string' && m.content.includes('server restarted')

  it('adds a note for the model after the last finished round', () => {
    const h = [user, asked('a'), result('a')]
    expect(resumeHistory(h)).toBe('continue')
    expect(h).toHaveLength(4)
    expect(h[3]!.role).toBe('user')
    expect(note(h[3])).toBe(true)
    expect(wellFormed(h)).toBe(true)
  })
  it('puts the note on the message itself when no round had finished, and only once', () => {
    const h = [structuredClone(user)]
    resumeHistory(h)
    resumeHistory(h) // cut off again before the first round
    expect(h).toHaveLength(1)
    expect(String(h[0]!.content).startsWith('make a deck')).toBe(true)
    expect(String(h[0]!.content).match(/server restarted/g)).toHaveLength(1)
  })
  it('knows a reply that had already finished', () => {
    const h: LlmMessage[] = [user, asked('a'), result('a'), { role: 'assistant', content: 'Here is the deck.' }]
    expect(resumeHistory(h)).toBe('answered')
    expect(h).toHaveLength(4)
  })
  it('drops a round that never got its results', () => {
    const h = [user, asked('a'), result('a'), asked('b', 'c')]
    expect(resumeHistory(h)).toBe('continue')
    expect(h.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'user'])
    expect(wellFormed(h)).toBe(true)
  })
  it('drops a round with only some of its results', () => {
    const h = [user, asked('a'), result('a'), asked('b', 'c'), result('b')]
    expect(resumeHistory(h)).toBe('continue')
    expect(h.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'user'])
    expect(wellFormed(h)).toBe(true)
  })
  it('handles an empty history', () => {
    const h: LlmMessage[] = []
    expect(resumeHistory(h)).toBe('continue')
    expect(note(h[0])).toBe(true)
  })
})

describe('runWorker', () => {
  const toolset = (call: Toolset['call']): Toolset =>
    ({ instructions: [], tools: [], parallel: () => true, call, release: () => undefined }) as unknown as Toolset

  it('returns the report and the progress of a worker that used a tool', async () => {
    const progress: string[] = []
    const out = await runWorker({
      model: 'test',
      brief: 'make panel 1',
      toolset: toolset(async () => ({ text: 'Saved', images: [], isError: false })),
      signal: new AbortController().signal,
      onProgress: (l) => progress.push(l),
      complete: fake([ask(['generate_image', '{"file_name":"panel-1"}']), say('Made images/panel-1.jpg')]).complete,
    })
    expect(out).toEqual({ ok: true, report: 'Made images/panel-1.jpg' })
    expect(progress).toContain('generate image · panel-1')
  })

  it('reports a failed model request instead of throwing', async () => {
    const out = await runWorker({
      model: 'test',
      brief: 'x',
      toolset: toolset(async () => ({ text: '', images: [], isError: false })),
      signal: new AbortController().signal,
      onProgress: () => undefined,
      complete: fake([new Error('gateway down')]).complete,
    })
    expect(out.ok).toBe(false)
    expect(out.report).toContain('gateway down')
  })

  it('reports running out of rounds', async () => {
    const gateway = fake([ask(['again', '{}'])])
    const out = await runWorker({
      model: 'test',
      brief: 'x',
      toolset: toolset(async () => ({ text: 'x', images: [], isError: false })),
      signal: new AbortController().signal,
      onProgress: () => undefined,
      complete: gateway.complete,
    })
    expect(out.ok).toBe(false)
    expect(gateway.rounds()).toBe(MAX_WORKER_ROUNDS)
  })

  it('runs at most MAX_WORKERS at once, and a stopped waiter frees nothing it never held', async () => {
    let live = 0
    let peak = 0
    const slow: NonNullable<LoopOptions['complete']> = async () => {
      peak = Math.max(peak, ++live)
      await new Promise((r) => setTimeout(r, 20))
      live--
      return say('done')
    }
    const ac = new AbortController()
    const start = (signal: AbortSignal): Promise<unknown> =>
      runWorker({
        model: 'test',
        brief: 'x',
        toolset: toolset(async () => ({ text: '', images: [], isError: false })),
        signal,
        onProgress: () => undefined,
        complete: slow,
      })
    const all = Array.from({ length: MAX_WORKERS + 3 }, () => start(new AbortController().signal))
    const waiter = start(ac.signal)
    ac.abort(new Error('Stopped'))
    await expect(waiter).rejects.toThrow('Stopped')
    await Promise.all(all)
    expect(peak).toBe(MAX_WORKERS)
    // the slots are all free again
    peak = 0
    await Promise.all(Array.from({ length: MAX_WORKERS }, () => start(new AbortController().signal)))
    expect(peak).toBe(MAX_WORKERS)
  })
})

describe('the reviewer', () => {
  const toolset = (calls: string[]): Toolset => ({
    tools: ['slides_render', 'slides_apply', 'view_image'].map((name) => ({ type: 'function' as const, function: { name, description: '', parameters: {} } })),
    serverIds: ['genoffice'],
    instructions: [],
    unavailable: [],
    parallel: () => false,
    readOnly: (name) => name !== 'slides_apply',
    release: () => undefined,
    call: async (name) => {
      calls.push(name)
      return { text: 'ok', images: [], isError: false }
    },
  })

  it('is given only the tools that look, and cannot run one that changes files even if it names it', async () => {
    const calls: string[] = []
    let offered: string[] = []
    let system = ''
    const { complete } = fake([
      (messages) => {
        system = String(messages[0]!.content)
        return ask(['slides_render', '{"file":"deck.pptx"}'], ['slides_apply', '{"file":"deck.pptx"}'])
      },
      say('VERDICT: FIX\n1. must-fix: deck.pptx slide 2: the price reads $42, the request says $24.'),
    ])
    const result = await runWorker({
      model: 'm',
      brief: 'What was asked for:\na deck',
      toolset: toolset(calls),
      role: 'reviewer',
      signal: new AbortController().signal,
      onProgress: () => undefined,
      complete: async (opts) => {
        offered = opts.tools.map((t) => t.function.name)
        return complete(opts)
      },
    })
    expect(offered).toEqual(['slides_render', 'view_image'])
    expect(calls).toEqual(['slides_render'])
    expect(system).toContain('You are the reviewer')
    expect(result.ok).toBe(true)
    expect(result.report).toContain('VERDICT: FIX')
  })

  it('builds its brief from the request and files only, and refuses an empty one', async () => {
    const { reviewBrief } = await import('../server/subagent')
    expect(reviewBrief({ request: ' ', files: ['a.pptx'] })).toBeUndefined()
    expect(reviewBrief({ request: 'a deck', files: [] })).toBeUndefined()
    const brief = reviewBrief({ request: 'A deck about tea, price $24', files: ['tea.pptx', 5, ''], sources: ['photo.jpg'], opinion: 'it is great' })!
    expect(brief).toContain('A deck about tea, price $24')
    expect(brief).toContain('- tea.pptx')
    expect(brief).toContain('- photo.jpg')
    expect(brief).not.toContain('great')
  })
})
