import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadSkills, parseSkill, skillNotes, skillsFor, SKILL_DIRS, useSkillTool } from '../server/skills'

const file = (head: string, body = 'Do the work.'): string => `---\n${head}\n---\n${body}\n`

describe('parseSkill', () => {
  it('reads the header and the playbook', () => {
    expect(parseSkill(file('name: ad-film\ndescription: Makes: ads\nrole: worker\nneeds: media, images'))).toEqual({
      name: 'ad-film',
      description: 'Makes: ads',
      role: 'worker',
      needs: ['media', 'images'],
      body: 'Do the work.',
    })
  })
  it('defaults to a lead skill that needs nothing', () => {
    expect(parseSkill(file('name: a\ndescription: b'))).toMatchObject({ role: 'lead', needs: [] })
  })
  it('refuses files it cannot use, with the reason', () => {
    expect(parseSkill('just text')).toMatch(/header/)
    expect(parseSkill(file('name: Bad Name\ndescription: x'))).toMatch(/name/)
    expect(parseSkill(file('name: ../etc\ndescription: x'))).toMatch(/name/)
    expect(parseSkill(file('name: a'))).toMatch(/description/)
    expect(parseSkill(file('name: a\ndescription: b\nrole: boss'))).toMatch(/role/)
    expect(parseSkill(file('name: a\ndescription: b', ''))).toMatch(/empty/)
    expect(parseSkill(file('name: a\ndescription: b', 'x'.repeat(12_001)))).toMatch(/over/)
  })
})

describe('skills on disk', () => {
  it('loads folders, skips broken ones, and lets a later folder replace a name', async () => {
    const a = await mkdtemp(join(tmpdir(), 'skills-a-'))
    const b = await mkdtemp(join(tmpdir(), 'skills-b-'))
    for (const [dir, name, text] of [
      [a, 'one', file('name: one\ndescription: first')],
      [a, 'broken', 'nothing useful'],
      [a, 'empty-folder', ''],
      [b, 'one', file('name: one\ndescription: replaced')],
      [b, 'two', file('name: two\ndescription: second\nneeds: web')],
    ] as const) {
      await mkdir(join(dir, name), { recursive: true })
      if (text) await writeFile(join(dir, name, 'SKILL.md'), text)
    }
    const skills = await loadSkills([a, join(a, 'missing'), b])
    expect(skills.map((s) => [s.name, s.description])).toEqual([
      ['one', 'replaced'],
      ['two', 'second'],
    ])
    expect(skillsFor(skills, ['images']).map((s) => s.name)).toEqual(['one'])
    expect(skillsFor(skills, ['web']).map((s) => s.name)).toEqual(['one', 'two'])
  })

  it('ships skills that all load and only need tool servers that exist', async () => {
    const skills = await loadSkills([SKILL_DIRS[0]!])
    expect(skills.map((s) => s.name)).toEqual([
      'pitch-deck',
      'research-report',
      'research-section',
      'storyboard',
      'ugc-ad',
      'video-production',
      'video-scene',
    ])
    for (const s of skills) for (const n of s.needs) expect(['genoffice', 'web', 'images', 'media']).toContain(n)
    // a lead playbook that points at a worker skill names one that exists
    const workers = skills.filter((s) => s.role === 'worker').map((s) => s.name)
    expect(workers).toEqual(['research-section', 'video-scene'])
  })
})

describe('what the lead is told', () => {
  it('lists descriptions only, and offers the names in the tool', async () => {
    const skills = await loadSkills([SKILL_DIRS[0]!])
    const lead = skills.filter((s) => s.role === 'lead')
    const notes = skillNotes(lead, skills.filter((s) => s.role === 'worker'))
    expect(notes).toContain('- video-production:')
    expect(notes).toContain('- video-scene:')
    expect(notes).not.toContain('Stills first')
    expect(notes.length).toBeLessThan(2500)
    expect((useSkillTool(lead).function.parameters as { properties: { name: { enum: string[] } } }).properties.name.enum).toEqual(
      lead.map((s) => s.name),
    )
    expect(skillNotes([], [])).toBe('')
  })
})
