/**
 * Webhooks: an account registers an address, and HeyOffice posts a signed message to it when a chat turn or a
 * direct tool call finishes, so a program does not have to keep asking. Deliveries leave this server for an
 * address a person typed, so the address is checked twice: when it is saved, and again at the moment of
 * connecting, against the address the name really resolves to.
 */
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { lookup as dnsLookup } from 'node:dns'
import http from 'node:http'
import https from 'node:https'
import { isIP } from 'node:net'
import { PUBLIC_URL } from './auth'
import { setting } from './config'
import { db, type Webhook } from './db'
import { HttpError } from './store'

export const WEBHOOK_EVENTS = ['conversation.completed', 'tool.completed'] as const
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number]
export const MAX_WEBHOOKS = 5
const TIMEOUT_MS = 10_000
const MAX_BODY = 256 * 1024
/** waits before the second, third and fourth attempt */
const RETRY_AFTER_MS = [5_000, 30_000, 120_000]
/** for a development machine and the tests: lets a webhook point at this computer */
const ALLOW_LOCAL = /^(1|true|yes)$/i.test(setting('HEYOFFICE_WEBHOOK_ALLOW_LOCAL') ?? '')

/** Addresses that are this machine, a private network or otherwise not the public internet. */
export function isPrivateAddress(address: string): boolean {
  const ip = address.toLowerCase().replace(/^\[|\]$/g, '')
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip)
  if (mapped) return isPrivateAddress(mapped[1]!)
  if (isIP(ip) === 4) {
    const [a, b] = ip.split('.').map(Number) as [number, number]
    return (
      a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0) ||
      (a === 198 && (b === 18 || b === 19))
    )
  }
  if (isIP(ip) === 6) return ip === '::' || ip === '::1' || /^f[cd]/.test(ip) || /^fe[89ab]/.test(ip) || ip.startsWith('ff') || ip.startsWith('64:ff9b:')
  return true
}

/** Checks an address a person gave for a webhook. Throws with what to change. */
export function checkWebhookUrl(value: unknown, allowLocal = ALLOW_LOCAL): string {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text || text.length > 500) throw new HttpError(400, 'Give the address to send to, such as https://example.com/hooks/heyoffice')
  let url: URL
  try {
    url = new URL(text)
  } catch {
    throw new HttpError(400, 'That is not a web address')
  }
  if (url.username || url.password) throw new HttpError(400, 'Leave the user name and password out of the address')
  const host = url.hostname.replace(/^\[|\]$/g, '')
  const local = host === 'localhost' || host.endsWith('.localhost') || (isIP(host) !== 0 && isPrivateAddress(host))
  if (local && !allowLocal) throw new HttpError(400, 'A webhook must go to a public address, not to this machine or a private network')
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local && allowLocal)) throw new HttpError(400, 'A webhook address must start with https://')
  return url.toString()
}

/** `t=<seconds>,v1=<hex>`: HMAC-SHA256 of "<seconds>.<body>" with the webhook's secret. */
export function signWebhook(secret: string, body: string, seconds: number): string {
  return `t=${seconds},v1=${createHmac('sha256', secret).update(`${seconds}.${body}`).digest('hex')}`
}

export interface PublicWebhook {
  id: string
  url: string
  events: string[]
  createdAt: number
  lastAt?: number
  lastStatus?: string
}
const publicHook = ({ id, url, events, createdAt, lastAt, lastStatus }: Webhook): PublicWebhook => ({ id, url, events, createdAt, lastAt, lastStatus })

export async function listWebhooks(userId: string): Promise<PublicWebhook[]> {
  return (await (await db()).webhooksOf(userId)).map(publicHook)
}

/** Saves a webhook. `secret` signs its deliveries and is returned this once. */
export async function createWebhook(userId: string, input: { url?: unknown; events?: unknown }): Promise<{ webhook: PublicWebhook; secret: string }> {
  const store = await db()
  if ((await store.webhooksOf(userId)).length >= MAX_WEBHOOKS) throw new HttpError(409, `An account can hold ${MAX_WEBHOOKS} webhooks. Remove one first.`)
  const url = checkWebhookUrl(input.url)
  const asked = Array.isArray(input.events) ? WEBHOOK_EVENTS.filter((e) => (input.events as unknown[]).includes(e)) : []
  const hook: Webhook = { id: randomUUID(), userId, url, secret: `whsec_${randomBytes(24).toString('base64url')}`, events: asked.length ? asked : [...WEBHOOK_EVENTS], createdAt: Date.now() }
  await store.putWebhook(hook)
  return { webhook: publicHook(hook), secret: hook.secret }
}

export async function removeWebhook(userId: string, id: string): Promise<void> {
  if (!(await (await db()).deleteWebhook(userId, id))) throw new HttpError(404, 'No such webhook')
}

