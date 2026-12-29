import { describe, expect, it } from 'vitest'
import { estimate, pricesFrom, readPlan } from '../server/tools/pricing'
import { awaitsGoAhead } from '../web/src/plan'
import type { UiMessage } from '../web/src/api'

const MODELS = { video: { standard: 'vid', presenter: 'talk', premium: 'best' }, image: 'img', speech: 'tts', finish: 'up' }
const INFO = {
  data: [
    { model_name: 'vid', model_info: {} },
    { model_name: 'vid', model_info: { output_cost_per_second_480p: 0.07, output_cost_per_second_720p: 0.16 } },
    { model_name: 'talk', model_info: { output_cost_per_second_720p: 0.08 } },
    { model_name: 'best', model_info: { output_cost_per_second_480p: 0.13, output_cost_per_second_720p: 0.29 } },
    { model_name: 'up', model_info: { output_cost_per_second_720p: 0.01, output_cost_per_second_1080p: 0.02 } },
    { model_name: 'img', model_info: { output_cost_per_image_token: 0.00006 } },
    { model_name: 'tts', model_info: { input_cost_per_character: 0.000001 } },
    { model_name: 'other', model_info: { output_cost_per_second_720p: 9 } },
  ],
}
const clip = (seconds: number, model: 'standard' | 'presenter' | 'premium' = 'standard', quality: 'draft' | 'standard' = 'standard', takes = 1) => ({
  seconds,
  model,
  quality,
  takes,
})

describe('cost estimate', () => {
  it("reads our models' prices from the gateway list", () => {
    const p = pricesFrom(INFO, MODELS)
    expect(p.video.standard).toEqual({ draft: 0.07, standard: 0.16 })
    expect(p.video.presenter).toEqual({ draft: null, standard: 0.08 })
    expect(p.video.premium).toEqual({ draft: 0.13, standard: 0.29 })
    expect(p.finish).toBe(0.02)
    expect(p.still).toBeCloseTo(0.0774, 4)
    expect(p.speech).toBe(0.000001)
    expect(pricesFrom({ data: [{ model_name: 'img', model_info: { output_cost_per_image: 0.02 } }] }, MODELS).still).toBe(0.02)
    const none = pricesFrom('nonsense', MODELS)
    expect(none.video.standard).toEqual({ draft: null, standard: null })
    expect(none.finish).toBeNull()
    expect(none.still).toBeNull()
  })

  it('cleans a plan to the clip limits', () => {
    const plan = readPlan(
      { clips: [{ seconds: 2 }, { seconds: 99, model: 'presenter', takes: 9 }, { quality: 'draft', model: 'premium', takes: 2 }, 'x'], stills: -3, narration_characters: '420', finish_seconds: 12.4 },
      4,
      15,
      3,
    )
    expect(plan.clips).toEqual([clip(4), clip(15, 'presenter', 'standard', 3), clip(5, 'premium', 'draft', 2)])
    expect(plan.stills).toBe(0)
    expect(plan.narrationCharacters).toBe(420)
    expect(plan.finishSeconds).toBe(12)
  })

  it('adds the plan up and shows each line', () => {
    const out = estimate(pricesFrom(INFO, MODELS), {
      clips: [clip(6), clip(4), clip(8, 'presenter')],
      finishSeconds: 0,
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

  it('prices drafts, extra takes and finishing', () => {
    const out = estimate(pricesFrom(INFO, MODELS), {
      clips: [clip(5, 'standard', 'draft'), clip(5, 'standard', 'draft', 3), clip(5, 'premium', 'draft')],
      finishSeconds: 15,
      stills: 0,
      narrationCharacters: 0,
    })
    expect(out.text).toContain('- 4 draft clips (2 shots with extra takes), 20 s of video at $0.070 a second: $1.40')
    expect(out.text).toContain('- 1 draft premium clip, 5 s of video at $0.13 a second: $0.65')
    expect(out.text).toContain('- finishing 15 s at 1080p at $0.020 a second: $0.30')
    expect(out.total).toBeCloseTo(1.4 + 0.65 + 0.3, 4)
    // drafting and finishing a shot costs less than making it at standard size
    const drafted = estimate(pricesFrom(INFO, MODELS), { clips: [clip(5, 'standard', 'draft')], finishSeconds: 5, stills: 0, narrationCharacters: 0 })
    const direct = estimate(pricesFrom(INFO, MODELS), { clips: [clip(5)], finishSeconds: 0, stills: 0, narrationCharacters: 0 })
    expect(drafted.total!).toBeLessThan(direct.total!)
  })

  it('says "at least" when a price is missing and never invents one', () => {
    const prices = pricesFrom({ data: [{ model_name: 'vid', model_info: { output_cost_per_second_720p: 0.16 } }] }, MODELS)
    const out = estimate(prices, { clips: [clip(5), clip(5, 'presenter'), clip(5, 'standard', 'draft')], finishSeconds: 5, stills: 2, narrationCharacters: 0 })
    expect(out.complete).toBe(false)
    expect(out.text).toContain('Total: at least $0.80')
    expect(out.text).toMatch(/1 presenter clip, 5 s of video: the gateway publishes no price/)
    expect(out.text).toMatch(/1 draft clip, 5 s of video: the gateway publishes no price/)
    expect(out.text).toMatch(/finishing 5 s at 1080p: the gateway publishes no price/)
    const none = estimate(pricesFrom({}, MODELS), { clips: [clip(5)], finishSeconds: 0, stills: 0, narrationCharacters: 0 })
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
