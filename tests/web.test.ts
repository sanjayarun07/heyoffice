import { describe, expect, it } from 'vitest'
import { checkUrl, htmlToText, isPrivateAddress } from '../server/tools/web-lib'

describe('isPrivateAddress', () => {
  it.each([
    '127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.10', '169.254.169.254',
    '100.64.0.1', '0.0.0.0', '224.0.0.1', '::1', '::', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1',
    '::ffff:7f00:1', 'not-an-ip',
  ])('blocks %s', (ip) => expect(isPrivateAddress(ip)).toBe(true))
  it.each(['8.8.8.8', '1.1.1.1', '172.32.0.1', '100.63.0.1', '2606:4700:4700::1111'])(
    'allows %s',
    (ip) => expect(isPrivateAddress(ip)).toBe(false),
  )
})

describe('checkUrl', () => {
  it.each([
    'file:///etc/passwd', 'ftp://example.com/x', 'http://127.0.0.1:8811/api/conversations',
    'http://localhost:5190/', 'http://[::1]/', 'http://169.254.169.254/latest/meta-data',
    'http://user:pass@example.com/', 'http://printer.local/', 'nonsense',
  ])('refuses %s', (u) => expect(() => checkUrl(u)).toThrow())
  it('accepts a public page', () => {
    expect(checkUrl('https://example.com/a?b=1').hostname).toBe('example.com')
  })
})

describe('htmlToText', () => {
  it('keeps the words and drops scripts, styles and markup', () => {
    const html = `<html><head><title>Hello &amp; welcome</title><style>p{color:red}</style></head>
      <body><nav>Menu</nav><h1>Title</h1><p>First&nbsp;para with <b>bold</b>.</p>
      <script>alert("x")</script><ul><li>One</li><li>Two &#8212; dash</li></ul></body></html>`
    const { title, text } = htmlToText(html)
    expect(title).toBe('Hello & welcome')
    expect(text).toContain('Title')
    expect(text).toContain('First para with bold.')
    expect(text).toContain('- One')
    expect(text).toContain('- Two — dash')
    expect(text).not.toMatch(/alert|color:red|Menu|</)
  })
})
