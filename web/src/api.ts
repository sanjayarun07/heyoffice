import type {
  ConversationSummary,
  FileRef,
  StreamEvent,
  UiMessage,
} from '../../server/types'

export type { ConversationSummary, FileRef, Step, StreamEvent, UiMessage } from '../../server/types'

/** One note HeyOffice keeps about the person across their chats. */
export interface Memory {
  id: string
  text: string
  createdAt: number
}

/** A character, product, place or look saved to use again in other chats. */
export interface SavedReference {
  id: string
  name: string
  kind: string
  description: string
  createdAt: number
}

export interface AppConfig {
  models: Array<{ id: string; label: string; tools: boolean }>
  defaultModel: string
  servers: Array<{ id: string; label: string; description?: string }>
  keyPresent: boolean
  /** this account may switch mature content on for a chat */
  matureAllowed?: boolean
  /** the server is the person's own computer, so a file can be opened in the desktop editor there */
  desktopEditor?: boolean
}

export interface PublicUser {
  id: string
  email: string
  name: string
}

export interface AuthState {
  user: PublicUser | null
  signup: { open: boolean; needsCode: boolean; password: boolean }
  google: boolean
}

/** Called when any request finds the session gone, so the app can show the sign-in screen. */
let onSignedOut: (() => void) | undefined
export function setSignedOutHandler(handler: () => void): void {
  onSignedOut = handler
}

export interface ConversationView {
  id: string
  title: string
  model: string
  tools: string[]
  mature?: boolean
  messages: UiMessage[]
}

export interface WorkspaceFile {
  path: string
  size: number
  mtime: number
}

export type Preview =
  | { kind: 'images'; key: string; pages: string[] }
  | { kind: 'text'; format: 'md' | 'csv' | 'html' | 'text'; text: string; truncated: boolean }
  | { kind: 'image' }
  | { kind: 'video' }
  | { kind: 'audio' }
  | { kind: 'none' }

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response
  try {
    res = await fetch(`/api${path}`, init)
  } catch {
    throw new Error('Cannot reach the chat server. Is it running?')
  }
  if (res.status === 401 && !path.startsWith('/auth/')) onSignedOut?.()
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null
    throw new Error(body?.error ?? `Request failed (${res.status})`)
  }
  return (await res.json()) as T
}

const json = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
})

export interface Webhook {
  id: string
  url: string
  events: string[]
  createdAt: number
  lastAt?: number
  lastStatus?: string
}

export interface AccessKey {
  id: string
  name: string
  prefix: string
  createdAt: number
  lastUsedAt?: number
}

export interface BoardState {
  pos: Record<string, { x: number; y: number }>
  notes: Array<{ id: string; x: number; y: number; w: number; h: number; text: string }>
  links: Array<{ from: string; to: string }>
}

export interface WorkspaceItem {
  path: string
  kind: 'image' | 'video' | 'audio'
  size: number
  mtime: number
  how: string
  prompt?: string
  sources: string[]
  seconds?: number
}

