import { GATEWAY_URL, gatewayKey } from './config'

export interface Model {
  id: string
  label: string
  /** the gateway reports tool calling for this model, so documents and web tools work with it */
  tools: boolean
}

/** The gateway's own router: it picks a model per request. Verified to pass tool calls through. */
export const AUTO_MODEL = 'auto-model'

/** Used only when the gateway's model list cannot be read. */
const FALLBACK: Model[] = [
  { id: AUTO_MODEL, label: 'Auto', tools: true },
  { id: 'claude-sonnet-5', label: 'claude-sonnet-5', tools: true },
  { id: 'claude-fable-5.2', label: 'claude-fable-5.2', tools: true },
  { id: 'claude-opus-5.5', label: 'claude-opus-5.5', tools: true },
  { id: 'gemini-3.7-flash', label: 'gemini-3.7-flash', tools: true },
]

const REFRESH_MS = 10 * 60 * 1000
/** listed like chat models but are classifiers or music models */
const NOT_CHAT = /(^|-)check$|^lyria|moderation|guard/i

interface GatewayModel {
  model_name?: string
  model_info?: {
    mode?: string | null
    supports_function_calling?: boolean | null
    max_input_tokens?: number | null
  }
}

/**
 * Chat models out of the gateway's full list (which also holds image, video,
 * audio and embedding models, each name often several times). A model with no
 * mode is kept only when it declares a context size, which is what separates
 * the unlabelled chat models from classifiers and media models.
 */
export function chatModels(data: GatewayModel[]): Model[] {
  const byName = new Map<string, boolean>()
  for (const entry of data) {
    const name = entry.model_name
    const info = entry.model_info ?? {}
    if (!name || NOT_CHAT.test(name)) continue
    const chat = info.mode === 'chat' || (info.mode == null && (info.max_input_tokens ?? 0) > 0)
    if (!chat) continue
    byName.set(name, (byName.get(name) ?? false) || info.supports_function_calling === true)
  }
  if (byName.has(AUTO_MODEL)) byName.set(AUTO_MODEL, true)
  const models = [...byName].map(([id, tools]) => ({
    id,
    label: id === AUTO_MODEL ? 'Auto' : id,
    tools,
  }))
  const rank = (m: Model): number => (m.id === AUTO_MODEL ? 0 : m.tools ? 1 : 2)
  return models.sort((a, b) => rank(a) - rank(b) || a.id.localeCompare(b.id, undefined, { numeric: true }))
}

let current: Model[] = FALLBACK
let live = false
let fetchedAt = 0
let refreshing: Promise<void> | undefined

async function refresh(): Promise<void> {
  const key = gatewayKey()
  if (!key) return
  try {
    const res = await fetch(`${GATEWAY_URL}/model/info`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(20_000),
    })
    if (!res.ok) throw new Error(`status ${res.status}`)
    const body = (await res.json()) as { data?: GatewayModel[] }
    const models = chatModels(body.data ?? [])
    if (!models.length) throw new Error('no chat models in the list')
    current = models
    live = true
  } catch (err) {
    // keep the last good list; a gateway hiccup must not empty the picker
    console.warn(`Model list not refreshed: ${(err as Error).message}`)
  } finally {
    fetchedAt = Date.now()
  }
}

/** The current list. The first call waits for the gateway; later calls return at once and refresh in the background when stale. */
export async function getModels(): Promise<{ models: Model[]; live: boolean }> {
  if (!fetchedAt || Date.now() - fetchedAt > REFRESH_MS) {
    refreshing ??= refresh().finally(() => {
      refreshing = undefined
    })
    if (!fetchedAt) await refreshing
  }
  return { models: current, live }
}

export async function findModel(id: unknown): Promise<Model | undefined> {
  if (typeof id !== 'string') return undefined
  return (await getModels()).models.find((m) => m.id === id)
}

export async function defaultModel(): Promise<string> {
  const { models } = await getModels()
  const wanted = process.env.HEYOFFICE_MODEL
  if (wanted && models.some((m) => m.id === wanted)) return wanted
  return (models.find((m) => m.id === AUTO_MODEL) ?? models.find((m) => m.tools) ?? models[0]!).id
}
