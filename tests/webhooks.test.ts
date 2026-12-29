import { createHmac } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

const dir = mkdtempSync(join(tmpdir(), 'heyoffice-hooks-'))
process.env.HEYOFFICE_DATA = dir
// the test receiver runs on this machine
process.env.HEYOFFICE_WEBHOOK_ALLOW_LOCAL = '1'
const { fileBackend, useBackend } = await import('../server/db')
useBackend(fileBackend(dir, join(dir, 'conversations')))
const { checkWebhookUrl, createWebhook, isPrivateAddress, listWebhooks, notify, removeWebhook, signWebhook, testWebhook, MAX_WEBHOOKS } = await import('../server/webhooks')

describe('webhook addresses', () => {
  it('knows which addresses are not the public internet', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1', '[::1]', 'not-an-ip'])
      expect(isPrivateAddress(ip), ip).toBe(true)
    for (const ip of ['8.8.8.8', '172.32.0.1', '1.1.1.1', '2606:4700:4700::1111', '::ffff:8.8.8.8']) expect(isPrivateAddress(ip), ip).toBe(false)
  })

  it('takes only public https addresses unless local ones are allowed', () => {
    expect(checkWebhookUrl(' https://example.com/hook ', false)).toBe('https://example.com/hook')
    for (const bad of ['http://example.com/hook', 'ftp://example.com', 'https://localhost/x', 'https://127.0.0.1/x', 'https://[::1]/x', 'https://10.0.0.5/x', 'https://169.254.169.254/latest', 'https://user:pw@example.com/x', 'nonsense', '', 42])
      expect(() => checkWebhookUrl(bad, false), String(bad)).toThrow()
    expect(checkWebhookUrl('http://127.0.0.1:9999/hook', true)).toBe('http://127.0.0.1:9999/hook')
    // a public address still needs https, whatever is allowed locally
    expect(() => checkWebhookUrl('http://example.com/hook', true)).toThrow(/https/)
  })

  it('signs the time and the body together', () => {
    const expected = createHmac('sha256', 'whsec_x').update('1700000000.{"a":1}').digest('hex')
    expect(signWebhook('whsec_x', '{"a":1}', 1700000000)).toBe(`t=1700000000,v1=${expected}`)
  })
})

describe('webhook deliveries', () => {
  const got: Array<{ headers: http.IncomingHttpHeaders; body: string }> = []
  let answer = 200
  let server: http.Server
  let url = ''

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let body = ''
      req.on('data', (c) => (body += c))
      req.on('end', () => {
        got.push({ headers: req.headers, body })
        res.writeHead(answer)
        res.end()
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    url = `http://127.0.0.1:${(server.address() as { port: number }).port}/hook`
  })
  afterAll(() => new Promise((resolve) => server.close(resolve)))

  it('saves a webhook, shows its secret once, and sends a signed message when work finishes', async () => {
    const { webhook, secret } = await createWebhook('u1', { url })
    expect(secret).toMatch(/^whsec_/)
    expect(JSON.stringify(await listWebhooks('u1'))).not.toContain(secret)
    notify('u1', 'conversation.completed', { conversation: { id: 'c1', title: 'T' }, status: 'completed', reply: 'done', files: [] })
    notify('someone-else', 'conversation.completed', { conversation: { id: 'c2' } })
    notify(undefined, 'conversation.completed', {})
    await vi.waitFor(() => expect(got).toHaveLength(1))
    const { headers, body } = got[0]!
    expect(headers['x-heyoffice-event']).toBe('conversation.completed')
    const [, t, v1] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(String(headers['x-heyoffice-signature']))!
    expect(v1).toBe(createHmac('sha256', secret).update(`${t}.${body}`).digest('hex'))
    expect(JSON.parse(body)).toMatchObject({ event: 'conversation.completed', delivery: headers['x-heyoffice-delivery'], conversation: { id: 'c1' }, status: 'completed', reply: 'done' })
    await vi.waitFor(async () => expect((await listWebhooks('u1'))[0]!.lastStatus).toBe('HTTP 200'))

    answer = 500
    expect(await testWebhook('u1', webhook.id)).toEqual({ ok: false, status: 'HTTP 500' })
    answer = 200
    expect(await testWebhook('u1', webhook.id)).toEqual({ ok: true, status: 'HTTP 200' })
    expect(JSON.parse(got.at(-1)!.body).event).toBe('ping')

    await expect(removeWebhook('u2', webhook.id)).rejects.toMatchObject({ status: 404 })
    await removeWebhook('u1', webhook.id)
    expect(await listWebhooks('u1')).toEqual([])
  })

  it('sends only the events a webhook asked for, and caps how many an account holds', async () => {
    const before = got.length
    const { webhook } = await createWebhook('u3', { url, events: ['tool.completed', 'made.up'] })
    expect(webhook.events).toEqual(['tool.completed'])
    notify('u3', 'conversation.completed', {})
    notify('u3', 'tool.completed', { tool: 'trim_video' })
    await vi.waitFor(() => expect(got.length).toBe(before + 1))
    expect(JSON.parse(got.at(-1)!.body)).toMatchObject({ event: 'tool.completed', tool: 'trim_video' })
    for (let i = 1; i < MAX_WEBHOOKS; i++) await createWebhook('u3', { url })
    await expect(createWebhook('u3', { url })).rejects.toMatchObject({ status: 409 })
  })

  it('reports an address that does not answer', async () => {
    const { webhook } = await createWebhook('u4', { url: 'http://127.0.0.1:9/nothing-here' })
    const result = await testWebhook('u4', webhook.id)
    expect(result.ok).toBe(false)
    expect(result.status).toMatch(/^No answer/)
  })
})
