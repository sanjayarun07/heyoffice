import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

process.env.HEYOFFICE_DATA = mkdtempSync(join(tmpdir(), 'heyoffice-test-'))
const { checkGoogleClaims, domainAllowed } = await import('../server/auth')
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
