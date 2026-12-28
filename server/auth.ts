import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import { DATA_DIR, PROJECT_ROOT } from './config'
import { HttpError } from './store'

export interface User {
  id: string
  email: string
  name: string
  createdAt: number
  /** absent for an account that signs in with Google only */
  password?: { salt: string; hash: string }
  googleSub?: string
}

export interface PublicUser {
  id: string
  email: string
  name: string
}

interface Session {
  userId: string
  expiresAt: number
}

const USERS_FILE = join(DATA_DIR, 'users.json')
const SESSIONS_FILE = join(DATA_DIR, 'sessions.json')
const SESSION_COOKIE = 'ho_session'
const OAUTH_COOKIE = 'ho_oauth'
const SESSION_MS = 30 * 24 * 60 * 60 * 1000
const OAUTH_MS = 10 * 60 * 1000
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
export const MIN_PASSWORD = 8
const MAX_PASSWORD = 200

/** Values from the shell first, then this project's .env.local. Read once. */
const fileEnv: Record<string, string> = {}
{
  const file = join(PROJECT_ROOT, '.env.local')
  if (existsSync(file)) {
    for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
      const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line)
      if (m) fileEnv[m[1]!] = m[2]!.replace(/^["']|["']$/g, '')
    }
  }
}
function setting(name: string): string | undefined {
  return process.env[name] || fileEnv[name] || undefined
}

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

// ---------- storage ----------

let users: User[] | undefined
let sessions: Map<string, Session> | undefined
const writeQueue = new Map<string, Promise<void>>()

async function readJson<T>(file: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as T
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return fallback
    // a damaged accounts file must stop the server from quietly starting with no accounts
    throw new Error(`Cannot read ${file}: ${(err as Error).message}`)
  }
}

/** Atomic and serialized per file: a crash never leaves half a file, two writes never interleave. */
function persist(file: string, value: unknown): Promise<void> {
  const body = JSON.stringify(value)
  const next = (writeQueue.get(file) ?? Promise.resolve())
    .catch(() => undefined)
    .then(async () => {
      await mkdir(DATA_DIR, { recursive: true })
      const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
      await writeFile(tmp, body, { mode: 0o600 })
      await rename(tmp, file)
    })
  writeQueue.set(file, next)
  return next
}

async function loadUsers(): Promise<User[]> {
  return (users ??= await readJson<User[]>(USERS_FILE, []))
}

async function loadSessions(): Promise<Map<string, Session>> {
  if (sessions) return sessions
  const stored = await readJson<Record<string, Session>>(SESSIONS_FILE, {})
  const now = Date.now()
  sessions = new Map(Object.entries(stored).filter(([, s]) => s.expiresAt > now))
  return sessions
}

const saveUsers = (): Promise<void> => persist(USERS_FILE, users ?? [])
const saveSessions = (): Promise<void> => persist(SESSIONS_FILE, Object.fromEntries(sessions ?? []))

export function toPublic(user: User): PublicUser {
  return { id: user.id, email: user.email, name: user.name }
}

/**
 * Conversations made before accounts existed belong to the first account
 * created, so nothing is lost when sign-in is switched on.
 */
export async function legacyOwnerId(): Promise<string | undefined> {
  const list = await loadUsers()
  return list.length ? list.reduce((a, b) => (a.createdAt <= b.createdAt ? a : b)).id : undefined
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
const attempts = new Map<string, number[]>()

function tooMany(key: string, max: number): boolean {
  const now = Date.now()
  const recent = (attempts.get(key) ?? []).filter((t) => now - t < ATTEMPT_WINDOW_MS)
  if (recent.length) attempts.set(key, recent)
  else attempts.delete(key)
  return recent.length >= max
}

function recordFailure(key: string): void {
  const list = attempts.get(key) ?? []
  list.push(Date.now())
  attempts.set(key, list)
  // bounded: a flood of made-up emails cannot grow this without limit
  if (attempts.size > 10_000) attempts.delete(attempts.keys().next().value as string)
}

// ---------- cookies and sessions ----------

function parseCookies(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {}
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const i = part.indexOf('=')
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim())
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
  ;(await loadSessions()).set(tokenHash(token), { userId: user.id, expiresAt: Date.now() + SESSION_MS })
  await saveSessions()
  appendCookie(res, cookie(SESSION_COOKIE, token, SESSION_MS))
}