export const api = {
  authState: () => request<AuthState>('/auth/state'),
  signIn: (body: { email: string; password: string }) =>
    request<{ user: PublicUser }>('/auth/signin', json('POST', body)),
  signUp: (body: { email: string; password: string; name: string; code: string }) =>
    request<{ user: PublicUser }>('/auth/signup', json('POST', body)),
  signOut: () => request<{ ok: true }>('/auth/signout', { method: 'POST' }),
  config: () => request<AppConfig>('/config'),
  list: () => request<{ conversations: ConversationSummary[] }>('/conversations'),
  create: (model: string, tools: string[], mature?: boolean) =>
    request<{ conversation: ConversationView }>('/conversations', json('POST', { model, tools, ...(mature ? { mature } : {}) })),
  get: (id: string, signal?: AbortSignal) =>
    request<{ conversation: ConversationView; running: boolean; files: WorkspaceFile[] }>(
      `/conversations/${id}`,
      { signal },
    ),
  remove: (id: string) => request<{ ok: true }>(`/conversations/${id}`, { method: 'DELETE' }),
  accessKeys: () => request<{ keys: AccessKey[]; max: number }>('/keys'),
  createAccessKey: (name: string) => request<{ key: AccessKey; token: string }>('/keys', json('POST', { name })),
  removeAccessKey: (id: string) => request<{ ok: true }>(`/keys/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  webhooks: () => request<{ webhooks: Webhook[]; max: number }>('/webhooks'),
  createWebhook: (url: string) => request<{ webhook: Webhook; secret: string }>('/webhooks', json('POST', { url })),
  removeWebhook: (id: string) => request<{ ok: true }>(`/webhooks/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  testWebhook: (id: string) => request<{ ok: boolean; status: string }>(`/webhooks/${encodeURIComponent(id)}/test`, { method: 'POST' }),
  memories: () => request<{ memories: Memory[]; max: number }>('/memory'),
  removeMemory: (id: string) => request<{ ok: true }>(`/memory/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  clearMemories: () => request<{ ok: true }>('/memory', { method: 'DELETE' }),
  library: () => request<{ references: SavedReference[]; max: number }>('/library'),
  removeReference: (id: string) => request<{ ok: true }>(`/library/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  referenceImageUrl: (id: string) => `/api/library/${encodeURIComponent(id)}/image`,
  send: (id: string, body: { text: string; attachments: string[]; tagged: string[]; model: string; tools: string[]; mature?: boolean }) =>
    request<{ userMessage: UiMessage; assistant: UiMessage; title: string }>(
      `/conversations/${id}/messages`,
      json('POST', body),
    ),
  stop: (id: string) => request<{ stopped: boolean }>(`/conversations/${id}/stop`, { method: 'POST' }),
  upload: (id: string, file: File) =>
    request<{ file: FileRef }>(`/conversations/${id}/upload?name=${encodeURIComponent(file.name)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: file,
    }),
  preview: (id: string, path: string, signal?: AbortSignal) =>
    request<Preview>(`/conversations/${id}/preview?path=${encodeURIComponent(path)}`, { signal }),
  workspace: (id: string, signal?: AbortSignal) => request<{ items: WorkspaceItem[]; board: BoardState }>(`/conversations/${id}/workspace`, { signal }),
  /** keepalive lets the last save finish when the page is being closed */
  saveBoard: (id: string, board: BoardState, keepalive = false) =>
    request<{ board: BoardState }>(`/conversations/${id}/board`, { ...json('PUT', board), keepalive }),
  openInApp: (id: string, path: string) =>
    request<{ ok: true }>(`/conversations/${id}/open`, json('POST', { path })),
  /** `version` (the file's modified time) makes a changed file a new address, so a stale copy is never shown */
  fileUrl: (id: string, path: string, version?: number) =>
    `/api/conversations/${id}/file?path=${encodeURIComponent(path)}${version ? `&v=${Math.round(version)}` : ''}`,
  previewImageUrl: (id: string, key: string, name: string) =>
    `/api/conversations/${id}/preview-image?key=${key}&name=${encodeURIComponent(name)}`,
}

/** Attaches to a running turn. Returns a function that detaches. */
export function listen(
  id: string,
  onEvent: (event: StreamEvent & { idle?: boolean }) => void,
  onDrop: () => void,
): () => void {
  const source = new EventSource(`/api/conversations/${id}/events`)
  let closed = false
  source.onmessage = (e) => {
    const event = JSON.parse(e.data as string) as StreamEvent & { idle?: boolean }
    if (event.type === 'done') {
      closed = true
      source.close()
    }
    onEvent(event)
  }
  source.onerror = () => {
    if (closed) return
    closed = true
    // no auto-reconnect loop: the caller reloads the stored state and re-attaches if the turn is still going
    source.close()
    onDrop()
  }
  return () => {
    closed = true
    source.close()
  }
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10240 ? 1 : 0)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

export function extOf(path: string): string {
  const i = path.lastIndexOf('.')
  return i < 0 ? '' : path.slice(i + 1).toLowerCase()
}

export function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1)
}

const PICTURE = /\.(png|jpe?g|webp|gif)$/i
export const isPicture = (path: string): boolean => PICTURE.test(path)
export const isVideo = (path: string): boolean => /\.(mp4|webm|mov)$/i.test(path)
export const isAudio = (path: string): boolean => /\.(mp3|wav|m4a)$/i.test(path)
/** most files one message can point at */
export const MAX_TAGS = 8
