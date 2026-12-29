import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { setting } from './config'
import { db, type ApiKey, type User } from './db'
import { HttpError } from './store'

export type { User } from './db'

export interface PublicUser {
  id: string
  email: string
  name: string
}

const SESSION_COOKIE = 'ho_session'
const OAUTH_COOKIE = 'ho_oauth'
const SESSION_MS = 30 * 24 * 60 * 60 * 1000
const OAUTH_MS = 10 * 60 * 1000
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
export const MIN_PASSWORD = 8
const MAX_PASSWORD = 200

export const PUBLIC_URL = setting('HEYOFFICE_PUBLIC_URL')?.replace(/\/+$/, '')
const SECURE_COOKIES = PUBLIC_URL?.startsWith('https://') ?? false
const SIGNUP_OPEN = (setting('HEYOFFICE_SIGNUP') ?? 'open') !== 'closed'
const SIGNUP_CODE = setting('HEYOFFICE_SIGNUP_CODE')
const GOOGLE_ID = setting('GOOGLE_CLIENT_ID')
const GOOGLE_SECRET = setting('GOOGLE_CLIENT_SECRET')
/**
 * Email domains that may have an account. Default: openledger.xyz only.
 * HEYOFFICE_ALLOWED_DOMAINS is a comma-separated list; `*` allows any domain.
 */
export const ALLOWED_DOMAINS: string[] | undefined = (() => {
  const raw = (setting('HEYOFFICE_ALLOWED_DOMAINS') ?? 'openledger.xyz').trim().toLowerCase()
  if (raw === '*') return undefined
  return raw.split(',').map((d) => d.trim().replace(/^@/, '')).filter(Boolean)
})()

export function domainAllowed(email: string): boolean {
  if (!ALLOWED_DOMAINS) return true
  const domain = email.slice(email.lastIndexOf('@') + 1).toLowerCase()
  return ALLOWED_DOMAINS.includes(domain)
}

function domainMessage(): string {
  return `Only ${ALLOWED_DOMAINS!.map((d) => `@${d}`).join(' or ')} addresses can use this HeyOffice`
}

export const googleEnabled = !!(GOOGLE_ID && GOOGLE_SECRET)

export function toPublic(user: User): PublicUser {
  return { id: user.id, email: user.email, name: user.name }
}

/**
 * Conversations made before accounts existed belong to the first account
 * created, so nothing is lost when sign-in is switched on.
 */
let firstUser: string | undefined

export async function legacyOwnerId(): Promise<string | undefined> {
  // the oldest account never changes once there is one, and this is asked on every request
  return (firstUser ??= await (await db()).firstUserId())
}

// ---------- passwords ----------

function scryptAsync(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    // N=2^15 is OWASP's minimum for scrypt; the work is off the main thread in libuv's pool
    scrypt(password, salt, 64, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (err, key) =>
      err ? reject(err) : resolve(key),
    )
  })
}

async function hashPassword(password: string): Promise<{ salt: string; hash: string }> {
  const salt = randomBytes(16)
  return { salt: salt.toString('base64'), hash: (await scryptAsync(password, salt)).toString('base64') }
}

const DUMMY = { salt: randomBytes(16).toString('base64'), hash: randomBytes(64).toString('base64') }

async function verifyPassword(password: string, stored: { salt: string; hash: string }): Promise<boolean> {
  const expected = Buffer.from(stored.hash, 'base64')
  const actual = await scryptAsync(password, Buffer.from(stored.salt, 'base64'))
  return expected.length === actual.length && timingSafeEqual(expected, actual)
}

// ---------- sign-in attempts ----------

const ATTEMPT_WINDOW_MS = 15 * 60 * 1000
const MAX_ATTEMPTS = 8
/** per address rather than per account: higher, because a whole office can share one address */
const MAX_ATTEMPTS_PER_IP = 40

async function tooMany(key: string, max: number): Promise<boolean> {
  return (await (await db()).failures(key, Date.now() - ATTEMPT_WINDOW_MS)) >= max
}

async function recordFailure(key: string): Promise<void> {
  await (await db()).recordFailure(key, Date.now())
}

