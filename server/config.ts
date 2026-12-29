import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
export const PROJECT_ROOT = resolve(here, '..')

export const PORT = Number(process.env.HEYOFFICE_PORT ?? 8811)
/** 127.0.0.1 keeps it to this machine; set HEYOFFICE_HOST=0.0.0.0 to let other machines reach it */
export const HOST = process.env.HEYOFFICE_HOST ?? '127.0.0.1'
/**
 * Whether "Open in editor" can work: it opens the file in the GenOffice app on the machine this server runs on,
 * so it is only of use when that is the person's own computer. A server with a public address, or one that
 * other machines can reach, has nobody at its screen, and a file left open there blocks the next edit.
 */
export function desktopEditorHere(host: string, publicUrl: string | undefined): boolean {
  return !publicUrl && /^(localhost|127\.0\.0\.1|::1|\[::1\])$/i.test(host.trim())
}

/**
 * Whether a request for a path that is not among the built files is for a file (a script, a style sheet, a
 * picture), not for a page of the app. A page address gets the app's page; a file must get "not found",
 * because a browser handed the page in place of a script fails on it without saying why.
 */
export function isFileRequest(rel: string): boolean {
  const path = rel.replace(/\\/g, '/')
  if (path.startsWith('assets/')) return true
  const ext = /\.([a-z0-9]{1,8})$/i.exec(path.slice(path.lastIndexOf('/') + 1))?.[1]?.toLowerCase()
  return ext !== undefined && ext !== 'html' && ext !== 'htm'
}

export const DATA_DIR = resolve(process.env.HEYOFFICE_DATA ?? join(PROJECT_ROOT, 'data'))
export const CONVERSATIONS_DIR = join(DATA_DIR, 'conversations')

export const GENOFFICE_CLI =
  process.env.GENOFFICE_CLI ?? '/Applications/GenOffice.app/Contents/Resources/cli/genoffice'


export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024
export const MAX_AGENT_STEPS = 80
export const MAX_TOOL_TEXT = 60_000
/**
 * Most characters of conversation sent to the model in one request, about 110k tokens. Past it, the oldest
 * tool results are replaced by a short note, so a long chat keeps working instead of failing on every message.
 */
export const MAX_HISTORY_CHARS = Number(process.env.HEYOFFICE_MAX_HISTORY_CHARS ?? 440_000)
/** a model request that sends nothing for this long is given up on, so a stalled stream does not hold the turn forever */
export const GATEWAY_IDLE_MS = 180_000
/** each chat has up to three tool processes of its own (documents, images, video): room for four chats' worth */
export const MAX_LIVE_MCP = 12
export const MCP_IDLE_MS = 10 * 60 * 1000

const KEY_NAMES = ['HEYCHAT_GATEWAY_KEY', 'OPENAI_COMPATIBLE_API_KEY']

function readEnvFile(path: string): Record<string, string> {
  const out: Record<string, string> = {}
  if (!existsSync(path)) return out
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line)
    if (!m) continue
    out[m[1]!] = m[2]!.replace(/^["']|["']$/g, '')
  }
  return out
}

const projectEnv = readEnvFile(join(PROJECT_ROOT, '.env.local'))

/** A setting: the shell's environment first, then this project's .env.local. */
export function setting(name: string): string | undefined {
  return process.env[name] || projectEnv[name] || undefined
}

/** The gateway address: the shell's HEYCHAT_GATEWAY_URL (or GATEWAY_URL), then this project's .env.local. */
export const GATEWAY_URL = (
  process.env.HEYCHAT_GATEWAY_URL ??
  process.env.GATEWAY_URL ??
  readEnvFile(join(PROJECT_ROOT, '.env.local')).HEYCHAT_GATEWAY_URL ??
  'https://gateway.heyopen.dev/v1'
).replace(/\/+$/, '')

let cachedKey: string | undefined

/**
 * The gateway key is read at run time and never stored by this app: the shell's
 * HEYCHAT_GATEWAY_KEY first, then this project's .env.local, then the env file
 * named by GATEWAY_ENV_FILE, if one is set.
 */
export function gatewayKey(): string | undefined {
  if (cachedKey) return cachedKey
  for (const name of KEY_NAMES) {
    const v = process.env[name]
    if (v) return (cachedKey = v)
  }
  const files = [join(PROJECT_ROOT, '.env.local'), process.env.GATEWAY_ENV_FILE].filter(
    (f): f is string => !!f,
  )
  for (const file of files) {
    const env = readEnvFile(file)
    for (const name of KEY_NAMES) if (env[name]) return (cachedKey = env[name])
  }
  return undefined
}
