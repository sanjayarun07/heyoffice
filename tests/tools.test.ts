import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { requestFor, TOOLS } from '../web/src/toolsList'

const PUBLIC = join(__dirname, '..', 'web', 'public')

describe('tools page', () => {
  it('ships the before and after picture of every tool', () => {
    expect(new Set(TOOLS.map((t) => t.id)).size).toBe(TOOLS.length)
    for (const t of TOOLS) {
      expect(existsSync(join(PUBLIC, t.before)), `${t.id} before`).toBe(true)
      if (t.after) expect(existsSync(join(PUBLIC, t.after)), `${t.id} after`).toBe(true)
      if (t.required) expect(t.field, `${t.id} needs a field to require`).toBeTruthy()
      expect(t.inputs.length, t.id).toBeGreaterThan(0)
    }
  })

  it('writes a complete request with or without the optional detail', () => {
    // a tool whose field is required is never sent empty: the Run button stays off
    // the brush tool has a screen of its own and writes its request there
    for (const t of TOOLS.filter((x) => !x.required && !x.brush)) {
      const empty = requestFor(t, '   ')
      expect(empty, t.id).not.toMatch(/undefined|: \.|:  /)
      expect(empty, t.id).toContain('attached')
      if (t.field) expect(empty, t.id).toContain(t.field.fallback)
    }
    const relight = TOOLS.find((t) => t.id === 'relight')!
    expect(requestFor(relight, '  neon   signs at night. ')).toContain('Relight the attached picture: neon signs at night. Keep')
  })
})
