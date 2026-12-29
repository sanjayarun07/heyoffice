import { randomBytes } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { db, type SavedReference } from './db'
import type { ToolDef } from './mcp'
import type { ToolOutcome } from './memory'
import { loadImage, resolveInside } from './tools/images-lib'
import { smallCopy } from './tools/media-lib'

/**
 * The library: characters, products, places and looks a person saved, each a
 * picture with a name and a description, kept per account so a later
 * conversation can use the same one again. A conversation's files are its
 * own, so using a saved reference copies its picture into the conversation.
 */

export const SAVE_REFERENCE = 'save_reference'
export const USE_REFERENCE = 'use_reference'
export const FORGET_REFERENCE = 'forget_reference'
export const LIBRARY_TOOLS = [SAVE_REFERENCE, USE_REFERENCE, FORGET_REFERENCE]
export const MAX_REFERENCES = 30
export const MAX_REFERENCE_NAME = 40
export const MAX_REFERENCE_DESCRIPTION = 300
export const REFERENCE_KINDS = ['character', 'product', 'place', 'style'] as const
// with the chat's other pictures, so the person sees it and the picture tools list it
export const REFERENCE_DIR = 'images'
/** the longest side of a stored picture: enough for an image or video model to take a likeness from */
const STORED_SIDE = 1536

const ok = (text: string): ToolOutcome => ({ text, images: [], isError: false })
const fail = (text: string): ToolOutcome => ({ text, images: [], isError: true })
const clean = (v: unknown): string => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '')

/** A file name for a reference's picture inside a conversation. */
export function referenceFileName(name: string): string {
  const stem = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
  // the prefix keeps a library copy from landing on a picture the chat already has under that name
  return `library-${stem || 'reference'}.jpg`
}

export function libraryTools(): ToolDef[] {
  return [
    {
      type: 'function',
      function: {
        name: SAVE_REFERENCE,
        description: `Save a picture from this conversation to the person's library under a name, so the same character, product, place or look can be used again in their other conversations. Saving under a name that is already there replaces it. The library holds up to ${MAX_REFERENCES}.`,
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string', description: `What the person will call it, up to ${MAX_REFERENCE_NAME} characters, e.g. "Maya" or "Tide bottle"` },
            kind: { type: 'string', enum: REFERENCE_KINDS },
            image: { type: 'string', description: 'Path of the picture in this conversation. Choose the clearest single view: a character facing the camera, a product alone on a plain background.' },
            description: { type: 'string', description: `What the picture shows, in words another model could draw from, up to ${MAX_REFERENCE_DESCRIPTION} characters: for a character, age, build, hair, clothes and voice; for a product, shape, material, colours and the text on it.` },
          },
          required: ['name', 'kind', 'image', 'description'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: USE_REFERENCE,
        description: `Bring a saved reference into this conversation: its picture is copied to ${REFERENCE_DIR}/ and the path is returned, ready to be an input image for an edit, or the start image or a reference image of a clip.`,
        parameters: {
          type: 'object',
          properties: { name: { type: 'string', description: 'The name it was saved under' } },
          required: ['name'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: FORGET_REFERENCE,
        description: "Remove a saved reference from the person's library, by name. Copies already in conversations stay.",
        parameters: {
          type: 'object',
          properties: { name: { type: 'string', description: 'The name it was saved under' } },
          required: ['name'],
        },
      },
    },
  ]
}

/** What the lead agent is told about the library, appended to its system prompt. */
export function libraryNotes(saved: SavedReference[], canUse: boolean): string {
  if (!canUse) return ''
  const parts = [
    `Library: the person can keep a character, product, place or look to use again, and ${SAVE_REFERENCE} is what carries one into their future conversations. Save one when they ask ("save this as…", "keep her for later", "this is our product"), and offer to when you have made a character or product they are plainly going to want again. It is their library, so a save they did not ask for or agree to stays unsaved. When a request names a saved reference, call ${USE_REFERENCE} first and build from the picture it returns, as an input image or a start image, rather than describing it afresh: a picture keeps a likeness and a description does not. They see and remove what is saved under Memory in the sidebar.`,
  ]
  if (saved.length)
    parts.push(['Saved in their library:', ...saved.map((r) => `- "${r.name}" (${r.kind}): ${r.description}`)].join('\n'))
  return parts.join('\n')
}

const find = (saved: SavedReference[], name: string): SavedReference | undefined =>
  saved.find((r) => r.name.toLowerCase() === name.toLowerCase())

const names = (saved: SavedReference[]): string =>
  saved.length ? `Saved: ${saved.map((r) => `"${r.name}"`).join(', ')}.` : 'The library is empty.'

/** Runs a library call for the person the conversation belongs to; `root` is the conversation's files folder. */
export async function runLibraryTool(
  userId: string | undefined,
  root: string,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolOutcome> {
  if (!userId) return fail('This conversation has no account behind it, so there is no library to use.')
  const store = await db()
  const wanted = clean(args.name)
  if (!wanted) return fail('name is required.')

  if (name === USE_REFERENCE) {
    const saved = await store.listReferences(userId)
    const ref = find(saved, wanted)
    if (!ref) return fail(`Nothing is saved as "${wanted}". ${names(saved)}`)
    const image = await store.referenceImage(userId, ref.id)
    if (!image) return fail(`The picture for "${ref.name}" could not be read.`)
    const rel = `${REFERENCE_DIR}/${referenceFileName(ref.name)}`
    await mkdir(join(root, REFERENCE_DIR), { recursive: true })
    await writeFile(join(root, rel), image)
    return ok(`"${ref.name}" (${ref.kind}) is at ${rel}. ${ref.description}`)
  }

  if (name === FORGET_REFERENCE) {
    const saved = await store.listReferences(userId)
    const ref = find(saved, wanted)
    if (!ref) return fail(`Nothing is saved as "${wanted}". ${names(saved)}`)
    await store.removeReference(userId, ref.id)
    return ok(`Removed "${ref.name}" from the library.`)
  }

  if (wanted.length > MAX_REFERENCE_NAME) return fail(`The name is ${wanted.length} characters and the limit is ${MAX_REFERENCE_NAME}.`)
  const kind = clean(args.kind)
  if (!(REFERENCE_KINDS as readonly string[]).includes(kind)) return fail(`kind is one of: ${REFERENCE_KINDS.join(', ')}.`)
  const description = clean(args.description)
  if (!description) return fail('description is required: what the picture shows, in words another model could draw from.')
  if (description.length > MAX_REFERENCE_DESCRIPTION)
    return fail(`The description is ${description.length} characters and the limit is ${MAX_REFERENCE_DESCRIPTION}.`)
  const path = clean(args.image)
  if (!path) return fail('image is required: the path of the picture in this conversation.')
  let image: Buffer
  try {
    // loadImage checks the file is inside the conversation and really is a picture
    await loadImage(root, path)
    image = await smallCopy(await resolveInside(root, path), STORED_SIDE)
  } catch (err) {
    return fail(`${path} could not be saved: ${(err as Error).message}`)
  }
  const ref: SavedReference = { id: randomBytes(6).toString('hex'), name: wanted, kind, description, createdAt: Date.now() }
  const outcome = await store.saveReference(userId, ref, image, MAX_REFERENCES)
  if (outcome === 'full')
    return fail(`The library is full (${MAX_REFERENCES}). Ask the person which one to remove, or save under an existing name to replace it. ${names(await store.listReferences(userId))}`)
  return ok(outcome === 'replaced' ? `Replaced "${wanted}" in the library.` : `Saved "${wanted}" to the library.`)
}
