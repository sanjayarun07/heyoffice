/**
 * What a planned piece of media work will cost, from the gateway's published prices.
 * Used by the media tool server's estimate_cost, so a plan can be shown with its price before anything is made.
 */

export type ClipModel = 'standard' | 'presenter' | 'premium'
export type ClipQuality = 'draft' | 'standard'
export const CLIP_MODELS: ClipModel[] = ['standard', 'premium', 'presenter']

export interface Prices {
  /** US dollars per second of video at draft (480p) and standard (720p) size, null where the gateway publishes no price */
  video: Record<ClipModel, Record<ClipQuality, number | null>>
  /** US dollars per second for finishing a clip at 1080p */
  finish: number | null
  /** US dollars per generated or edited still */
  still: number | null
  /** US dollars per character of narration */
  speech: number | null
}

export interface Plan {
  clips: Array<{ seconds: number; model: ClipModel; quality: ClipQuality; takes: number }>
  /** seconds of chosen clips finished at 1080p */
  finishSeconds: number
  stills: number
  narrationCharacters: number
}

export interface ModelNames {
  video: Record<ClipModel, string>
  image: string
  speech: string
  finish: string
}

/** output tokens the image models bill for one picture of about a megapixel */
const TOKENS_PER_IMAGE = 1290

type Info = Record<string, unknown>
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null)

/** Reads the prices of our models out of the gateway's /model/info answer. */
export function pricesFrom(modelInfo: unknown, models: ModelNames): Prices {
  const rows = Array.isArray((modelInfo as { data?: unknown })?.data) ? ((modelInfo as { data: unknown[] }).data as Info[]) : []
  // a model is listed once per deployment; the first row that carries a price is used
  const find = (name: string, read: (info: Info) => number | null): number | null => {
    for (const row of rows) {
      if (row?.model_name !== name) continue
      const price = read((row.model_info ?? {}) as Info)
      if (price !== null) return price
    }
    return null
  }
  const perSecond = (info: Info) => num(info.output_cost_per_second_720p) ?? num(info.output_cost_per_second)
  const video = (name: string) => ({ draft: find(name, (info) => num(info.output_cost_per_second_480p)), standard: find(name, perSecond) })
  const perToken = (info: Info) => num(info.output_cost_per_image_token)
  return {
    video: { standard: video(models.video.standard), presenter: video(models.video.presenter), premium: video(models.video.premium) },
    finish: find(models.finish, (info) => num(info.output_cost_per_second_1080p)),
    still:
      find(models.image, (info) => num(info.output_cost_per_image)) ??
      ((t) => (t === null ? null : t * TOKENS_PER_IMAGE))(find(models.image, perToken)),
    speech: find(models.speech, (info) => num(info.input_cost_per_character)),
  }
}

const money = (n: number): string => (n < 0.01 ? 'under $0.01' : `$${n.toFixed(2)}`)
const rate = (n: number): string => `$${n.toFixed(n < 0.1 ? 3 : 2)}`

/** Cleans a plan as the model sent it: whole seconds inside the clip limits, counts that are not negative. */
export function readPlan(args: Record<string, unknown>, minSeconds: number, maxSeconds: number, maxClips: number, maxTakes = 3): Plan {
  const clips = (Array.isArray(args.clips) ? args.clips : []).slice(0, maxClips).map((c) => {
    const clip = (c ?? {}) as Record<string, unknown>
    const seconds = Math.min(maxSeconds, Math.max(minSeconds, Math.round(Number(clip.seconds) || 5)))
    const model: ClipModel = CLIP_MODELS.includes(clip.model as ClipModel) ? (clip.model as ClipModel) : 'standard'
    const quality: ClipQuality = clip.quality === 'draft' ? 'draft' : 'standard'
    return { seconds, model, quality, takes: Math.min(maxTakes, Math.max(1, Math.round(Number(clip.takes) || 1))) }
  })
  const count = (v: unknown, max: number) => Math.min(max, Math.max(0, Math.round(Number(v) || 0)))
  return {
    clips,
    finishSeconds: count(args.finish_seconds, maxClips * maxSeconds),
    stills: count(args.stills, 200),
    narrationCharacters: count(args.narration_characters, 100_000),
  }
}

/** The estimate as the lines to show the person, and the total (null when nothing in the plan has a price). */
export function estimate(prices: Prices, plan: Plan): { text: string; total: number | null; complete: boolean } {
  const lines: string[] = []
  let total = 0
  let priced = false
  let complete = true
  const add = (label: string, cost: number | null, detail: string) => {
    if (cost === null) {
      complete = false
      lines.push(`- ${label}: the gateway publishes no price for this`)
      return
    }
    priced = true
    total += cost
    lines.push(`- ${label}${detail}: ${money(cost)}`)
  }

  for (const model of CLIP_MODELS) {
    for (const quality of ['draft', 'standard'] as const) {
      const clips = plan.clips.filter((c) => c.model === model && c.quality === quality)
      if (!clips.length) continue
      const made = clips.reduce((sum, c) => sum + c.takes, 0)
      const seconds = clips.reduce((sum, c) => sum + c.seconds * c.takes, 0)
      const price = prices.video[model][quality]
      const kind = [quality === 'draft' ? 'draft' : '', model === 'standard' ? '' : model].filter(Boolean).join(' ')
      const label = `${made} ${kind ? `${kind} ` : ''}${made === 1 ? 'clip' : 'clips'}${made > clips.length ? ` (${clips.length} ${clips.length === 1 ? 'shot' : 'shots'} with extra takes)` : ''}, ${seconds} s of video`
      add(label, price === null ? null : seconds * price, price === null ? '' : ` at ${rate(price)} a second`)
    }
  }
  if (plan.finishSeconds)
    add(
      `finishing ${plan.finishSeconds} s at 1080p`,
      prices.finish === null ? null : plan.finishSeconds * prices.finish,
      prices.finish === null ? '' : ` at ${rate(prices.finish)} a second`,
    )
  if (plan.stills)
    add(
      `${plan.stills} ${plan.stills === 1 ? 'still' : 'stills'}`,
      prices.still === null ? null : plan.stills * prices.still,
      prices.still === null ? '' : ` at about ${rate(prices.still)} each`,
    )
  if (plan.narrationCharacters)
    add(`narration, ${plan.narrationCharacters} characters`, prices.speech === null ? null : plan.narrationCharacters * prices.speech, '')

  if (!lines.length) return { text: 'Nothing in this plan is charged for: it has no clips, finishing, stills or narration.', total: 0, complete: true }
  const sum = !priced ? 'Total: not known' : `Total: ${complete ? 'about' : 'at least'} ${money(total)}`
  return {
    text: [
      'Estimate for this plan, in US dollars:',
      ...lines,
      sum,
      'This is for making each piece once. A clip or still that has to be made again costs the same again, and the assistant\'s own work is not in the figure.',
    ].join('\n'),
    total: priced ? total : null,
    complete,
  }
}