// ---------- cookies and sessions ----------

function parseCookies(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {}
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const i = part.indexOf('=')
    if (i <= 0) continue
    try {
      out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim())
    } catch {
      // a cookie that is not valid percent-encoding is none of ours: skip it
    }
  }
  return out
}

function cookie(name: string, value: string, maxAgeMs: number): string {
  return [
    `${name}=${encodeURIComponent(value)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.floor(maxAgeMs / 1000)}`,
    ...(SECURE_COOKIES ? ['Secure'] : []),
  ].join('; ')
}

function appendCookie(res: ServerResponse, value: string): void {
  const prev = res.getHeader('Set-Cookie')
  res.setHeader('Set-Cookie', [...(Array.isArray(prev) ? prev : prev ? [String(prev)] : []), value])
}

/** Only the hash of a session token is stored: a copy of sessions.json signs nobody in. */
const tokenHash = (token: string): string => createHash('sha256').update(token).digest('hex')

async function startSession(res: ServerResponse, user: User): Promise<void> {
  const token = randomBytes(32).toString('base64url')
  await (await db()).putSession(tokenHash(token), { userId: user.id, expiresAt: Date.now() + SESSION_MS })
  appendCookie(res, cookie(SESSION_COOKIE, token, SESSION_MS))
}

// ---------- access keys: the API and the MCP endpoint, for programs rather than browsers ----------

export const API_KEY_PREFIX = 'ho_'
export const MAX_API_KEYS = 10
const TOUCH_EVERY_MS = 60_000
const touched = new Map<string, number>()

export interface PublicApiKey {
  id: string
  name: string
  prefix: string
  createdAt: number
  lastUsedAt?: number
}
const publicKey = ({ id, name, prefix, createdAt, lastUsedAt }: ApiKey): PublicApiKey => ({ id, name, prefix, createdAt, lastUsedAt })

/** The key in an Authorization header, when the request carries one of ours. */
export function bearerKey(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization
  if (typeof header !== 'string') return undefined
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim())
  return match && match[1]!.startsWith(API_KEY_PREFIX) ? match[1] : undefined
}

export async function listApiKeys(user: User): Promise<PublicApiKey[]> {
  return (await (await db()).apiKeysOf(user.id)).map(publicKey)
}

/** Makes a key. `token` is the key itself, returned this once: only its hash is kept. */
export async function createApiKey(user: User, name: unknown): Promise<{ key: PublicApiKey; token: string }> {
  const store = await db()
  if ((await store.apiKeysOf(user.id)).length >= MAX_API_KEYS)
    throw new HttpError(409, `An account can hold ${MAX_API_KEYS} access keys. Remove one first.`)
  const label = (typeof name === 'string' ? name.trim() : '').slice(0, 60) || 'Access key'
  const token = API_KEY_PREFIX + randomBytes(32).toString('base64url')
  const key: ApiKey = { id: randomUUID(), userId: user.id, name: label, prefix: token.slice(0, 7), createdAt: Date.now() }
  await store.putApiKey(tokenHash(token), key)
  return { key: publicKey(key), token }
}

export async function removeApiKey(user: User, id: string): Promise<void> {
  if (!(await (await db()).deleteApiKey(user.id, id))) throw new HttpError(404, 'No such access key')
}

async function userOfKey(token: string): Promise<User | undefined> {
  const store = await db()
  const key = await store.apiKeyByHash(tokenHash(token))
  if (!key) return undefined
  const now = Date.now()
  // "last used" is for its owner to spot a forgotten key: once a minute is exact enough, and saves a write per request
  if (now - (touched.get(key.id) ?? 0) > TOUCH_EVERY_MS) {
    touched.set(key.id, now)
    void store.touchApiKey(key.id, now).catch(() => undefined)
  }
  const user = await store.userById(key.userId)
  return user && domainAllowed(user.email) ? user : undefined
}

