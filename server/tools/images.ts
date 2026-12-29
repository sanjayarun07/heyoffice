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
import { NothingPainted, brushEdit } from './brush-lib'
import { MATURE, allMadeHere, refusal, screen } from './mature-lib'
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
/** the mature lane: models without a content filter of their own, and the model that checks each request first */
const MATURE_GENERATE_MODEL = process.env.HEYOFFICE_MATURE_IMAGE_MODEL || 'qwen-image-3-pro-uncensored'
const MATURE_EDIT_MODEL = process.env.HEYOFFICE_MATURE_IMAGE_EDIT_MODEL || 'seedream-v5.5-edit-uncensored'
const CHECK_MODEL = process.env.HEYOFFICE_MATURE_CHECK_MODEL || 'claude-haiku-5.5'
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
  'A brush edit is an edit with a mask: the person painted over part of a picture and their message names the mask file. Pass that picture alone as images and the mask as mask, and write the prompt as what should happen in the painted area. Only that area changes; the rest of the picture is kept as it was. Without a mask from the person, do not invent one: make an ordinary edit.',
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
        mask: {
          type: 'string',
          description: 'For a brush edit: the path of the mask the person painted over the first image (white where they painted), as given in their message. The change is made only inside the painted area and the rest of the picture is kept as it was, so write the prompt as what should happen in that area, e.g. "remove the spoon" or "make the mug deep blue". One source image, no method.',
        },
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

// the choice of model exists only in a chat with mature content switched on
if (MATURE)
  for (const tool of TOOLS)
    if (tool.name === 'generate_image' || tool.name === 'edit_image')
      (tool.inputSchema.properties as Record<string, unknown>).unfiltered = { type: 'boolean', description: 'Mature content is switched on in this chat, so you choose the model for each request. true: this request is adult content (nudity, sexual content), so it is made by a model with no content filter; it works from words and from pictures made in this chat, not from uploaded photos. false or left out: the ordinary model, which makes the better result for everything else.' }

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
    // only a chat with mature content switched on has this choice at all; anywhere else the argument does nothing
    const unfiltered = MATURE && args.unfiltered === true

    if (name === 'generate_image') {
      const shape: Shape = typeof args.shape === 'string' && args.shape in SHAPES ? (args.shape as Shape) : 'square'
      if (unfiltered) {
        const verdict = await screen(GATEWAY_URL, key, CHECK_MODEL, prompt, extra.signal)
        if (!verdict.allow) return fail(refusal(verdict))
      }
      const image = await generate(GATEWAY_URL, key, unfiltered ? MATURE_GENERATE_MODEL : GENERATE_MODEL, prompt, shape, extra.signal)
      const path = await saveImage(ROOT, stemFrom(args.file_name, prompt), image)
      await record(ROOT, { path, how: 'generated', prompt, at: Date.now() })
      return shown(`Saved as ${path}${unfiltered ? ' (unfiltered model)' : ''}`, image, path)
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
    const maskPath = typeof args.mask === 'string' ? args.mask.trim() : ''
    if (maskPath && method) return fail('A brush edit (mask) is a plain edit: leave out the method.')
    if (maskPath && paths.length !== 1) return fail('A brush edit (mask) changes one picture: give exactly one image.')
    const sources = await Promise.all(paths.map((p) => loadImage(ROOT, p)))
    // The unfiltered edit model is used only on pictures made in this chat. An uploaded photo may show a real
    // person, so it goes to the ordinary model, which keeps its own filter.
    if (unfiltered && method) return fail('unfiltered works with a plain edit, not with a method. Leave one of them out.')
    if (unfiltered && !(await allMadeHere(ROOT, paths)))
      return fail('Not made: the unfiltered model works only on pictures made in this chat, never on an uploaded photo, because that photo may show a real person. Without unfiltered, the ordinary model can edit it.')
    const lane = unfiltered
    if (lane) {
      const verdict = await screen(GATEWAY_URL, key, CHECK_MODEL, prompt, extra.signal)
      if (!verdict.allow) return fail(refusal(verdict))
    }
    if (maskPath) {
      // The model works on the part of the picture around the paint, and its answer is laid back only where
      // the person painted: the rest of the picture stays as it was.
      const original = await resolveInside(ROOT, paths[0]!)
      const maskFile = await resolveInside(ROOT, maskPath)
      const jpeg = sources[0]!.ext === 'jpg' || sources[0]!.ext === 'jpeg'
      let done
      try {
        done = await brushEdit(
          original,
          maskFile,
          prompt,
          (piece, request) => edit(GATEWAY_URL, key, lane ? MATURE_EDIT_MODEL : EDIT_MODEL, request, [{ bytes: piece, mimeType: 'image/png', ext: 'png', path: paths[0]! }], extra.signal),
          jpeg,
          extra.signal,
        )
      } catch (err) {
        if (err instanceof NothingPainted) return fail('Nothing is painted on that mask, so there is no area to change. Ask the person to paint over the part they want changed.')
        throw err
      }
      const result = jpeg ? { bytes: done.bytes, mimeType: 'image/jpeg', ext: 'jpg' } : { bytes: done.bytes, mimeType: 'image/png', ext: 'png' }
      const stem = typeof args.file_name === 'string' && args.file_name.trim() ? stemFrom(args.file_name, prompt) : stemOfPath(paths[0]!)
      const path = await saveImage(ROOT, stem, result)
      await record(ROOT, { path, how: 'edited', prompt: `Brush edit: ${prompt}`, sources: paths, at: Date.now() })
      const note = done.offShape ? ' The model answered in a different shape than it was given, so check that the change lines up with its surroundings.' : ''
      return shown(
        `Saved as ${path} (brush edit of ${paths[0]}: changed only the painted area, ${Math.max(1, Math.round(done.share * 100))}% of the picture${lane ? '; unfiltered model' : ''}).${note} Look at it: if the change is not what was asked, or shows an edge, say so rather than calling it done.`,
        result,
        path,
      )
    }
    const image = method
      ? await editPatiently(GATEWAY_URL, key, METHODS[method as Method].model, prompt, sources, extra.signal)
      : await edit(GATEWAY_URL, key, lane ? MATURE_EDIT_MODEL : EDIT_MODEL, prompt, sources, extra.signal)
    const stem = typeof args.file_name === 'string' && args.file_name.trim() ? stemFrom(args.file_name, prompt) : stemOfPath(paths[0]!)
    const path = await saveImage(ROOT, stem, image)
    await record(ROOT, { path, how: 'edited', prompt, sources: paths, at: Date.now() })
    return shown(`Saved as ${path} (from ${paths.join(', ')}${lane ? '; unfiltered model' : ''})`, image, path)
  } catch (err) {
    return fail((err as Error).message || 'The image request failed')
  }
})

await server.connect(new StdioServerTransport())
