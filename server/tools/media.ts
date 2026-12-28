/**
 * Media tool server: video clips, voiceover and assembling a finished video, over MCP on stdio.
 *
 * HeyOffice starts one per conversation with the conversation's files folder as
 * the working directory. Clips and voices come from the HeyOpen gateway's
 * models; joining and frame extraction use ffmpeg on this machine.
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { writeFile } from 'node:fs/promises'
import { GATEWAY_URL, gatewayKey } from '../config'
import { loadImage, resolveInside, stemFrom } from './images-lib'
import {
  AUDIO_DIR,
  MAX_CLIPS,
  VIDEO_DIR,
  VIDEO_SHAPES,
  assemble,
  claim,
  fill,
  frameStrip,
  generateSpeech,
  generateVideo,
  probe,
  readRecords,
  record,
  type VideoShape,
} from './media-lib'

const ROOT = process.cwd()
const VIDEO_MODEL = process.env.HEYOFFICE_VIDEO_MODEL || 'seedance-2.0-fast'
const SPEECH_MODEL = process.env.HEYOFFICE_SPEECH_MODEL || 'kokoro-82m'
const DEFAULT_VOICE = process.env.HEYOFFICE_VOICE || 'af_heart'
const MIN_SECONDS = 4
const MAX_SECONDS = 15
const MAX_SPEECH_CHARS = 4000
const MAX_PROMPT = 4000

const INSTRUCTIONS = [
  `These tools make video. generate_video makes one clip of ${MIN_SECONDS} to ${MAX_SECONDS} seconds from a description, optionally starting from a still image; generate_speech makes a voiceover; assemble_video joins clips in order and lays a voiceover and music over them; view_video shows you frames of any video; list_media lists what this chat has made. Results are saved in this chat's files under ${VIDEO_DIR}/ and ${AUDIO_DIR}/ and the person sees a player for each.`,
  'For a single short clip, just make it. Anything with several shots is a production, and you are its director. A production costs real time and money (each clip takes one to three minutes and is billed per second), so settle the plan before spending: give the person a short brief (the idea, the script or narration, and a numbered shot list with what each shot shows and how long it runs) and wait for their go-ahead. If they already told you to go ahead without checking, do.',
  'What makes a production hold together: decide the look once (style, palette, lighting, who and what appears) and write that same description into every shot\'s prompt, because each clip is made by a model that sees only its own prompt. For a recurring character, product or place, make a still image of it first with the image tools, and make each shot\'s opening frame from that still (edit_image keeps the subject while changing the scene); a clip started from an image keeps what the image shows far better than a description does.',
  'Independent tool calls made in the same step run at the same time, up to four. Ask for all the shots of a production together rather than one by one: six clips then take about as long as two.',
  'When some calls of a batch fail and others succeed, the successful results stand: remake only what failed. A clip the video model refuses (a start image that looks like a real person, sound it flags) will be refused again unchanged, so change the still or the prompt before retrying.',
  'Write the narration for the picture\'s length: spoken English runs about 2.5 words a second. assemble_video cuts sound that runs past the last clip, and its result tells you the lengths, so a mismatch is yours to fix by trimming the script or adding a shot.',
  'You are shown a strip of frames from every clip you make. Look at it before building on the clip: a shot that came out wrong (wrong subject, garbled text, a broken hand) is cheaper to remake now than after assembly. Frames show the picture only; you cannot hear sound.',
  `Limits: one clip is ${MIN_SECONDS} to ${MAX_SECONDS} seconds at 720p; a voiceover call takes up to ${MAX_SPEECH_CHARS} characters; an assembly takes up to ${MAX_CLIPS} clips. Music cannot be generated here; a music file the person attaches can be laid under the video.`,
].join('\n')

const TOOLS = [
  {
    name: 'generate_video',
    description:
      'Generate one video clip from a description, optionally starting from a still image in this chat. Takes one to three minutes. Returns the saved path and a strip of frames from the clip.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'What happens in the clip: subject, action, camera movement, setting, style and lighting' },
        start_image: { type: 'string', description: 'Path of an image in this chat to use as the first frame. The clip takes its look and shape from it.' },
        seconds: { type: 'integer', minimum: MIN_SECONDS, maximum: MAX_SECONDS, description: `Length of the clip (default 5)` },
        shape: { type: 'string', enum: Object.keys(VIDEO_SHAPES), description: 'landscape (16:9, default), portrait (9:16) or square. Keep one shape for every shot of a video.' },
        file_name: { type: 'string', description: 'A short name without extension, such as "shot-1-door-opens"' },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'generate_speech',
    description: 'Turn text into a spoken voiceover saved as an MP3. Returns the saved path and how long it runs.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'The words to speak, written as they should be said' },
        voice: { type: 'string', description: `Voice name (default ${DEFAULT_VOICE}). Kokoro voices: af_heart, af_bella, af_nicole (American women), am_michael, am_fenrir (American men), bf_emma (British woman), bm_george (British man).` },
        file_name: { type: 'string', description: 'A short name without extension, such as "narration"' },
      },
      required: ['text'],
    },
  },
  {
    name: 'assemble_video',
    description:
      'Join video clips in the order given into one finished video, optionally with a voiceover and background music over it. Returns the saved path, the lengths of picture and sound, and a strip of frames.',
    inputSchema: {
      type: 'object',
      properties: {
        clips: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: MAX_CLIPS, description: 'Paths of the clips, in playing order' },
        narration: { type: 'string', description: 'Path of a voiceover audio file to lay over the whole video' },
        music: { type: 'string', description: 'Path of a music file to play quietly underneath; it repeats if shorter than the video' },
        clip_sound: { type: 'string', enum: ['keep', 'quiet', 'mute'], description: 'What to do with the clips\' own sound: keep, quiet (default when there is narration) or mute' },
        file_name: { type: 'string', description: 'A short name without extension, such as "blue-door-ad"' },
      },
      required: ['clips'],
    },
  },
  {
    name: 'view_video',
    description: 'Show frames from a video in this chat (one made earlier, or one the person attached), with its length and size.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path of the video in this chat\'s files' },
        frames: { type: 'integer', minimum: 1, maximum: 8, description: 'How many evenly spaced frames to show (default 4)' },
      },
      required: ['path'],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'list_media',
    description: 'List the video and audio this chat has made, oldest first: path, kind, length, the instruction that produced it and what it was made from.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
  },
]

type Content = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }

const fail = (message: string) => ({ content: [{ type: 'text' as const, text: message }], isError: true })
const say = (message: string) => ({ content: [{ type: 'text' as const, text: message }] })

async function withFrames(note: string, abs: string, info: Awaited<ReturnType<typeof probe>>, count = 4) {
  const content: Content[] = [{ type: 'text', text: note }]
  if (info.hasVideo) {
    try {
      content.push({ type: 'image', data: (await frameStrip(abs, info, count)).toString('base64'), mimeType: 'image/jpeg' })
    } catch {
      content[0] = { type: 'text', text: `${note}\n(Frames could not be extracted to show you; the file itself is saved.)` }
    }
  }
  return { content }
}

const clock = (seconds: number): string => `${seconds.toFixed(1)} s`
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')

const server = new Server({ name: 'heyoffice-media', version: '0.1.0' }, { capabilities: { tools: {} }, instructions: INSTRUCTIONS })

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }))

server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
  const args = (request.params.arguments ?? {}) as Record<string, unknown>
  const name = request.params.name
  try {
    if (name === 'list_media') {
      const all = await readRecords(ROOT)
      if (!all.length) return say('This chat has not made any video or audio yet.')
      return say(
        all
          .map((r, i) => {
            const from = r.sources?.length ? ` from ${r.sources.join(', ')}` : ''
            const prompt = r.prompt.length > 240 ? `${r.prompt.slice(0, 240)}…` : r.prompt
            return `${i + 1}. ${r.path} (${r.how}, ${clock(r.seconds)}${from}): "${prompt}"`
          })
          .join('\n'),
      )
    }

    if (name === 'view_video') {
      const path = str(args.path)
      if (!path) return fail('path is required')
      const abs = await resolveInside(ROOT, path)
      const info = await probe(abs)
      if (!info.hasVideo) return say(`${path} has no picture; it is ${clock(info.seconds)} of audio.`)
      return withFrames(
        `${path}: ${clock(info.seconds)}, ${info.width}x${info.height}, ${info.hasAudio ? 'with sound' : 'silent'}`,
        abs,
        info,
        Number(args.frames) || 4,
      )
    }

    if (name === 'generate_video') {
      const prompt = str(args.prompt).slice(0, MAX_PROMPT)
      if (!prompt) return fail('prompt is required')
      const key = gatewayKey()
      if (!key) return fail('Video is not available: the gateway key is not set on the server.')
      const seconds = Math.min(MAX_SECONDS, Math.max(MIN_SECONDS, Math.round(Number(args.seconds) || 5)))
      const shape: VideoShape = str(args.shape) in VIDEO_SHAPES ? (str(args.shape) as VideoShape) : 'landscape'
      const startPath = str(args.start_image)
      const startImage = startPath ? await loadImage(ROOT, startPath) : undefined
      const bytes = await generateVideo({
        gateway: GATEWAY_URL,
        key,
        model: VIDEO_MODEL,
        prompt,
        seconds,
        size: VIDEO_SHAPES[shape],
        startImage,
        signal: extra.signal,
      })
      const target = await claim(ROOT, VIDEO_DIR, stemFrom(args.file_name, prompt), 'mp4')
      await fill(target, (tmp) => writeFile(tmp, bytes))
      const info = await probe(target.abs)
      await record(ROOT, {
        path: target.rel,
        how: 'video',
        prompt,
        sources: startPath ? [startPath] : undefined,
        seconds: info.seconds,
        at: Date.now(),
      })
      return withFrames(
        `Saved as ${target.rel}: ${clock(info.seconds)}, ${info.width}x${info.height}, ${info.hasAudio ? 'with sound' : 'silent'}`,
        target.abs,
        info,
      )
    }

    if (name === 'generate_speech') {
      const text = str(args.text)
      if (!text) return fail('text is required')
      if (text.length > MAX_SPEECH_CHARS)
        return fail(`The text is ${text.length} characters; one voiceover call takes up to ${MAX_SPEECH_CHARS}. Split it into parts.`)
      const key = gatewayKey()
      if (!key) return fail('Voice is not available: the gateway key is not set on the server.')
      const voice = str(args.voice) || DEFAULT_VOICE
      const target = await claim(ROOT, AUDIO_DIR, stemFrom(args.file_name, text), 'mp3')
      await fill(target, (tmp) => generateSpeech(GATEWAY_URL, key, SPEECH_MODEL, text, voice, tmp, extra.signal))
      const info = await probe(target.abs)
      await record(ROOT, { path: target.rel, how: 'speech', prompt: text, seconds: info.seconds, at: Date.now() })
      return say(`Saved as ${target.rel}: ${clock(info.seconds)} of speech (voice ${voice})`)
    }

    if (name === 'assemble_video') {
      const paths = Array.isArray(args.clips) ? args.clips.map(str).filter(Boolean) : []
      if (!paths.length) return fail('clips is required: the paths of the clips in playing order')
      if (paths.length > MAX_CLIPS) return fail(`At most ${MAX_CLIPS} clips per video`)
      const clips = await Promise.all(
        paths.map(async (p) => {
          const abs = await resolveInside(ROOT, p)
          const info = await probe(abs)
          if (!info.hasVideo) throw new Error(`${p} has no picture, so it cannot be a clip`)
          return { abs, info }
        }),
      )
      const narrationPath = str(args.narration)
      const musicPath = str(args.music)
      const narration = narrationPath ? await resolveInside(ROOT, narrationPath) : undefined
      const music = musicPath ? await resolveInside(ROOT, musicPath) : undefined
      const narrationInfo = narration ? await probe(narration) : undefined
      if (narrationInfo && !narrationInfo.hasAudio) return fail(`${narrationPath} has no sound`)
      if (music && !(await probe(music)).hasAudio) return fail(`${musicPath} has no sound`)
      const sound = str(args.clip_sound) || (narration ? 'quiet' : 'keep')
      const target = await claim(ROOT, VIDEO_DIR, stemFrom(args.file_name, 'video'), 'mp4')
      await fill(target, (tmp) =>
        assemble({
          clips,
          narration,
          music,
          clipVolume: sound === 'mute' ? 0 : sound === 'quiet' ? 0.25 : 1,
          musicVolume: narration ? 0.18 : 0.5,
          out: tmp,
          signal: extra.signal,
        }),
      )
      const info = await probe(target.abs)
      await record(ROOT, {
        path: target.rel,
        how: 'assembled',
        prompt: `${paths.length} clips${narrationPath ? ' with narration' : ''}${musicPath ? ' and music' : ''}`,
        sources: [...paths, narrationPath, musicPath].filter(Boolean),
        seconds: info.seconds,
        at: Date.now(),
      })
      let note = `Saved as ${target.rel}: ${clock(info.seconds)} from ${paths.length} clips`
      if (narrationInfo) {
        const over = narrationInfo.seconds - info.seconds
        note += `. The narration runs ${clock(narrationInfo.seconds)}`
        if (over > 0.5) note += `, so its last ${clock(over)} is cut off: shorten the script or add picture`
        else if (over < -3) note += `, so the last ${clock(-over)} of picture has no narration`
      }
      return withFrames(note, target.abs, info, Math.min(8, Math.max(4, paths.length)))
    }

    return fail(`Unknown tool: ${name}`)
  } catch (err) {
    return fail((err as Error).message || 'The request failed')
  }
})

await server.connect(new StdioServerTransport())
