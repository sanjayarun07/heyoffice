import { afterEach, describe, expect, it, vi } from 'vitest'

process.env.HEYCHAT_GATEWAY_KEY = 'test-key'
const { streamCompletion, GatewayError } = await import('../server/gateway')

function sse(chunks: string[]): Response {
  const encoder = new TextEncoder()
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const c of chunks) controller.enqueue(encoder.encode(c))
        controller.close()
      },
    }),
    { status: 200 },
  )
}

const line = (delta: unknown, finish: string | null = null) =>
  `data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }] })}\n\n`

afterEach(() => vi.unstubAllGlobals())

describe('streamCompletion', () => {
  it('assembles text and tool calls from fragments split across network chunks', async () => {
    const body =
      line({ content: 'Hel' }) +
      line({ content: 'lo' }) +
      line({ tool_calls: [{ index: 0, id: 'call_1', function: { name: 'create_docx', arguments: '{"out":' } }] }) +
      line({ tool_calls: [{ index: 0, function: { arguments: '"a.docx"}' } }] }) +
      line({ tool_calls: [{ index: 1, id: 'call_2', function: { name: 'render', arguments: '{}' } }] }) +
      line({}, 'tool_calls') +
      'data: [DONE]\n\n'
    // cut the stream at awkward places, including the middle of a line
    const chunks = [body.slice(0, 17), body.slice(17, 140), body.slice(140)]
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sse(chunks)))
    const text: string[] = []
    const named: string[] = []
    const result = await streamCompletion({
      model: 'm',
      messages: [],
      tools: [],
      signal: new AbortController().signal,
      onText: (d) => text.push(d),
      onToolCall: (i, name) => named.push(`${i}:${name}`),
    })
    expect(text.join('')).toBe('Hello')
    expect(result.text).toBe('Hello')
    expect(result.finishReason).toBe('tool_calls')
    expect(named).toEqual(['0:create_docx', '1:render'])
    expect(result.toolCalls.map((c) => [c.id, c.function.name, c.function.arguments])).toEqual([
      ['call_1', 'create_docx', '{"out":"a.docx"}'],
      ['call_2', 'render', '{}'],
    ])
  })

  it('retries a 503 and then succeeds', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('busy', { status: 503 }))
      .mockResolvedValueOnce(sse([line({ content: 'ok' }, 'stop')]))
    vi.stubGlobal('fetch', fetchMock)
    vi.useFakeTimers()
    const pending = streamCompletion({
      model: 'm',
      messages: [],
      tools: [],
      signal: new AbortController().signal,
      onText: () => undefined,
    })
    await vi.runAllTimersAsync()
    const result = await pending
    vi.useRealTimers()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(result.text).toBe('ok')
  })

  it('reports a 401 without retrying', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{"error":"bad key"}', { status: 401 }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(
      streamCompletion({
        model: 'm',
        messages: [],
        tools: [],
        signal: new AbortController().signal,
        onText: () => undefined,
      }),
    ).rejects.toBeInstanceOf(GatewayError)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
