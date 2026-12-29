import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { PROJECT_ROOT } from './config'
import type { ToolDef } from './mcp'

/**
 * Skills are playbooks for kinds of work, one folder each: skills/<name>/SKILL.md.
 * The model sees only each skill's name and description until it loads one, so
 * adding a workflow costs a line of context, not a page.
 */
export interface Skill {
  name: string
  description: string
  /** lead: loaded by the agent talking to the person. worker: given to a worker agent with its brief. */
  role: 'lead' | 'worker'
  /** tool servers the playbook relies on; the skill is offered only when all are on for the turn */
  needs: string[]
  body: string
}

export const USE_SKILL = 'use_skill'
const MAX_BODY = 12_000
const MAX_DESCRIPTION = 400
const NAME = /^[a-z0-9][a-z0-9-]{0,48}$/

export const SKILL_DIRS = [join(PROJECT_ROOT, 'skills'), process.env.HEYOFFICE_SKILLS].filter(
  (d): d is string => Boolean(d),
)

/** Parses one SKILL.md: a `---` header of `key: value` lines, then the playbook. Returns why it was refused otherwise. */
export function parseSkill(text: string): Skill | string {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text.replace(/^\uFEFF/, ''))
  if (!match) return 'no --- header'
  const head: Record<string, string> = {}
  for (const line of match[1]!.split(/\r?\n/)) {
    const i = line.indexOf(':')
    if (i > 0) head[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim()
  }
  const name = head.name ?? ''
  if (!NAME.test(name)) return 'name must be lower-case letters, digits and dashes'
  const description = head.description ?? ''
  if (!description) return 'description is missing'
  const role = head.role || 'lead'
  if (role !== 'lead' && role !== 'worker') return 'role must be lead or worker'
  const body = match[2]!.trim()
  if (!body) return 'the playbook is empty'
  if (body.length > MAX_BODY) return `the playbook is over ${MAX_BODY} characters`
  return {
    name,
    description: description.slice(0, MAX_DESCRIPTION),
    role,
    needs: (head.needs ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    body,
  }
}

/** Every valid skill on disk, by name; a later folder replaces a skill of the same name from an earlier one. */
export async function loadSkills(dirs: string[] = SKILL_DIRS): Promise<Skill[]> {
  const found = new Map<string, Skill>()
  for (const dir of dirs) {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    const read = await Promise.all(
      entries
        .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
        .map(async (e) => {
          try {
            return { folder: e.name, parsed: parseSkill(await readFile(join(dir, e.name, 'SKILL.md'), 'utf8')) }
          } catch {
            return undefined
          }
        }),
    )
    for (const r of read) {
      if (!r) continue
      if (typeof r.parsed === 'string') console.warn(`skill ${join(dir, r.folder)} skipped: ${r.parsed}`)
      else found.set(r.parsed.name, r.parsed)
    }
  }
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name))
}

/** The skills usable in a turn: those whose tool servers are all running. */
export function skillsFor(skills: Skill[], serverIds: string[]): Skill[] {
  return skills.filter((s) => s.needs.every((n) => serverIds.includes(n)))
}

export function useSkillTool(lead: Skill[]): ToolDef {
  return {
    type: 'function',
    function: {
      name: USE_SKILL,
      // the list is repeated here because a model picking its first tool reads tool descriptions more closely than the system prompt
      description: `Load the playbook for one kind of work and get its full text. It is the first call for a request that matches one of these, before any file is made, because the playbook usually changes the first step:\n${list(lead)}`,
      parameters: {
        type: 'object',
        properties: { name: { type: 'string', enum: lead.map((s) => s.name) } },
        required: ['name'],
      },
    },
  }
}

const list = (skills: Skill[]): string => skills.map((s) => `- ${s.name}: ${s.description}`).join('\n')

/** What the lead is told about skills, for its system prompt. Empty when there are none for this turn. */
export function skillNotes(lead: Skill[], worker: Skill[]): string {
  const parts: string[] = []
  if (lead.length)
    parts.push(
      `Skills: a skill is the playbook for one kind of work, holding what makes that work come out well here and the mistakes earlier runs made. Only the one-line descriptions below are in your context; use_skill returns the full text. When a request is the kind of work a skill describes, load it before planning or making anything, since it usually changes the first step. A request no skill describes needs none.\n${list(lead)}`,
    )
  if (worker.length)
    parts.push(
      `Worker skills: a delegate call can name one of these, and the worker then starts with that playbook as well as your brief, so the brief only needs what is particular to the piece.\n${list(worker)}`,
    )
  return parts.join('\n\n')
}