export async function currentUser(req: IncomingMessage): Promise<User | undefined> {
  const token = parseCookies(req)[SESSION_COOKIE]
  if (!token) return undefined
  const all = await loadSessions()
  const key = tokenHash(token)
  const session = all.get(key)
  if (!session) return undefined
  if (session.expiresAt <= Date.now()) {
    all.delete(key)
    void saveSessions()
    return undefined
  }
  const user = (await loadUsers()).find((u) => u.id === session.userId)
  return user && domainAllowed(user.email) ? user : undefined
}

export async function requireUser(req: IncomingMessage): Promise<User> {
  const user = await currentUser(req)
  if (!user) throw new HttpError(401, 'Sign in to continue')
  return user
}

export async function signOut(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const token = parseCookies(req)[SESSION_COOKIE]
  if (token && (await loadSessions()).delete(tokenHash(token))) await saveSessions()
  appendCookie(res, cookie(SESSION_COOKIE, '', 0))
}

async function endSessionsOf(userId: string): Promise<void> {
  const all = await loadSessions()
  for (const [key, s] of all) if (s.userId === userId) all.delete(key)
  await saveSessions()
}

// ---------- email and password ----------

export async function signupState(): Promise<{ open: boolean; needsCode: boolean; password: boolean }> {
  // the first account can always be created: without it nobody could get in
  const first = (await loadUsers()).length === 0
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
  const list = await loadUsers()
  if (list.some((u) => u.email === email))
    throw new HttpError(409, 'An account with this email already exists. Sign in instead.')
  const hashed = await hashPassword(password)
  // checked again after the slow hash: two sign-ups for one email must not both get through
  if (list.some((u) => u.email === email))
    throw new HttpError(409, 'An account with this email already exists. Sign in instead.')
  const user: User = {
    id: randomUUID(),
    email,
    name: cleanName(body.name, email),
    createdAt: Date.now(),
    password: hashed,
  }
  list.push(user)
  await saveUsers()
  await startSession(res, user)
  return toPublic(user)
}

export async function signIn(
  res: ServerResponse,
  body: { email?: unknown; password?: unknown },
  ip: string,
): Promise<PublicUser> {
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase().slice(0, 254) : ''
  const password = typeof body.password === 'string' ? body.password.slice(0, MAX_PASSWORD) : ''
  const keys = [`e:${email}`, `i:${ip}`]
  if (tooMany(keys[0]!, MAX_ATTEMPTS) || tooMany(keys[1]!, MAX_ATTEMPTS_PER_IP))
    throw new HttpError(429, 'Too many attempts. Wait 15 minutes and try again.')
  const user = (await loadUsers()).find((u) => u.email === email)
  // the same work and the same answer whether or not the account exists
  const ok = await verifyPassword(password, user?.password ?? DUMMY)
  if (!user?.password || !ok) {
    keys.forEach(recordFailure)
    throw new HttpError(401, 'Email or password is incorrect')
  }
  attempts.delete(`e:${email}`)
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

  const list = await loadUsers()
  let user = list.find((u) => u.googleSub === who.sub)
  if (!user) {
    const byEmail = list.find((u) => u.email === who.email)
    if (byEmail) {
      // Google has verified this address; a password set on it never was. The Google owner keeps the
      // account, and the unverified password and any sessions made with it are dropped.
      byEmail.googleSub = who.sub
      if (byEmail.password) {
        delete byEmail.password
        await endSessionsOf(byEmail.id)
      }
      user = byEmail
    } else {
      if (!(await signupState()).open || SIGNUP_CODE && list.length > 0)
        throw new HttpError(403, 'There is no HeyOffice account for that Google address, and new accounts are by invitation.')
      user = {
        id: randomUUID(),
        email: who.email,
        name: who.name || who.email.split('@')[0]!,
        createdAt: Date.now(),
        googleSub: who.sub,
      }
      list.push(user)
    }
    await saveUsers()
  }
  await startSession(res, user)
}
