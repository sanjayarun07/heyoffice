import { describe, expect, it } from 'vitest'
import { estimate, pricesFrom, readPlan } from '../server/tools/pricing'
import { awaitsGoAhead } from '../web/src/plan'
import type { UiMessage } from '../web/src/api'

const MODELS = { video: { standard: 'vid', presenter: 'talk' }, image: 'img', speech: 'tts' }
const INFO = {
  data: [
    { model_name: 'vid', model_info: {} },
    { model_name: 'vid', model_info: { output_cost_per_second_480p: 0.07, output_cost_per_second_720p: 0.16 } },
    { model_name: 'talk', model_info: { output_cost_per_second_720p: 0.08 } },
    { model_name: 'img', model_info: { output_cost_per_image_token: 0.00006 } },
    { model_name: 'tts', model_info: { input_cost_per_character: 0.000001 } },
    { model_name: 'other', model_info: { output_cost_per_second_720p: 9 } },
  ],
}

describe('cost estimate', () => {
  it('reads our models\' prices from the gateway list', () => {
    const p = pricesFrom(INFO, MODELS)
    expect(p.video).toEqual({ standard: 0.16, presenter: 0.08 })
    expect(p.still).toBeCloseTo(0.0774, 4)
    expect(p.speech).toBe(0.000001)
    expect(pricesFrom({ data: [{ model_name: 'img', model_info: { output_cost_per_image: 0.02 } }] }, MODELS).still).toBe(0.02)
    expect(pricesFrom('nonsense', MODELS)).toEqual({ video: { standard: null, presenter: null }, still: null, speech: null })
  })

  it('cleans a plan to the clip limits', () => {
    const plan = readPlan({ clips: [{ seconds: 2 }, { seconds: 99, model: 'presenter' }, {}, 'x'], stills: -3, narration_characters: '420' }, 4, 15, 3)
    expect(plan.clips).toEqual([
      { seconds: 4, model: 'standard' },
      { seconds: 15, model: 'presenter' },
      { seconds: 5, model: 'standard' },
    ])
    expect(plan.stills).toBe(0)
    expect(plan.narrationCharacters).toBe(420)
  })

  it('adds the plan up and shows each line', () => {
    const out = estimate(pricesFrom(INFO, MODELS), {
      clips: [
        { seconds: 6, model: 'standard' },
        { seconds: 4, model: 'standard' },
        { seconds: 8, model: 'presenter' },
      ],
      stills: 4,
      narrationCharacters: 400,
    })
    expect(out.total).toBeCloseTo(10 * 0.16 + 8 * 0.08 + 4 * 0.0774 + 0.0004, 4)
    expect(out.complete).toBe(true)
    expect(out.text).toContain('- 2 clips, 10 s of video at $0.16 a second: $1.60')
    expect(out.text).toContain('- 1 presenter clip, 8 s of video at $0.080 a second: $0.64')
    expect(out.text).toContain('- 4 stills at about $0.077 each: $0.31')
    expect(out.text).toContain('- narration, 400 characters: under $0.01')
    expect(out.text).toContain('Total: about $2.55')
  })

  it('says "at least" when a price is missing and never invents one', () => {
    const prices = pricesFrom({ data: [{ model_name: 'vid', model_info: { output_cost_per_second_720p: 0.16 } }] }, MODELS)
    const out = estimate(prices, { clips: [{ seconds: 5, model: 'standard' }, { seconds: 5, model: 'presenter' }], stills: 2, narrationCharacters: 0 })
    expect(out.complete).toBe(false)
    expect(out.text).toContain('Total: at least $0.80')
    expect(out.text).toMatch(/1 presenter clip, 5 s of video: the gateway publishes no price/)
    const none = estimate(pricesFrom({}, MODELS), { clips: [{ seconds: 5, model: 'standard' }], stills: 0, narrationCharacters: 0 })
    expect(none.total).toBeNull()
    expect(none.text).toContain('Total: not known')
  })
})

describe('the Go ahead button', () => {
  const msg = (steps: Array<[string, string]>, extra: Partial<UiMessage> = {}): UiMessage =>
    ({ id: 'a', role: 'assistant', text: 'Here is the plan.', steps: steps.map(([name, status], i) => ({ id: String(i), name, label: name, status })), ...extra }) as UiMessage

  it('shows under a priced plan that made no video', () => {
    expect(awaitsGoAhead(msg([['use_skill', 'ok'], ['media__estimate_cost', 'ok']]))).toBe(true)
    expect(awaitsGoAhead(msg([['estimate_cost', 'ok'], ['images__generate_image', 'ok']]))).toBe(true)
  })

  it('does not show once video was made, or when there is no finished estimate', () => {
    expect(awaitsGoAhead(msg([['media__estimate_cost', 'ok'], ['media__generate_video', 'ok']]))).toBe(false)
    expect(awaitsGoAhead(msg([['media__estimate_cost', 'error']]))).toBe(false)
    expect(awaitsGoAhead(msg([['web__web_search', 'ok']]))).toBe(false)
    expect(awaitsGoAhead(msg([['media__estimate_cost', 'ok']], { stopped: true }))).toBe(false)
    expect(awaitsGoAhead(msg([['media__estimate_cost', 'ok']], { text: '' }))).toBe(false)
    expect(awaitsGoAhead({ id: 'u', role: 'user', text: 'hi' } as UiMessage)).toBe(false)
    expect(awaitsGoAhead(undefined)).toBe(false)
  })
})
