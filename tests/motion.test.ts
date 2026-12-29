import { describe, expect, it } from 'vitest'
import { MOTION_FPS, motionArgs, motionFrame, motionFrameCount, parseMotion } from '../server/tools/motion-lib'

const one = (layer: Record<string, unknown>, more: Record<string, unknown> = {}) => parseMotion({ seconds: 4, layers: [layer], ...more })

describe('motion graphic description', () => {
  it('fills in what was left out and keeps values inside their limits', () => {
    const spec = parseMotion({ seconds: 999, shape: 'cube', background: 'red', layers: [{ kind: 'text', text: 'Hi', to: 500 }] })
    expect(spec).toMatchObject({ shape: 'landscape', seconds: 30, background: '#0d0d0f' })
    expect(spec.layers[0]).toMatchObject({ kind: 'text', x: 50, y: 50, color: '#ffffff', enter: 'fade', from: 0, to: 30 })
  })

  it('refuses what cannot be drawn, in words that say what to change', () => {
    expect(() => parseMotion({ layers: [] })).toThrow(/at least one/)
    expect(() => parseMotion({ layers: [{ kind: 'text' }] })).toThrow(/Layer 1 is a text with no text/)
    expect(() => parseMotion({ seconds: 4, layers: [{ kind: 'box', from: 3, to: 3 }] })).toThrow(/tenth of a second/)
    expect(() => parseMotion({ layers: Array.from({ length: 41 }, () => ({ kind: 'box' })) })).toThrow(/At most 40/)
  })

  it('takes only hex colours, so nothing written as a colour can reach the drawing', () => {
    const spec = one({ kind: 'box', color: '"/><script>x</script>' }, { background: 'url(#x)' })
    expect(spec.layers[0]!.color).toBe('#ff713e')
    expect(motionFrame(spec, 1)).not.toContain('script')
  })
})

describe('motion graphic frames', () => {
  it('shows a layer only in its time on screen', () => {
    const spec = one({ kind: 'text', text: 'Hello', from: 1, to: 2, enter: 'none' })
    expect(motionFrame(spec, 0.5)).not.toContain('Hello')
    expect(motionFrame(spec, 1.5)).toContain('Hello')
    expect(motionFrame(spec, 2)).not.toContain('Hello')
  })

  it('writes text as text, whatever characters it holds', () => {
    const svg = motionFrame(one({ kind: 'text', text: '<b>&"x"</b>', enter: 'none' }), 1)
    expect(svg).toContain('&lt;b&gt;&amp;&quot;x&quot;&lt;/b&gt;')
  })

  it('fades in, types, counts and grows over time', () => {
    const fade = one({ kind: 'text', text: 'A', enter: 'fade' })
    expect(motionFrame(fade, 0.1)).toMatch(/opacity="0\.\d+"/)
    expect(motionFrame(fade, 1)).not.toContain('opacity=')

    const typed = one({ kind: 'text', text: 'Typewriter', enter: 'type' })
    expect(motionFrame(typed, 0.1)).toContain('>Typ<')
    expect(motionFrame(typed, 2)).toContain('>Typewriter<')

    const count = one({ kind: 'text', count: { from: 0, to: 2400, suffix: '+', seconds: 1 } })
    expect(motionFrame(count, 3)).toContain('>2,400+<')
    expect(motionFrame(count, 0.2)).not.toContain('>2,400+<')

    const bar = one({ kind: 'box', x: 10, y: 20, w: 10, h: 50, enter: 'grow-up' })
    const height = (t: number): number => Number(/height="([\d.]+)" rx/.exec(motionFrame(bar, t))![1])
    expect(height(0.1)).toBeLessThan(height(0.3))
    expect(height(1)).toBe(360)
    // the bar stands on its bottom edge while it grows
    expect(motionFrame(bar, 1)).toContain('y="144"')
  })

  it('draws a held frame the same way twice, so it is only rendered once', () => {
    const spec = one({ kind: 'text', text: 'Hold', enter: 'fade' })
    expect(motionFrame(spec, 2)).toBe(motionFrame(spec, 2.5))
  })

  it('counts frames and asks for a silent sound track of the same length', () => {
    expect(motionFrameCount(one({ kind: 'box' }))).toBe(4 * MOTION_FPS)
    const args = motionArgs('/tmp/x/%05d.png', 4, '/tmp/out.mp4')
    expect(args.join(' ')).toContain('-t 4.000 -i anullsrc')
    expect(args.at(-1)).toBe('/tmp/out.mp4')
  })
})
