import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

process.env.HEYOFFICE_DATA = mkdtempSync(join(tmpdir(), 'heyoffice-test-'))
const { checkGoogleClaims, domainAllowed, bearerKey, createApiKey, currentUser, listApiKeys, removeApiKey, requireSessionUser, MAX_API_KEYS } = await import('../server/auth')
const { db, fileBackend, useBackend } = await import('../server/db')
// a folder of its own: without this the tests would use whichever database .env.local names
useBackend(fileBackend(process.env.HEYOFFICE_DATA, join(process.env.HEYOFFICE_DATA!, 'conversations')))
const { HttpError } = await import('../server/store')

const good = {
  iss: 'https://accounts.google.com',
  aud: 'client-1',
  exp: 2_000_000_000,
  sub: 'g-123',
  email: 'Person@OpenLedger.xyz',
  email_verified: true,
  name: 'A Person',
  nonce: 'nonce-1',
}
const expected = { clientId: 'client-1', nonce: 'nonce-1', allowed: domainAllowed, now: 1_900_000_000_000 }

describe('domainAllowed', () => {
  it('allows only openledger.xyz by default', () => {
    expect(domainAllowed('a@openledger.xyz')).toBe(true)
    expect(domainAllowed('a@OPENLEDGER.XYZ')).toBe(true)
    expect(domainAllowed('a@gmail.com')).toBe(false)
    expect(domainAllowed('a@openledger.xyz.evil.com')).toBe(false)
    expect(domainAllowed('a@evil-openledger.xyz')).toBe(false)
    expect(domainAllowed('openledger.xyz@evil.com')).toBe(false)
  })
})

describe('checkGoogleClaims', () => {
  it('accepts a valid identity and lower-cases the email', () => {
    expect(checkGoogleClaims(good, expected)).toEqual({
      sub: 'g-123',
      email: 'person@openledger.xyz',
      name: 'A Person',
    })
  })
  it.each([
    ['another issuer', { iss: 'https://evil.example' }],
    ['a token for another app', { aud: 'client-2' }],
    ['an expired token', { exp: 1_000_000_000 }],
    ['a different nonce', { nonce: 'other' }],
    ['a missing nonce', { nonce: undefined }],
    ['an unverified email', { email_verified: false }],
    ['an address outside the domain', { email: 'person@gmail.com' }],
    ['a missing subject', { sub: undefined }],
  ])('rejects %s', (_label, change) => {
    expect(() => checkGoogleClaims({ ...good, ...change }, expected)).toThrow(HttpError)
  })
})

describe('access keys', () => {
  const req = (headers: Record<string, string>) => ({ headers }) as never
  const person = { id: 'u-key', email: 'k@openledger.xyz', name: 'K', createdAt: 1 }

  it('reads only our own keys from an Authorization header', () => {
    expect(bearerKey(req({ authorization: 'Bearer ho_abc' }))).toBe('ho_abc')
    expect(bearerKey(req({ authorization: 'bearer   ho_abc ' }))).toBe('ho_abc')
    expect(bearerKey(req({ authorization: 'Bearer sk-other' }))).toBeUndefined()
    expect(bearerKey(req({ authorization: 'Basic ho_abc' }))).toBeUndefined()
    expect(bearerKey(req({}))).toBeUndefined()
  })

  it('signs a request in with a key, shows the key once and never stores it', async () => {
    await (await db()).insertUser(person)
    const { key, token } = await createApiKey(person, '  Claude desktop  ')
    expect(token).toMatch(/^ho_[A-Za-z0-9_-]{43}$/)
    expect(key).toMatchObject({ name: 'Claude desktop', prefix: token.slice(0, 7) })
    expect(JSON.stringify(await listApiKeys(person))).not.toContain(token.slice(8))
    expect((await currentUser(req({ authorization: `Bearer ${token}` })))?.id).toBe('u-key')
    expect(await currentUser(req({ authorization: `Bearer ${token}x` }))).toBeUndefined()
    await removeApiKey(person, key.id)
    expect(await currentUser(req({ authorization: `Bearer ${token}` }))).toBeUndefined()
    await expect(removeApiKey(person, key.id)).rejects.toMatchObject({ status: 404 })
  })

  it('does not let a key manage keys, and caps how many an account holds', async () => {
    const { token } = await createApiKey(person, 'one')
    await expect(requireSessionUser(req({ authorization: `Bearer ${token}` }))).rejects.toMatchObject({ status: 403 })
    await expect(requireSessionUser(req({}))).rejects.toMatchObject({ status: 401 })
    for (let i = 1; i < MAX_API_KEYS; i++) await createApiKey(person, `k${i}`)
    await expect(createApiKey(person, 'one too many')).rejects.toMatchObject({ status: 409 })
  })
})
