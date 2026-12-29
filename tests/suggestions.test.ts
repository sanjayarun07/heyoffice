import { describe, expect, it } from 'vitest'
import { categoriesFor } from '../web/src/EmptyState'

describe('suggestion categories', () => {
  const ids = (tools: string[]) => categoriesFor(tools).map((c) => c.id)

  it('offers only the kinds whose tools are on', () => {
    expect(ids(['genoffice', 'web', 'images', 'media'])).toEqual(['workflows', 'ads', 'video', 'images', 'documents', 'research', 'ask'])
    expect(ids(['images', 'media'])).toEqual(['ads', 'video', 'images', 'ask'])
    expect(ids(['genoffice'])).toEqual(['documents', 'ask'])
  })

  it('always leaves something to show, even with every tool off', () => {
    expect(ids([])).toEqual(['ask'])
  })

  it('has unique card titles within a kind, since they are the list keys', () => {
    for (const c of categoriesFor(['genoffice', 'web', 'images', 'media']))
      expect(new Set(c.items.map((i) => i.title)).size).toBe(c.items.length)
  })
})