/** Who a browser session belongs to. Access keys are not looked at: see currentUser. */
export async function sessionUser(req: IncomingMessage): Promise<User | undefined> {
  const token = parseCookies(req)[SESSION_COOKIE]
  if (!token) return undefined
  const store = await db()
  const key = tokenHash(token)
  const session = await store.getSession(key)
  if (!session) return undefined
  if (session.expiresAt <= Date.now()) {
    void store.deleteSession(key).catch(() => undefined)
    return undefined
  }
  const user = await store.userById(session.userId)
  return user && domainAllowed(user.email) ? user : undefined
}

/** Who is asking: the owner of the access key the request carries, or else of its browser session. */
export async function currentUser(req: IncomingMessage): Promise<User | undefined> {
  const key = bearerKey(req)
  return key ? userOfKey(key) : sessionUser(req)
}

/** For managing access keys: a browser session only, so that a leaked key cannot mint or remove keys. */
export async function requireSessionUser(req: IncomingMessage): Promise<User> {
  if (bearerKey(req)) throw new HttpError(403, 'Access keys are managed from the HeyOffice page, not with an access key')
  const user = await sessionUser(req)
  if (!user) throw new HttpError(401, 'Sign in to continue')
  return user
}

export async function requireUser(req: IncomingMessage): Promise<User> {
  const user = await currentUser(req)
  if (!user) throw new HttpError(401, 'Sign in to continue')
  return user
}

export async function signOut(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const token = parseCookies(req)[SESSION_COOKIE]
  if (token) await (await db()).deleteSession(tokenHash(token))
  appendCookie(res, cookie(SESSION_COOKIE, '', 0))
}

// ---------- email and password ----------

export async function signupState(): Promise<{ open: boolean; needsCode: boolean; password: boolean }> {
  // the first account can always be created: without it nobody could get in
  const first = (await (await db()).userCount()) === 0
  const open = first || SIGNUP_OPEN
  return {
    open,
    needsCode: !first && SIGNUP_OPEN && !!SIGNUP_CODE,
    // A typed email proves nothing about who typed it. Where accounts are limited to certain domains and
    // Google can verify the address, new accounts come through Google only.
    password: open && !(ALLOWED_DOMAINS && googleEnabled),
  }
}

function cleanEmail(raw: unknown): string {
  const email = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (!EMAIL_RE.test(email) || email.length > 254) throw new HttpError(400, 'Enter a valid email address')
  return email
}

function cleanName(raw: unknown, email: string): string {
  const name = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim().slice(0, 80) : ''
  return name || email.split('@')[0]!
}

