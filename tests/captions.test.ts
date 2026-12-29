import { describe, expect, it } from 'vitest'
import { alignScript, captionArgs, captionLayout, captionSvg, chunkCaptions, type Word } from '../server/tools/captions-lib'

const words = (text: string, step = 0.3): Word[] =>
  text.split(' ').map((word, i) => ({ word, start: i * step, end: i * step + step * 0.9 }))

describe('alignScript', () => {
  it('uses the script for spelling and the recording for timing', () => {
    const heard = words('start your day with morning kettle')
    const out = alignScript('Start your day with Morning Kettle.', heard)
    expect(out.map((w) => w.word)).toEqual(['Start', 'your', 'day', 'with', 'Morning', 'Kettle.'])
    expect(out[5]!.start).toBe(heard[5]!.start)
  })

  it('spreads a script over a different number of heard words without running past the end', () => {
    const heard = words('one two three four five six seven eight')
    const out = alignScript('a b c d', heard)
    expect(out).toHaveLength(4)
    expect(out[0]!.start).toBe(heard[0]!.start)
    expect(out[3]!.end).toBe(heard[7]!.end)
    for (let i = 1; i < out.length; i++) expect(out[i]!.start).toBeGreaterThanOrEqual(out[i - 1]!.start)
  })

  it('falls back to what was heard when there is no script', () => {
    const heard = words('hello there')
    expect(alignScript('  ', heard)).toBe(heard)
  })
})

describe('chunkCaptions', () => {
  it('makes short phrases, breaks at punctuation and never leaves a closing word alone', () => {
    const out = chunkCaptions(words('Start your day right with Morning Kettle. Freshly brewed, perfectly roasted.'))
    expect(out.map((c) => c.text)).toEqual(['Start your day', 'right with', 'Morning Kettle', 'Freshly brewed', 'perfectly roasted'])
    for (const c of out) expect(c.text.length).toBeLessThanOrEqual(18)
  })

  it('holds each phrase until the next, and clears the screen across a pause', () => {
    const w: Word[] = [
      { word: 'Hello', start: 0, end: 0.4 },
      { word: 'there.', start: 0.45, end: 0.9 },
      { word: 'Wait', start: 3, end: 3.3 },
    ]
    const out = chunkCaptions(w)
    expect(out.map((c) => c.text)).toEqual(['Hello there', 'Wait'])
    expect(out[0]!.end).toBeCloseTo(1.15)
    expect(out[1]!.start).toBe(3)
  })

  it('keeps question and exclamation marks and times never go backwards', () => {
    const out = chunkCaptions(words('Really? Yes! It works every single time, I promise you.'))
    expect(out[0]!.text).toBe('Really?')
    expect(out[1]!.text).toBe('Yes!')
    for (let i = 1; i < out.length; i++) expect(out[i]!.start).toBeGreaterThanOrEqual(out[i - 1]!.end - 1e-9)
  })
})

describe('drawing and overlay', () => {
  it('escapes text and shrinks a phrase too wide for the frame', () => {
    const layout = captionLayout(720, 1280, 'lower')
    const svg = captionSvg('Tom & "Jerry" <3', 720, layout)
    expect(svg).toContain('Tom &amp; &quot;Jerry&quot; &lt;3')
    const long = captionSvg('x'.repeat(40), 720, layout)
    const size = Number(/font-size="(\d+)"/.exec(long)![1])
    expect(size).toBeLessThan(layout.fontSize)
    expect(40 * size * 0.6).toBeLessThanOrEqual(720 * 0.9)
  })

  it('places captions inside the frame for every shape and position', () => {
    for (const [w, h] of [[720, 1280], [1280, 720], [720, 720]] as const)
      for (const position of ['lower', 'center', 'upper'] as const) {
        const l = captionLayout(w, h, position)
        expect(l.y).toBeGreaterThanOrEqual(0)
        expect(l.y + l.stripHeight).toBeLessThanOrEqual(h)
        expect(l.stripHeight % 2).toBe(0)
      }
    // lower sits above the bottom fifth, where social apps draw their own buttons
    const l = captionLayout(720, 1280, 'lower')
    expect(l.y + l.stripHeight).toBeLessThan(1280 * 0.8)
  })

  it('chains one overlay per caption and copies the sound', () => {
    const args = captionArgs('in.mp4', ['a.png', 'b.png'], [{ text: 'a', start: 0, end: 1 }, { text: 'b', start: 1, end: 2.5 }], 900, 'out.mp4')
    const filter = args[args.indexOf('-filter_complex') + 1]!
    expect(filter).toBe("[0:v][1:v]overlay=0:900:enable='between(t,0.000,1.000)'[c0];[c0][2:v]overlay=0:900:enable='between(t,1.000,2.500)'[vout]")
    expect(args.filter((a) => a === '-i')).toHaveLength(3)
    expect(args.slice(args.indexOf('-c:a'), args.indexOf('-c:a') + 2)).toEqual(['-c:a', 'copy'])
  })
})
