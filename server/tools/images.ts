/**
 * Image tool server: `generate_image`, `edit_image`, `list_images` and `view_image` over MCP on stdio.
 *
 * HeyOffice starts one per conversation with the conversation's files folder as
 * the working directory; every image is read from and saved inside that folder.
 * Models are the HeyOpen gateway's image models.
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { GATEWAY_URL, gatewayKey } from '../config'
import {
  edit,
  editPatiently,
  generate,
  IMAGE_DIR,
  type ImageData,
  listImages,
  loadImage,
  MAX_INPUT_BYTES,
  MAX_INPUT_IMAGES,
  type Method,
  methodProblem,
  METHODS,
  record,
  resolveInside,
  saveImage,
  type Shape,
  SHAPES,
  stemFrom,
  stemOfPath,
} from './images-lib'
import { smallCopy } from './media-lib'

const ROOT = process.cwd()
const GENERATE_MODEL = process.env.HEYOFFICE_IMAGE_MODEL || 'gemini-flash-image'
const EDIT_MODEL = process.env.HEYOFFICE_IMAGE_EDIT_MODEL || 'gemini-flash-image-edit'
const MAX_PROMPT = 4000
/** what the chat harness will pass on to the model as a picture (base64 characters) */
const MAX_SHOWN_BASE64 = 2_000_000

const INSTRUCTIONS = [
  `generate_image makes a new picture from a description; edit_image changes existing pictures; view_image shows you one. Every result is saved in this chat's files under ${IMAGE_DIR}/ and the person sees it in the chat, so there is no need to describe it back to them at length.`,
  'The image model sees only the prompt you write and the pictures you pass, nothing of this conversation. Put everything it needs into the prompt: subject, setting, style, colours, composition, and any exact words that must appear, in quotes.',
  'When the person asks for a change to a picture ("make it darker", "remove the cup"), edit the file they mean, usually the newest one, and say what should change and what should stay as it is. Generating again from a description gives a different picture, which is rarely what they want.',
  'An edit never replaces its source: it is saved as the next version (name, name-2, name-3), so earlier versions stay available to go back to or branch from.',
  'This chat keeps a history of its pictures. When the person refers to one loosely ("the second logo", "the one before you added the star", "the photo I sent"), list_images shows every picture in order with the instruction that produced it and what it was made from, which is how to tell them apart without guessing. Pictures the person tagged in a message are named in that message; use exactly those.',
  `Three jobs have a model of their own, chosen with edit_image's method: ${Object.entries(METHODS).map(([k, m]) => `${k} gives ${m.about}`).join('; ')}. Use them when the person asks for exactly that; an ordinary edit cannot add real resolution or true transparency. They are slower, about a minute.`,
  'An edit can draw on several pictures at once: pass them all and say in the prompt what each one is for ("the first image is the product, the second is the background"). For a change with many parts, one clear instruction that lists every part usually works; if a result gets one part wrong, edit that result again for just that part.',
  'Results come back to you as a picture once. Later in a long chat older pictures are no longer in view; use view_image when you need to look at one again, including pictures the person attached.',
  `Saved pictures can be placed into documents by their path. Limits: up to ${MAX_INPUT_IMAGES} source pictures per edit, each at most ${MAX_INPUT_BYTES / 1048576} MB, PNG, JPEG, WebP or GIF.`,
].join('\n')

const TOOLS = [
  {
    name: 'generate_image',
    description:
      'Create a new image from a text description and save it in this chat. Returns the saved path and the image itself.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'A complete description of the image: subject, setting, style, composition, and any text to show' },
        shape: { type: 'string', enum: Object.keys(SHAPES), description: 'square (default), landscape (3:2) or portrait (2:3)' },
        file_name: { type: 'string', description: 'A short name for the file, without extension, such as "cafe-logo". Taken from the prompt when left out.' },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'edit_image',
    description:
      'Change one or more existing images according to an instruction and save the result as a new version. Use it for any revision of an earlier image, and to combine images (for example a product photo and a background).',
    inputSchema: {
      type: 'object',
      properties: {
        images: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          maxItems: MAX_INPUT_IMAGES,
          description: `Paths of the source images in this chat's files, such as "${IMAGE_DIR}/cafe-logo.jpg" or an attached "photo.png". The first is the one being changed.`,
        },
        prompt: { type: 'string', description: 'What to change and what to keep as it is. Not needed with a method.' },
        method: {
          type: 'string',
          enum: Object.keys(METHODS),
          description: `Leave out for an ordinary edit. Set it for one of the jobs done by a model made for it: ${Object.entries(METHODS)
            .map(([k, m]) => `${k} (${m.about})`)
            .join('; ')}. These take about a minute.`,
        },
        file_name: { type: 'string', description: 'A short name for the result, without extension. By default the next version of the first source.' },
      },
      required: ['images'],
    },
  },
  {
    name: 'list_images',
    description:
      'List every image in this chat, oldest first: its path, whether it was generated, edited or attached, the instruction that produced it, and the images it was made from. Use it to work out which image the person means.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'view_image',
    description: 'Look at an image in this chat\'s files: one made earlier that is no longer in view, or one the person attached.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string', description: 'Path of the image in this chat\'s files' } },
      required: ['path'],
    },
    annotations: { readOnlyHint: true },
  },
]