function sameText(a: string, b: string): boolean {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

export async function signUp(
  res: ServerResponse,
  body: { email?: unknown; password?: unknown; name?: unknown; code?: unknown },
): Promise<PublicUser> {
  const state = await signupState()
  if (!state.open) throw new HttpError(403, 'New accounts are closed. Ask the person who runs this HeyOffice.')
  if (!state.password) throw new HttpError(403, 'Create your account with "Continue with Google".')
  if (state.needsCode && !(typeof body.code === 'string' && sameText(body.code.trim(), SIGNUP_CODE!)))
    throw new HttpError(403, 'That invite code is not right')
  const email = cleanEmail(body.email)
  if (!domainAllowed(email)) throw new HttpError(403, domainMessage())
  const password = typeof body.password === 'string' ? body.password : ''
  if (password.length < MIN_PASSWORD)
    throw new HttpError(400, `Use a password of at least ${MIN_PASSWORD} characters`)
  if (password.length > MAX_PASSWORD) throw new HttpError(400, 'That password is too long')
  const store = await db()
  if (await store.userByEmail(email))
    throw new HttpError(409, 'An account with this email already exists. Sign in instead.')
  const user: User = {
    id: randomUUID(),
    email,
    name: cleanName(body.name, email),
    createdAt: Date.now(),
    password: await hashPassword(password),
  }
  // the insert itself refuses a second account for one email, however close together two sign-ups arrive
  if (!(await store.insertUser(user)))
    throw new HttpError(409, 'An account with this email already exists. Sign in instead.')
  await startSession(res, user)
  return toPublic(user)
}

/** sign-in attempts whose password is being checked right now, per email and per address */
const checking = new Map<string, number>()

export async function signIn(
  res: ServerResponse,
  body: { email?: unknown; password?: unknown },
  ip: string,
): Promise<PublicUser> {
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase().slice(0, 254) : ''
  const password = typeof body.password === 'string' ? body.password.slice(0, MAX_PASSWORD) : ''
  const keys = [`e:${email}`, `i:${ip}`]
  // attempts still being checked count too: otherwise a burst sent all at once passes before any failure is recorded
  if (
    (await tooMany(keys[0]!, MAX_ATTEMPTS - (checking.get(keys[0]!) ?? 0))) ||
    (await tooMany(keys[1]!, MAX_ATTEMPTS_PER_IP - (checking.get(keys[1]!) ?? 0)))
  )
    throw new HttpError(429, 'Too many attempts. Wait 15 minutes and try again.')
  const store = await db()
  for (const k of keys) checking.set(k, (checking.get(k) ?? 0) + 1)
  let user: Awaited<ReturnType<typeof store.userByEmail>>
  let ok = false
  try {
    user = await store.userByEmail(email)
    // the same work and the same answer whether or not the account exists
    ok = await verifyPassword(password, user?.password ?? DUMMY)
    if (!user?.password || !ok) await Promise.all(keys.map(recordFailure))
  } finally {
    for (const k of keys) {
      const n = (checking.get(k) ?? 1) - 1
      if (n > 0) checking.set(k, n)
      else checking.delete(k)
    }
  }
  if (!user?.password || !ok) throw new HttpError(401, 'Email or password is incorrect')
  await store.clearFailures(`e:${email}`)
  // an account from before the domain rule, or from a domain since removed, no longer gets in
  if (!domainAllowed(user.email)) throw new HttpError(403, domainMessage())
  await startSession(res, user)
  return toPublic(user)
}

// ---------- Google ----------

interface OAuthFlow {
  verifier: string
  nonce: string
  redirectUri: string
  expiresAt: number
}

const flows = new Map<string, OAuthFlow>()

const b64url = (buffer: Buffer): string => buffer.toString('base64url')

/** Starts the authorization-code flow with PKCE and returns the Google URL to send the browser to. */
export function googleStart(res: ServerResponse, origin: string): string {
  if (!googleEnabled) throw new HttpError(404, 'Google sign-in is not set up')
  const now = Date.now()
  for (const [key, flow] of flows) if (flow.expiresAt <= now) flows.delete(key)
  if (flows.size > 5000) throw new HttpError(503, 'Too many sign-ins in progress. Try again in a minute.')
  const state = b64url(randomBytes(24))
  const verifier = b64url(randomBytes(32))
  const nonce = b64url(randomBytes(16))
  const redirectUri = `${origin}/api/auth/google/callback`
  flows.set(state, { verifier, nonce, redirectUri, expiresAt: now + OAUTH_MS })
  // ties the flow to this browser: a callback link sent to someone else carries no matching cookie
  appendCookie(res, cookie(OAUTH_COOKIE, state, OAUTH_MS))
  const params = new URLSearchParams({
    client_id: GOOGLE_ID!,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: 'openid email profile',
    state,
    nonce,
    code_challenge: b64url(createHash('sha256').update(verifier).digest()),
    code_challenge_method: 'S256',
    prompt: 'select_account',
    // a hint for Google's account chooser; the real check is on the returned email
    ...(ALLOWED_DOMAINS?.length === 1 ? { hd: ALLOWED_DOMAINS[0]! } : {}),
  })
  return `https://accounts.google.com/o/oauth2/v2/auth?${params}`
}

interface GoogleClaims {
  iss?: string
  aud?: string
  exp?: number
  sub?: string
  email?: string
  email_verified?: boolean | string
  name?: string
  nonce?: string
}

/** The claims checks for an ID token received straight from Google's token endpoint over TLS. */
export function checkGoogleClaims(
  claims: GoogleClaims,
  expected: { clientId: string; nonce: string; allowed: (email: string) => boolean; now: number },
): { sub: string; email: string; name: string } {
  if (claims.iss !== 'https://accounts.google.com' && claims.iss !== 'accounts.google.com')
    throw new HttpError(401, 'Google sign-in failed: unexpected issuer')
  if (claims.aud !== expected.clientId) throw new HttpError(401, 'Google sign-in failed: wrong audience')
  if (!claims.exp || claims.exp * 1000 <= expected.now)
    throw new HttpError(401, 'Google sign-in failed: the sign-in expired')
  if (!claims.nonce || !sameText(claims.nonce, expected.nonce))
    throw new HttpError(401, 'Google sign-in failed: the sign-in did not start here')
  if (!claims.sub || !claims.email) throw new HttpError(401, 'Google sign-in failed: no account details')
  if (claims.email_verified !== true && claims.email_verified !== 'true')
    throw new HttpError(403, 'That Google account has no verified email address')
  const email = claims.email.toLowerCase()
  if (!expected.allowed(email)) throw new HttpError(403, ALLOWED_DOMAINS ? domainMessage() : 'That address cannot sign in here')
  return { sub: claims.sub, email, name: (claims.name ?? '').slice(0, 80) }
}

export async function googleCallback(
  req: IncomingMessage,
  res: ServerResponse,
  query: URLSearchParams,
): Promise<void> {
  if (!googleEnabled) throw new HttpError(404, 'Google sign-in is not set up')
  const state = query.get('state') ?? ''
  const bound = parseCookies(req)[OAUTH_COOKIE] ?? ''
  appendCookie(res, cookie(OAUTH_COOKIE, '', 0))
  const flow = flows.get(state)
  flows.delete(state)
  if (query.get('error')) throw new HttpError(401, 'Google sign-in was cancelled')
  if (!flow || !bound || !sameText(bound, state) || flow.expiresAt <= Date.now())
    throw new HttpError(401, 'That sign-in link expired. Start again.')
  const code = query.get('code')
  if (!code) throw new HttpError(400, 'Google sign-in failed: no code returned')

  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: GOOGLE_ID!,
      client_secret: GOOGLE_SECRET!,
      redirect_uri: flow.redirectUri,
      grant_type: 'authorization_code',
      code_verifier: flow.verifier,
    }),
    signal: AbortSignal.timeout(15_000),
  })
  if (!tokenRes.ok) throw new HttpError(502, 'Google sign-in failed: Google did not accept the sign-in')
  const idToken = ((await tokenRes.json()) as { id_token?: string }).id_token
  const payload = idToken?.split('.')[1]
  if (!payload) throw new HttpError(502, 'Google sign-in failed: no identity returned')
  let claims: GoogleClaims
  try {
    claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as GoogleClaims
  } catch {
    throw new HttpError(502, 'Google sign-in failed: unreadable identity')
  }
  const who = checkGoogleClaims(claims, {
    clientId: GOOGLE_ID!,
    nonce: flow.nonce,
    allowed: domainAllowed,
    now: Date.now(),
  })

  const store = await db()
  let user = await store.userByGoogleSub(who.sub)
  if (!user) {
    const byEmail = await store.userByEmail(who.email)
    if (byEmail) {
      // Google has verified this address; a password set on it never was. The Google owner keeps the
      // account, and the unverified password and any sessions made with it are dropped.
      byEmail.googleSub = who.sub
      const hadPassword = !!byEmail.password
      delete byEmail.password
      await store.updateUser(byEmail)
      if (hadPassword) await store.deleteSessionsOf(byEmail.id)
      user = byEmail
    } else {
      const count = await store.userCount()
      if (!(await signupState()).open || (SIGNUP_CODE && count > 0))
        throw new HttpError(403, 'There is no HeyOffice account for that Google address, and new accounts are by invitation.')
      user = {
        id: randomUUID(),
        email: who.email,
        name: who.name || who.email.split('@')[0]!,
        createdAt: Date.now(),
        googleSub: who.sub,
      }
      // two callbacks for one new address at once: the second finds the account the first made
      if (!(await store.insertUser(user))) {
        user = await store.userByEmail(who.email)
        if (!user) throw new HttpError(500, 'Could not create the account. Try again.')
      }
    }
  }
  await startSession(res, user)
}
