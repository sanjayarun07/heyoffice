import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { EXAMPLES, examplesFor } from '../web/src/studioExamples'

const PUBLIC = join(__dirname, '..', 'web', 'public', 'studio')

describe('media studio examples', () => {
  it('ships every file an example points at', () => {
    for (const e of EXAMPLES)
      for (const name of [e.src, e.poster, ...(e.more ?? [])])
        if (name) expect(existsSync(join(PUBLIC, name)), `${e.id}: ${name}`).toBe(true)
  })

  it('gives every example a request and a still to show', () => {
    expect(new Set(EXAMPLES.map((e) => e.id)).size).toBe(EXAMPLES.length)
    for (const e of EXAMPLES) {
      expect(e.prompt.length, e.id).toBeGreaterThan(40)
      expect(e.needs.length, e.id).toBeGreaterThan(0)
      if (e.kind === 'video') expect(e.poster, e.id).toBeTruthy()
    }
  })

  it('shows only what the switched-on tool servers can make', () => {
    expect(examplesFor('all', ['images', 'media'])).toHaveLength(EXAMPLES.length)
    expect(examplesFor('all', [])).toEqual([])
    const imagesOnly = examplesFor('all', ['genoffice', 'images'])
    expect(imagesOnly.length).toBeGreaterThan(0)
    expect(imagesOnly.every((e) => e.kind === 'image')).toBe(true)
    expect(examplesFor('audio', ['images', 'media']).every((e) => e.kind === 'audio')).toBe(true)
  })
})