/** One POST. Resolves with the status code; rejects when the address is refused or does not answer. */
function post(target: string, headers: Record<string, string>, body: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const url = new URL(target)
    const host = url.hostname.replace(/^\[|\]$/g, '')
    // an address written as numbers is never looked up, so it is checked here
    if (isIP(host) !== 0 && isPrivateAddress(host) && !ALLOW_LOCAL) return reject(new Error('private address'))
    const request = (url.protocol === 'https:' ? https : http).request(
      url,
      {
        method: 'POST',
        headers: { ...headers, 'Content-Length': Buffer.byteLength(body) },
        timeout: TIMEOUT_MS,
        // The name is resolved here, at connect time, and every address it gives is checked: a name that pointed
        // at a public address when the webhook was saved cannot be switched to this network afterwards.
        lookup: (hostname, options, callback) => {
          dnsLookup(hostname, { ...(options as object), all: true }, (err, found) => {
            if (err) return (callback as (e: Error) => void)(err)
            const list = found as unknown as Array<{ address: string; family: number }>
            if (!list.length) return (callback as (e: Error) => void)(new Error('no address'))
            if (!ALLOW_LOCAL && list.some((a) => isPrivateAddress(a.address))) return (callback as (e: Error) => void)(new Error('private address'))
            if ((options as { all?: boolean }).all) (callback as (e: null, a: unknown) => void)(null, list)
            else (callback as (e: null, a: string, f: number) => void)(null, list[0]!.address, list[0]!.family)
          })
        },
      },
      (response) => {
        // the answer's body is of no use: drop it, and never follow a redirect
        response.resume()
        resolve(response.statusCode ?? 0)
      },
    )
    request.on('timeout', () => request.destroy(new Error('timed out')))
    request.on('error', reject)
    request.end(body)
  })
}

async function attempt(hook: Webhook, event: string, body: string, delivery: string): Promise<{ ok: boolean; status: string }> {
  const seconds = Math.floor(Date.now() / 1000)
  try {
    const code = await post(
      hook.url,
      {
        'Content-Type': 'application/json',
        'User-Agent': 'HeyOffice-Webhook/1',
        'X-HeyOffice-Event': event,
        'X-HeyOffice-Delivery': delivery,
        'X-HeyOffice-Signature': signWebhook(hook.secret, body, seconds),
      },
      body,
    )
    return { ok: code >= 200 && code < 300, status: `HTTP ${code}` }
  } catch (err) {
    const reason = (err as Error).message
    if (reason === 'private address') return { ok: false, status: 'Refused: the address is not public' }
    const code = (err as NodeJS.ErrnoException).code ?? ''
    const why =
      reason === 'timed out' || code === 'ETIMEDOUT'
        ? 'timed out'
        : code === 'ENOTFOUND' || code === 'EAI_AGAIN'
          ? 'the name was not found'
          : code === 'ECONNREFUSED'
            ? 'connection refused'
            : code === 'EPROTO' || /^(ERR_TLS|CERT_|DEPTH_|UNABLE_|SELF_SIGNED|ERR_SSL)/.test(code)
              ? 'no secure connection'
              : 'could not connect'
    return { ok: false, status: `No answer (${why})` }
  }
}

async function note(hook: Webhook, status: string): Promise<void> {
  await (await db()).noteWebhook(hook.id, status, Date.now()).catch(() => undefined)
}

/** Sends with retries. The retries live in this process: a restart drops the ones still waiting. */
function send(hook: Webhook, event: string, body: string, delivery: string, tries = 0): void {
  void attempt(hook, event, body, delivery).then(async (result) => {
    await note(hook, tries ? `${result.status} (attempt ${tries + 1})` : result.status)
    const wait = RETRY_AFTER_MS[tries]
    // a refused address will be refused again
    if (result.ok || wait === undefined || result.status.startsWith('Refused')) return
    setTimeout(() => send(hook, event, body, delivery, tries + 1), wait).unref()
  })
}

function bodyOf(event: string, delivery: string, data: Record<string, unknown>): string {
  let body = JSON.stringify({ event, delivery, created_at: new Date().toISOString(), ...data })
  // a very long reply is cut, never the structure around it
  if (Buffer.byteLength(body) > MAX_BODY && typeof data.reply === 'string')
    body = JSON.stringify({ event, delivery, created_at: new Date().toISOString(), ...data, reply: `${data.reply.slice(0, 20_000)}…`, reply_cut: true })
  return body
}

/** Tells every webhook of the account that listens for this event. Returns at once; never throws. */
export function notify(userId: string | undefined, event: WebhookEvent, data: Record<string, unknown>): void {
  if (!userId) return
  void (async () => {
    const hooks = (await (await db()).webhooksOf(userId)).filter((h) => h.events.includes(event))
    for (const hook of hooks) {
      const delivery = randomUUID()
      send(hook, event, bodyOf(event, delivery, data), delivery)
    }
  })().catch((err) => console.error('[webhooks]', err))
}

/** Sends a "ping" now and reports what the address answered, for the Test button. */
export async function testWebhook(userId: string, id: string): Promise<{ ok: boolean; status: string }> {
  const hook = (await (await db()).webhooksOf(userId)).find((h) => h.id === id)
  if (!hook) throw new HttpError(404, 'No such webhook')
  const delivery = randomUUID()
  const result = await attempt(hook, 'ping', bodyOf('ping', delivery, { message: 'This is a test from HeyOffice.' }), delivery)
  await note(hook, result.status)
  return result
}

/** The address a file of a conversation is downloaded from, when this server knows its public address. */
export const fileUrl = (conversationId: string, path: string): string | undefined =>
  PUBLIC_URL ? `${PUBLIC_URL}/api/conversations/${conversationId}/file?path=${encodeURIComponent(path)}` : undefined
