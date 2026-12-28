import { lookup as dnsLookup } from 'node:dns'
import { isIP } from 'node:net'
import { Agent, fetch as undiciFetch } from 'undici'

const MAX_BYTES = 2 * 1024 * 1024
const MAX_REDIRECTS = 5
const TIMEOUT_MS = 20_000

/** True for addresses a web fetch has no business reaching: this machine, the local network, cloud metadata. */
export function isPrivateAddress(address: string): boolean {
  const ip = address.toLowerCase().replace(/^\[|\]$/g, '')
  if (isIP(ip) === 4) {
    const [a = 0, b = 0] = ip.split('.').map(Number)
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) || // carrier-grade NAT
      (a === 169 && b === 254) || // link-local, cloud metadata
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224 // multicast and reserved
    )
  }
  if (isIP(ip) === 6) {
    if (ip === '::' || ip === '::1') return true
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip)
    if (mapped) return isPrivateAddress(mapped[1]!)
    // IPv4-mapped in hex form, unique local, link-local, multicast
    return /^::ffff:/.test(ip) || /^f[cd]/.test(ip) || /^fe[89ab]/.test(ip) || /^ff/.test(ip)
  }
  return true
}

/**
 * The address check runs where the connection is made, on the very addresses
 * the socket will use, so a host that resolves to a public address when checked
 * and a private one when fetched gets nowhere.
 */
const guarded = new Agent({
  connect: {
    lookup(hostname, options, callback) {
      dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
        if (err) return callback(err, '', 0)
        const list = addresses as Array<{ address: string; family: number }>
        const blocked = list.find((a) => isPrivateAddress(a.address))
        if (blocked || !list.length)
          return callback(new Error(`Refused: ${hostname} resolves to a private address`), '', 0)
        if ((options as { all?: boolean }).all)
          (callback as unknown as (e: null, a: typeof list) => void)(null, list)
        else callback(null, list[0]!.address, list[0]!.family)
      })
    },
  },
})

export function checkUrl(raw: string): URL {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error('Not a valid URL')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    throw new Error('Only http and https URLs can be fetched')
  if (url.username || url.password) throw new Error('URLs with credentials are not fetched')
  const host = url.hostname.replace(/^\[|\]$/g, '')
  // a literal address never goes through DNS, so it is checked here
  if (isIP(host) && isPrivateAddress(host)) throw new Error('Refused: private address')
  if (/^localhost$|\.localhost$|\.local$|\.internal$/i.test(host))
    throw new Error('Refused: local host name')
  return url
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  rsquo: '’',
  lsquo: '‘',
  rdquo: '”',
  ldquo: '“',
  copy: '©',
}

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, body: string) => {
    if (body[0] === '#') {
      const code = body[1]?.toLowerCase() === 'x' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
    }
    return ENTITIES[body.toLowerCase()] ?? whole
  })
}

/** Readable text out of an HTML page: no scripts, styles or markup; headings, paragraphs and list items on their own lines. */
export function htmlToText(html: string): { title: string; text: string } {
  const title = decodeEntities(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? '')
    .replace(/\s+/g, ' ')
    .trim()
  const text = decodeEntities(
    html
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<(script|style|noscript|svg|template|head|nav|footer|form|iframe)\b[\s\S]*?<\/\1\s*>/gi, ' ')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<li\b[^>]*>/gi, '\n- ')
      .replace(/<\/(p|div|section|article|h[1-6]|li|tr|table|ul|ol|blockquote|pre|header|main)\s*>/gi, '\n')
      .replace(/<h[1-6]\b[^>]*>/gi, '\n\n')
      .replace(/<\/t[dh]\s*>/gi, ' | ')
      .replace(/<[^>]+>/g, ''),
  )
    .replace(/[ \t\f\v\u00a0]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return { title, text }
}

export interface Fetched {
  url: string
  status: number
  contentType: string
  title: string
  text: string
  truncated: boolean
}

export async function fetchPage(raw: string, maxChars: number, signal?: AbortSignal): Promise<Fetched> {
  let url = checkUrl(raw)
  const timeout = AbortSignal.timeout(TIMEOUT_MS)
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
  for (let hop = 0; ; hop++) {
    const res = await undiciFetch(url, {
      dispatcher: guarded,
      redirect: 'manual',
      signal: combined,
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; web-fetch-tool)',
        Accept: 'text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.5',
        'Accept-Language': 'en',
      },
    }).catch((err: Error & { cause?: Error }) => {
      if (timeout.aborted) throw new Error(`The page did not answer within ${TIMEOUT_MS / 1000} seconds`)
      // "fetch failed" says nothing; the cause says why (refused address, DNS, TLS)
      throw new Error(err.cause?.message ? `Could not fetch the page: ${err.cause.message}` : err.message)
    })
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      await res.body?.cancel()
      if (hop >= MAX_REDIRECTS) throw new Error('Too many redirects')
      // every hop is checked again: a public page must not bounce the fetch to a private address
      url = checkUrl(new URL(res.headers.get('location')!, url).toString())
      continue
    }
    const contentType = (res.headers.get('content-type') ?? '').toLowerCase()
    const readable =
      !contentType || /^text\/|json|xml|javascript/.test(contentType.split(';')[0]!.trim())
    if (!readable) {
      await res.body?.cancel()
      throw new Error(`This URL is ${contentType.split(';')[0]}, not a text page; it was not downloaded`)
    }
    const chunks: Uint8Array[] = []
    let size = 0
    let cut = false
    if (res.body) {
      const reader = res.body.getReader()
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        size += value.length
        chunks.push(value)
        if (size >= MAX_BYTES) {
          cut = true
          await reader.cancel()
          break
        }
      }
    }
    const body = Buffer.concat(chunks).toString('utf8')
    const isHtml = /html/.test(contentType) || /^\s*<(!doctype|html)/i.test(body)
    const { title, text } = isHtml ? htmlToText(body) : { title: '', text: body.trim() }
    return {
      url: url.toString(),
      status: res.status,
      contentType: contentType.split(';')[0] ?? '',
      title,
      text: text.slice(0, maxChars),
      truncated: cut || text.length > maxChars,
    }
  }
}

export interface SearchResult {
  title: string
  url: string
  snippet: string
}

/** Search through the gateway's own search tools: the primary provider first, its fallback if that fails. */
export async function searchWeb(
  gatewayUrl: string,
  key: string,
  query: string,
  maxResults: number,
  signal?: AbortSignal,
): Promise<{ results: SearchResult[]; via: string }> {
  let lastError = 'no search tool answered'
  for (const tool of ['web-search', 'web-search-fallback']) {
    try {
      const res = await fetch(`${gatewayUrl}/search/${tool}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        body: JSON.stringify({ query, max_results: maxResults }),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(40_000)]) : AbortSignal.timeout(40_000),
      })
      if (!res.ok) {
        lastError = `${tool} returned ${res.status}`
        continue
      }
      const body = (await res.json()) as { results?: Array<Partial<SearchResult>> }
      const results = (body.results ?? [])
        .filter((r) => typeof r.url === 'string' && r.url)
        .slice(0, maxResults)
        .map((r) => ({
          title: String(r.title ?? '').slice(0, 200),
          url: String(r.url),
          snippet: String(r.snippet ?? '').replace(/\s+/g, ' ').slice(0, 600),
        }))
      return { results, via: tool }
    } catch (err) {
      if (signal?.aborted) throw err
      lastError = `${tool}: ${(err as Error).message}`
    }
  }
  throw new Error(`Search failed (${lastError})`)
}
