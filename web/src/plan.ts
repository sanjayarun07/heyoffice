import type { UiMessage } from './api'

/** what the Go ahead button sends */
export const GO_AHEAD = 'Go ahead.'

/**
 * True when a reply is a plan waiting for a yes: the assistant priced the work (estimate_cost)
 * and then stopped without making any video. The app offers a Go ahead button under such a reply.
 */
export function awaitsGoAhead(message: UiMessage | undefined): boolean {
  if (!message || message.role !== 'assistant' || message.stopped || message.error || !message.text) return false
  const steps = message.steps ?? []
  let priced = -1
  steps.forEach((s, i) => {
    if (/(^|__)estimate_cost$/.test(s.name) && s.status === 'ok') priced = i
  })
  if (priced < 0) return false
  return !steps.slice(priced + 1).some((s) => /(^|__)(generate_video|assemble_video)$/.test(s.name))
}