type Content = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }

function fail(message: string) {
  return { content: [{ type: 'text' as const, text: message }], isError: true }
}

/** The note plus the picture for the model to look at; a large file is shown as a smaller copy. */
async function shown(note: string, image: ImageData, path: string) {
  const content: Content[] = [{ type: 'text', text: note }]
  const data = image.bytes.toString('base64')
  if (data.length <= MAX_SHOWN_BASE64) content.push({ type: 'image', data, mimeType: image.mimeType })
  else {
    try {
      const small = await smallCopy(await resolveInside(ROOT, path))
      content.push({ type: 'image', data: small.toString('base64'), mimeType: 'image/jpeg' })
      content[0] = { type: 'text', text: `${note}\n(You are shown a reduced copy; the saved file is full size.)` }
    } catch {
      content[0] = { type: 'text', text: `${note}\n(The file is too large to show you here; the person can see it.)` }
    }
  }
  return { content }
}

const server = new Server({ name: 'heyoffice-images', version: '0.1.0' }, { capabilities: { tools: {} }, instructions: INSTRUCTIONS })

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }))

server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
  const args = (request.params.arguments ?? {}) as Record<string, unknown>
  const name = request.params.name
  try {
    if (name === 'list_images') {
      const all = await listImages(ROOT)
      if (!all.length) return { content: [{ type: 'text' as const, text: 'There are no images in this chat yet.' }] }
      const lines = all.map((img, i) => {
        const from = img.sources?.length ? ` from ${img.sources.join(', ')}` : ''
        const prompt = img.prompt ? `: "${img.prompt.length > 240 ? `${img.prompt.slice(0, 240)}…` : img.prompt}"` : ''
        return `${i + 1}. ${img.path} (${img.how}${from})${prompt}`
      })
      return { content: [{ type: 'text' as const, text: lines.join('\n') }] }
    }
    if (name === 'view_image') {
      const path = typeof args.path === 'string' ? args.path.trim() : ''
      if (!path) return fail('path is required')
      return shown(`${path}`, await loadImage(ROOT, path), path)
    }
    if (name !== 'generate_image' && name !== 'edit_image') return fail(`Unknown tool: ${name}`)

    const method = name === 'edit_image' && args.method != null && args.method !== '' ? args.method : null
    const prompt =
      (typeof args.prompt === 'string' ? args.prompt.trim().slice(0, MAX_PROMPT) : '') ||
      (typeof method === 'string' && method in METHODS ? METHODS[method as Method].prompt : '')
    if (!prompt) return fail('prompt is required')
    const key = gatewayKey()
    if (!key) return fail('Images are not available: the gateway key is not set on the server.')

    if (name === 'generate_image') {
      const shape: Shape = typeof args.shape === 'string' && args.shape in SHAPES ? (args.shape as Shape) : 'square'
      const image = await generate(GATEWAY_URL, key, GENERATE_MODEL, prompt, shape, extra.signal)
      const path = await saveImage(ROOT, stemFrom(args.file_name, prompt), image)
      await record(ROOT, { path, how: 'generated', prompt, at: Date.now() })
      return shown(`Saved as ${path}`, image, path)
    }

    const paths = Array.isArray(args.images)
      ? args.images.filter((p): p is string => typeof p === 'string' && !!p.trim()).map((p) => p.trim())
      : []
    if (!paths.length) return fail('images is required: the paths of the pictures to change')
    if (paths.length > MAX_INPUT_IMAGES) return fail(`At most ${MAX_INPUT_IMAGES} source images per edit`)
    if (method !== null) {
      const problem = methodProblem(method, paths.length)
      if (problem) return fail(problem)
    }
    const sources = await Promise.all(paths.map((p) => loadImage(ROOT, p)))
    const image = method
      ? await editPatiently(GATEWAY_URL, key, METHODS[method as Method].model, prompt, sources, extra.signal)
      : await edit(GATEWAY_URL, key, EDIT_MODEL, prompt, sources, extra.signal)
    const stem = typeof args.file_name === 'string' && args.file_name.trim() ? stemFrom(args.file_name, prompt) : stemOfPath(paths[0]!)
    const path = await saveImage(ROOT, stem, image)
    await record(ROOT, { path, how: 'edited', prompt, sources: paths, at: Date.now() })
    return shown(`Saved as ${path} (from ${paths.join(', ')})`, image, path)
  } catch (err) {
    return fail((err as Error).message || 'The image request failed')
  }
})

await server.connect(new StdioServerTransport())
