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
import { randomBytes } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { blobs } from '../blob'
import { GATEWAY_URL, gatewayKey } from '../config'
import { alignScript, chunkCaptions, type CaptionPosition } from './captions-lib'
import { loadImage, resolveInside, stemFrom } from './images-lib'
import {
  AUDIO_DIR,
  DRAFT_SHAPES,
  FINISHED_SHAPES,
  lastFrame,
  MAX_CAPTIONS,
  MAX_CLIPS,
  VIDEO_DIR,
  VIDEO_SHAPES,
  assemble,
  burnCaptions,
  claim,
  fill,
  fitToFrame,
  frameStrip,
  generateMusic,
  generateSpeech,
  generateVideo,
  probe,
  readRecords,
  shapeOf,
  sizeOf,
  smallCopy,
  trim,
  reframe,
  record,
  renderMotion,
  ffmpegAvailable,
  transcribe,
  type VideoShape,
} from './media-lib'
import { MATURE, allMadeHere, refusal, screen } from './mature-lib'
import { REFRAME_FILLS, REFRAME_FOCUS, REFRAME_SHAPES, sameShape, type ReframeFill, type ReframeFocus, type ReframeShape } from './reframe-lib'
import { ENTERS, MOTION_FPS, MOTION_MAX_LAYERS, MOTION_MAX_SECONDS, MOTION_SHAPES, parseMotion } from './motion-lib'
import { CLIP_MODELS, estimate, pricesFrom, readPlan } from './pricing'

const ROOT = process.cwd()
const VIDEO_MODEL = process.env.HEYOFFICE_VIDEO_MODEL || 'seedance-2.0-fast'
// the model for people on camera: it accepts a start image of a realistic person and matches lips to a quoted line
const PRESENTER_MODEL = process.env.HEYOFFICE_PRESENTER_VIDEO_MODEL || 'muse-video-2'
// the stronger and dearer model, for a shot the standard one cannot get right
const PREMIUM_MODEL = process.env.HEYOFFICE_PREMIUM_VIDEO_MODEL || 'seedance-2.5'
// turns a chosen clip into its 1080p final without making it again
const FINISH_MODEL = process.env.HEYOFFICE_FINISH_VIDEO_MODEL || 'video-upscaler'
const MAX_TAKES = 3
const MAX_REFERENCES = 3
// a clip is sent to the finishing model in one request
const MAX_FINISH_BYTES = 40 * 1024 * 1024
// how long the video model may read a clip it is editing from its temporary address
const EDIT_LINK_SECONDS = 30 * 60
const SPEECH_MODEL = process.env.HEYOFFICE_SPEECH_MODEL || 'kokoro-82m'
// a more natural voice at a higher price, for the narration a finished video is judged by
const PREMIUM_SPEECH_MODEL = process.env.HEYOFFICE_PREMIUM_SPEECH_MODEL || 'elevenlabs-tts-turbo'
const PREMIUM_VOICES = ['Rachel', 'Sarah', 'Jessica', 'Brian', 'Eric', 'George']
const MUSIC_MODEL = process.env.HEYOFFICE_MUSIC_MODEL || 'lyria-3-pro-preview'
const MAX_MUSIC_SECONDS = 150
// one photo and a voice recording in, a lip-synced talking video out
const TALKING_MODEL = process.env.HEYOFFICE_TALKING_VIDEO_MODEL || 'heygen-avatar-iv'
const MAX_TALKING_SECONDS = 60
const IMAGE_MODEL = process.env.HEYOFFICE_IMAGE_MODEL || 'gemini-flash-image'
/** looks at a few frames to find the subject a crop should stay on; about a cent a clip */
const LOOK_MODEL = process.env.HEYOFFICE_LOOK_MODEL || 'claude-haiku-5.5'
/** the mature lane's clip model, and the model that checks each request before it */
const MATURE_VIDEO_MODEL = process.env.HEYOFFICE_MATURE_VIDEO_MODEL || 'wan-3.0-uncensored'
const CHECK_MODEL = process.env.HEYOFFICE_MATURE_CHECK_MODEL || 'claude-haiku-5.5'
const TRANSCRIBE_MODEL = process.env.HEYOFFICE_TRANSCRIBE_MODEL || 'stt-timestamps'
const DEFAULT_VOICE = process.env.HEYOFFICE_VOICE || 'af_heart'
const MIN_SECONDS = 4
const MAX_SECONDS = 15
const MAX_SPEECH_CHARS = 4000
const MAX_PROMPT = 4000

const INSTRUCTIONS = [
  `These tools make video. generate_video makes one clip of ${MIN_SECONDS} to ${MAX_SECONDS} seconds from a description, optionally starting from a still image; generate_speech makes a voiceover; assemble_video joins clips in order and lays a voiceover and music over them; add_captions writes the spoken words on the picture; listen tells you what is said in a clip or video; view_video shows you frames of any video; list_media lists what this chat has made. Results are saved in this chat's files under ${VIDEO_DIR}/ and ${AUDIO_DIR}/ and the person sees a player for each.`,
  'Each clip takes one to three minutes and is billed per second, and is made by a model that sees only its own prompt and start image. A clip started from a still image keeps what the image shows far better than a description does.',
  'Independent tool calls made in the same step run at the same time, up to four. Ask for all the shots of a production together rather than one by one: six clips then take about as long as two.',
  'generate_video has three models. "standard" is for scenes, products and places; it refuses a start image that looks like a real person. "premium" does the same job better at about twice the price: use it for a shot standard has failed at, not by default. "presenter" is for a person on camera: it accepts a realistic person as the start image, and when the prompt gives a line in double quotes with who says it, the person speaks that line with matching lips and the clip carries their voice. A voice is made new for each clip, so describe it in the same words in every clip of one person.',
  'When some calls of a batch fail and others succeed, the successful results stand: remake only what failed. A clip the video model refuses (a person in the start image on the standard model, sound it flags) will be refused again unchanged, so change the model, the still or the prompt before retrying.',
  'Write the narration for the picture\'s length: spoken English runs about 2.5 words a second. assemble_video cuts sound that runs past the last clip, and its result tells you the lengths, so a mismatch is yours to fix by trimming the script or adding a shot.',
  'You are shown a strip of frames from every clip you make. Look at it before building on the clip: a shot that came out wrong (wrong subject, garbled text, a broken hand) is cheaper to remake now than after assembly. Frames show the picture only; listen returns the words spoken.',
  'Video is the costly part of this work: a clip is charged by the second and a finished video is usually several clips plus remakes. So when a request will take more than two clips, show the person the plan with the figure from estimate_cost and wait for their go-ahead before making stills or clips. Skip the wait when they have already said to go ahead without checking, and for a single short clip, where asking costs more of their time than the clip does.',
  'Four ways to hold shots together. start_image fixes how a clip begins. reference_images puts a given product or character into a scene that does not exist yet as a still: the model takes the look from the pictures and the scene from the prompt, which saves making a still first when only the subject matters and not the exact framing. continue_from starts a clip on the last frame of an earlier one, which makes one continuous take longer than a single clip allows, or carries a subject from one shot into the next without a jump; continue from the clip you will actually use (a draft\'s last frame is small, so when the join matters continue from the finished clip). end_image fixes where a clip ends: with a first and a last frame the model fills in the movement between them, which is the way to make a planned change (a product turning to show its label, a room going from empty to furnished, one scene becoming another) land exactly. A clip made to end on the next shot\'s start image cuts into it cleanly.',
  'talking_photo makes one portrait speak a recording, lips in step with the words: the way to a spokesperson or testimonial when there is a photo of the person, and the only video tool here that takes a photo of a real person. Record the line with generate_speech first.',
  'Words and numbers on screen. motion_graphic draws title cards, lower thirds, moving words, counters and simple bar charts from a description of layers, free and in seconds, with every word spelled as you wrote it. Use it for anything that is mainly text or flat shapes (an opening title, a price, a statistic, an end card with the call to action) and keep the video model for filmed-looking shots. Place layers with care: a text line is about 0.58 of its letter height wide per letter, so a 30-letter line at size 10 on a landscape frame is about as wide as the frame; lines closer than their size apart overlap. Look at the returned frames and remake it if anything collides.',
  'Fixing a clip without starting over. trim_video cuts off a weak start or end, free. reframe_video gives a clip another shape (a landscape shot for a phone, or the reverse) without black bars, free: use it instead of making a shot again in another shape. edit_video changes one thing in a clip and keeps the rest (an object, a colour, the setting, the light): say what changes and what stays. It remakes the clip from the original, so check the frames it returns against the original, and it is charged like a new clip of that length, so count it as a clip in estimate_cost. For a clip whose whole idea is wrong, make it again with generate_video.',
  'The cheap way to a good clip is draft, then finish. quality "draft" makes the clip at 480p for about half the price, which is enough to see whether the shot worked: subject, motion, text. Remake a failed shot as another draft. Then finish_video turns each draft you keep into its 1080p final, the same take made sharper, for a small fraction of the clip\'s price. A drafted and finished clip costs less than one made at standard size and is sharper, so draft first whenever the shot uses the standard or premium model. It takes a minute or two longer. takes makes several versions of one shot at once, each charged: worth it for the shot the video depends on, or when the person wants to choose.',
  `Limits: one clip is ${MIN_SECONDS} to ${MAX_SECONDS} seconds, 480p as a draft, 720p at standard, 1080p once finished; a voiceover call takes up to ${MAX_SPEECH_CHARS} characters; an assembly takes up to ${MAX_CLIPS} clips. generate_music makes an instrumental track of up to ${MAX_MUSIC_SECONDS} seconds for the bed under a video, and a music file the person attaches can be used the same way.`,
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
        start_image: { type: 'string', description: 'Path of an image in this chat to use as the first frame. The clip takes its look from it, and its shape too unless shape is given, in which case the image is cropped from its centre to that shape.' },
        continue_from: { type: 'string', description: 'Path of a clip in this chat to carry on from: this clip starts on that clip\'s last frame, so the two join without a jump. Use it instead of start_image. The new clip takes the earlier clip\'s shape.' },
        end_image: { type: 'string', description: 'Path of an image in this chat the clip must end on. The model moves from the first frame (start_image or continue_from, one of which is required with it) to this picture. Standard and premium models.' },
        reference_images: { type: 'array', items: { type: 'string' }, maxItems: MAX_REFERENCES, description: `Paths of up to ${MAX_REFERENCES} pictures of what must appear in the clip: a product, a character, an object. The model keeps their look (shape, colours, the text on a label) while the prompt decides the scene and the action; refer to them in the prompt as "the product from the reference image". Unlike start_image, no frame is fixed. Standard model only, and not together with start_image, continue_from or end_image.` },
        seconds: { type: 'integer', minimum: MIN_SECONDS, maximum: MAX_SECONDS, description: `Length of the clip (default 5)` },
        shape: { type: 'string', enum: Object.keys(VIDEO_SHAPES), description: 'landscape (16:9, default), portrait (9:16) or square. Give the same shape on every shot of a video, including shots with a start image.' },
        model: { type: 'string', enum: CLIP_MODELS, description: 'standard (default) for scenes and products. premium for a shot standard cannot get right: stronger, and about twice the price. presenter for a person on camera, speaking or not: needed whenever the start image shows a realistic person.' },
        quality: { type: 'string', enum: ['draft', 'standard'], description: 'draft makes the clip small (480p) at about half the price, to judge the shot before paying for it at full size; finish_video then turns the draft you keep into the 1080p final. standard (default) is 720p. The presenter model has no draft size.' },
        takes: { type: 'integer', minimum: 1, maximum: MAX_TAKES, description: `How many versions to make at once (default 1), each charged. Use more than one when the shot matters and may come out differently each time, then keep the best.` },
        file_name: { type: 'string', description: 'A short name without extension, such as "shot-1-door-opens"' },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'talking_photo',
    description:
      `Make the person in one portrait say a recording: a lip-synced talking video as long as the recording (up to ${MAX_TALKING_SECONDS} seconds), in the portrait's shape. Record the words first with generate_speech, or use a voice file the person attached. For a spokesperson, testimonial or explainer from a single photo; about five cents a second. Returns the saved path and a strip of frames.`,
    inputSchema: {
      type: 'object',
      properties: {
        image: { type: 'string', description: 'Path of the portrait in this chat: one person, face clearly visible' },
        speech: { type: 'string', description: 'Path of the voice recording in this chat (mp3, wav or m4a)' },
        manner: { type: 'string', description: 'How they speak and move, e.g. "warm, relaxed, small nods, looks at the camera"' },
        file_name: { type: 'string', description: 'A short name for the result, without extension' },
      },
      required: ['image', 'speech'],
    },
  },
  {
    name: 'edit_video',
    description:
      'Change something in a clip you already have and keep the rest: recolour or swap an object, change the setting, the light or the weather, remove something. The clip is made again from the original as its guide, so the framing and motion carry over but small details can shift, and speech is not kept word for word. Charged like a new clip of the same length. Returns the saved path and a strip of frames.',
    inputSchema: {
      type: 'object',
      properties: {
        video: { type: 'string', description: `Path of the clip in this chat to change, ${MIN_SECONDS} to ${MAX_SECONDS} seconds long` },
        instruction: { type: 'string', description: 'What to change and what must stay, e.g. "Make the mug deep blue. Keep the beach, the light and the camera move the same."' },
        quality: { type: 'string', enum: ['draft', 'standard'], description: 'draft makes the edit at 480p for about half the price, to check it before finishing. Default standard.' },
        file_name: { type: 'string', description: 'A short name for the result, without extension. By default the clip\'s name with "-edit".' },
      },
      required: ['video', 'instruction'],
    },
  },
  {
    name: 'trim_video',
    description:
      'Cut a clip down to the part between two times, for a weak start or end. Done on the server at once and free; the picture and sound of the kept part are unchanged.',
    inputSchema: {
      type: 'object',
      properties: {
        video: { type: 'string', description: 'Path of the clip in this chat' },
        start: { type: 'number', description: 'Second the kept part starts at. Default 0.' },
        end: { type: 'number', description: 'Second the kept part ends at. Default the end of the clip.' },
        file_name: { type: 'string', description: 'A short name for the result, without extension. By default the clip\'s name with "-trim".' },
      },
      required: ['video'],
    },
  },
  {
    name: 'reframe_video',
    description:
      'Give a clip a new shape without black bars, for example a landscape shot for a phone screen. Done on the server and free; the sound and length are unchanged. fill "crop" cuts a window of the new shape out of the picture and moves it to stay on the subject; fill "blur" keeps the whole picture and fills the rest of the frame with a blurred copy of it. Look at the frames it returns: if the subject is cut off or off-centre, call it again with position set to where the subject is, or with fill "blur".',
    inputSchema: {
      type: 'object',
      properties: {
        video: { type: 'string', description: 'Path of the clip in this chat' },
        shape: { type: 'string', enum: Object.keys(REFRAME_SHAPES), description: 'The new shape: landscape 16:9, portrait 9:16, square 1:1' },
        fill: { type: 'string', enum: [...REFRAME_FILLS], description: 'crop (default) fills the frame and loses the edges; blur keeps everything, smaller, over a blurred background. Use blur when the whole picture matters, such as text on screen or a wide product shot.' },
        focus: { type: 'string', enum: [...REFRAME_FOCUS], description: 'For crop: where the window sits. auto (default) looks at the clip, finds what the shot is about and follows it; the others fix it to the middle or an edge.' },
        position: {
          type: 'array',
          items: { type: 'number' },
          description: 'For crop, instead of focus, when auto framed the wrong thing: where the window sits along the direction it can move, 0 = far left (or top), 0.5 = middle, 1 = far right (or bottom). One number holds it there; several move it evenly through the clip, e.g. [0.2, 0.8] pans from left to right.',
        },
        file_name: { type: 'string', description: 'A short name for the result, without extension. By default the clip\'s name with the shape.' },
      },
      required: ['video', 'shape'],
    },
  },
  {
    name: 'motion_graphic',
    description:
      `Make a motion graphic: a title card, a lower third, moving words, a counter or a simple bar chart, drawn on the server from your description. Free and takes seconds, and the words are always spelled right, which the video model cannot promise. You describe the scene as layers; nothing you write is run as code. Up to ${MOTION_MAX_SECONDS} seconds and ${MOTION_MAX_LAYERS} layers at ${MOTION_FPS} frames a second, with a silent sound track so it joins with other clips in assemble_video. It draws flat colour, text, boxes and circles only: no photos, no video, no custom fonts.`,
    inputSchema: {
      type: 'object',
      properties: {
        shape: { type: 'string', enum: Object.keys(MOTION_SHAPES), description: 'landscape 1280x720 (default), portrait 720x1280, square 720x720' },
        seconds: { type: 'number', description: `Length, 1 to ${MOTION_MAX_SECONDS}. Default 5.` },
        background: { type: 'string', description: 'Hex colour such as #0d0d0f (the default)' },
        background_to: { type: 'string', description: 'A second hex colour makes the background a top-to-bottom gradient' },
        layers: {
          type: 'array',
          description: 'What is on screen, drawn in order, later over earlier. Positions and sizes are percent of the frame, so 50,50 is the centre.',
          items: {
            type: 'object',
            properties: {
              kind: { type: 'string', enum: ['text', 'box', 'circle'] },
              text: { type: 'string', description: 'For a text: one line. Use one layer per line.' },
              count: {
                type: 'object',
                description: 'For a text: a number that runs from one value to another in place of text, such as 0 to 2400 with suffix "+"',
                properties: { from: { type: 'number' }, to: { type: 'number' }, decimals: { type: 'number' }, prefix: { type: 'string' }, suffix: { type: 'string' }, seconds: { type: 'number', description: 'How long the count takes. Default 1.5.' } },
              },
              x: { type: 'number', description: 'Percent from the left: where a text is anchored (see align), a box\'s left edge, a circle\'s centre' },
              y: { type: 'number', description: 'Percent from the top: a text\'s middle, a box\'s top edge, a circle\'s centre' },
              w: { type: 'number', description: 'Box width, percent of the frame width' },
              h: { type: 'number', description: 'Box height, percent of the frame height' },
              size: { type: 'number', description: 'Text: letter height as percent of the frame height (default 8; a headline is 10 to 14, a caption 4 to 5). Circle: radius as percent of the frame width. Box: corner radius in pixels.' },
              color: { type: 'string', description: 'Hex colour. Default white for text, the accent orange for shapes.' },
              align: { type: 'string', enum: ['left', 'center', 'right'], description: 'Which point of a text sits at x. Default center.' },
              weight: { type: 'string', enum: ['regular', 'bold'] },
              opacity: { type: 'number', description: '0 to 1' },
              from: { type: 'number', description: 'Second it appears. Default 0.' },
              to: { type: 'number', description: 'Second it leaves. Default the end.' },
              enter: { type: 'string', enum: [...ENTERS], description: 'How it arrives over half a second: fade (default), rise from below, slide from the left, pop, grow (a box widening from its left edge, a circle from nothing), grow-up (a box rising from its bottom edge, for chart bars), type (a text letter by letter), none' },
              exit: { type: 'string', enum: ['none', 'fade'] },
            },
            required: ['kind'],
          },
        },
        file_name: { type: 'string', description: 'A short name without extension, such as "title-card"' },
      },
      required: ['layers'],
    },
  },
  {
    name: 'finish_video',
    description:
      'Turn a clip you are keeping into its 1080p final: the same take, sharper, without making it again. Made for draft clips; takes one to two minutes and costs a small fraction of making the clip. Returns the saved path and a strip of frames.',
    inputSchema: {
      type: 'object',
      properties: {
        video: { type: 'string', description: 'Path of the clip in this chat to finish' },
        file_name: { type: 'string', description: 'A short name for the result, without extension. By default the clip\'s name with "-final".' },
      },
      required: ['video'],
    },
  },
  {
    name: 'generate_speech',
    description: 'Turn text into a spoken voiceover saved as an MP3. Returns the saved path and how long it runs. quality "premium" uses a more natural voice at about sixty times the price per character (still cents for an ad): use it for the final narration, and standard while the script is still changing.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'The words to speak, written as they should be said' },
        voice: { type: 'string', description: `Voice name (default ${DEFAULT_VOICE}). Kokoro voices: af_heart, af_bella, af_nicole (American women), am_michael, am_fenrir (American men), bf_emma (British woman), bm_george (British man).` },
        quality: { type: 'string', enum: ['standard', 'premium'], description: `premium voices: ${PREMIUM_VOICES.slice(0, 3).join(', ')} (women), ${PREMIUM_VOICES.slice(3).join(', ')} (men); default ${PREMIUM_VOICES[0]}. Default standard.` },
        file_name: { type: 'string', description: 'A short name without extension, such as "narration"' },
      },
      required: ['text'],
    },
  },
  {
    name: 'generate_music',
    description:
      'Make an instrumental music track from a description, saved as an MP3: for the bed under a video (pass it to assemble_video as music) or on its own. Takes about half a minute. Returns the saved path and its length.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'The music: genre, instruments, tempo, mood, and how it should develop. Say "instrumental, no vocals" unless singing is wanted.' },
        seconds: { type: 'integer', minimum: 5, maximum: MAX_MUSIC_SECONDS, description: 'Length to keep, with a fade at the end: the video\'s length for a bed. Without it the whole track is kept, usually two to three minutes.' },
        file_name: { type: 'string', description: 'A short name without extension, such as "music-bed"' },
      },
      required: ['prompt'],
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
    name: 'add_captions',
    description:
      'Write the spoken words on a video as large captions, a few words at a time in step with the voice, the way short social videos show them. The timing comes from listening to the video\'s own sound. Returns a new file; the original is kept.',
    inputSchema: {
      type: 'object',
      properties: {
        video: { type: 'string', description: 'Path of the video in this chat, usually the assembled one' },
        script: { type: 'string', description: 'The exact words spoken, in order. Give it whenever you have it: speech recognition times words well but misspells brand and product names, and with the script the captions use your spelling.' },
        position: { type: 'string', enum: ['lower', 'center', 'upper'], description: 'Where the captions sit (default lower, which stays above the buttons social apps draw at the bottom)' },
        file_name: { type: 'string', description: 'A short name without extension, such as "glow-serum-ad-captioned"' },
      },
      required: ['video'],
    },
  },
  {
    name: 'estimate_cost',
    description:
      'Work out what a planned video will cost before making it, from the current prices: give the clips you plan (seconds and model for each), how many stills, and the length of the narration. Makes nothing and costs nothing. Returns the lines to show the person.',
    inputSchema: {
      type: 'object',
      properties: {
        clips: {
          type: 'array',
          maxItems: MAX_CLIPS,
          items: {
            type: 'object',
            properties: {
              seconds: { type: 'integer', minimum: MIN_SECONDS, maximum: MAX_SECONDS },
              model: { type: 'string', enum: CLIP_MODELS, description: 'standard (default), premium, or presenter for a person on camera' },
              quality: { type: 'string', enum: ['draft', 'standard'], description: 'draft or standard (default)' },
              takes: { type: 'integer', minimum: 1, maximum: MAX_TAKES, description: 'Versions made of this clip (default 1)' },
            },
            required: ['seconds'],
          },
          description: 'One entry for each clip in the plan',
        },
        finish_seconds: { type: 'integer', minimum: 0, description: 'Total seconds of the clips you will finish at 1080p with finish_video: one take of each drafted shot' },
        stills: { type: 'integer', minimum: 0, description: 'How many still images the plan makes or edits, reference stills included' },
        narration_characters: { type: 'integer', minimum: 0, description: 'Length of the voiceover script in characters; 0 when the people in the clips speak' },
      },
      required: ['clips'],
    },
    annotations: { readOnlyHint: true },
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
    name: 'listen',
    description:
      'Hear what is said in a video or audio file in this chat: returns the words with the second each phrase starts. Frames show the picture only, so this is how to check that a clip or a finished video says what it should. Names may be misspelled, since it is speech recognition.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string', description: 'Path of the video or audio file in this chat\'s files' } },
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

/** following the subject reads the whole clip: longer than this belongs in an editor */
const MAX_REFRAME_SECONDS = 600
const clock = (seconds: number): string => `${seconds.toFixed(1)} s`
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')

// the choice of model exists only in a chat with mature content switched on
if (MATURE)
  for (const tool of TOOLS)
    if (tool.name === 'generate_video') (tool.inputSchema.properties as Record<string, unknown>).unfiltered = { type: 'boolean', description: 'Mature content is switched on in this chat, so you choose the model for each request. true: this request is adult content (nudity, sexual content), so it is made by a model with no content filter; it works from words and from pictures made in this chat, not from uploaded photos. false or left out: the ordinary model, which makes the better clip for everything else; with it, model, quality and reference_images are not used.' }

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

    if (name === 'estimate_cost') {
      const key = gatewayKey()
      if (!key) return fail('Prices are not available: the gateway key is not set on the server.')
      const plan = readPlan(args, MIN_SECONDS, MAX_SECONDS, MAX_CLIPS, MAX_TAKES)
      if (!plan.clips.length && !plan.stills && !plan.narrationCharacters && !plan.finishSeconds) return fail('clips is required: one entry for each planned clip')
      const res = await fetch(`${GATEWAY_URL}/model/info`, {
        headers: { Authorization: `Bearer ${key}` },
        signal: extra.signal ? AbortSignal.any([extra.signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000),
      })
      if (!res.ok) return fail(`The price list could not be read (HTTP ${res.status}). Tell the person the cost is not known rather than guessing a figure.`)
      const prices = pricesFrom(await res.json(), {
        video: { standard: VIDEO_MODEL, presenter: PRESENTER_MODEL, premium: PREMIUM_MODEL },
        image: IMAGE_MODEL,
        speech: SPEECH_MODEL,
        finish: FINISH_MODEL,
      })
      return say(estimate(prices, plan).text)
    }

    if (name === 'generate_video') {
      const prompt = str(args.prompt).slice(0, MAX_PROMPT)
      if (!prompt) return fail('prompt is required')
      const key = gatewayKey()
      if (!key) return fail('Video is not available: the gateway key is not set on the server.')
      const seconds = Math.min(MAX_SECONDS, Math.max(MIN_SECONDS, Math.round(Number(args.seconds) || 5)))
      const model = str(args.model) === 'presenter' ? 'presenter' : str(args.model) === 'premium' ? 'premium' : 'standard'
      const startPath = str(args.start_image)
      const fromPath = str(args.continue_from)
      const endPath = str(args.end_image)
      if (startPath && fromPath) return fail('Give start_image or continue_from, not both: each one sets the first frame.')
      if (endPath && !startPath && !fromPath) return fail('end_image needs the first frame as well: give start_image or continue_from with it.')
      if (endPath && model === 'presenter') return fail('The presenter model does not take an end frame. Use model "standard" or "premium" for this shot.')
      const refPaths = (Array.isArray(args.reference_images) ? args.reference_images : []).map(str).filter(Boolean)
      if (refPaths.length > MAX_REFERENCES) return fail(`reference_images takes up to ${MAX_REFERENCES} pictures.`)
      if (refPaths.length && (startPath || fromPath || endPath))
        return fail('reference_images cannot be combined with start_image, continue_from or end_image: a clip either starts or ends on a given frame, or is made around reference pictures.')
      if (refPaths.length && model !== 'standard') return fail(`reference_images works with the standard model; it has not been tried on ${model}.`)
      // small copies: the pictures travel inside the request
      const references: Array<{ bytes: Buffer; mimeType: string }> = []
      for (const path of refPaths) {
        await loadImage(ROOT, path)
        references.push({ bytes: await smallCopy(await resolveInside(ROOT, path), 1280), mimeType: 'image/jpeg' })
      }
      const asked = str(args.shape) in VIDEO_SHAPES
      let shape: VideoShape = asked ? (str(args.shape) as VideoShape) : 'landscape'
      let startImage: { bytes: Buffer; mimeType: string; ext: string } | undefined
      if (fromPath) {
        const abs = await resolveInside(ROOT, fromPath)
        const info = await probe(abs)
        if (!info.hasVideo || !info.width || !info.height) return fail(`${fromPath} is not a video clip`)
        if (!asked) shape = shapeOf(info.width, info.height)
        startImage = { bytes: await lastFrame(abs, extra.signal), mimeType: 'image/jpeg', ext: 'jpg' }
      } else if (startPath) {
        startImage = await loadImage(ROOT, startPath)
        if (!asked && endPath) {
          // both frames are cut to one shape, so it is read from the first when none was asked for
          const info = await probe(await resolveInside(ROOT, startPath)).catch(() => undefined)
          if (info?.width && info.height) shape = shapeOf(info.width, info.height)
        }
      }
      // A clip takes its shape from its start image. When a shape is asked for, the image is cropped to it
      // first: a square product photo would otherwise give a square clip inside a tall video.
      if (startImage && (asked || endPath))
        startImage = { bytes: await fitToFrame(startImage.bytes, VIDEO_SHAPES[shape], extra.signal), mimeType: 'image/jpeg', ext: 'jpg' }
      const endImage = endPath
        ? { bytes: await fitToFrame((await loadImage(ROOT, endPath)).bytes, VIDEO_SHAPES[shape], extra.signal), mimeType: 'image/jpeg' }
        : undefined
      // the presenter model has one size, so a draft of it would be a full-price clip under another name
      const draft = str(args.quality) === 'draft' && model !== 'presenter'
      const takes = Math.min(MAX_TAKES, Math.max(1, Math.round(Number(args.takes) || 1)))
      // The unfiltered clip model works from words and from pictures made in this chat. An uploaded photo may show
      // a real person, so a clip that starts from one is made by the ordinary models, which keep their own filters.
      const lane = MATURE && args.unfiltered === true
      if (lane && !(await allMadeHere(ROOT, [startPath || fromPath, endPath, ...refPaths].filter(Boolean))))
        return fail('Not made: the unfiltered model works only from words and from pictures made in this chat, never from an uploaded photo, because that photo may show a real person. Without unfiltered, the ordinary model can use it.')
      if (lane) {
        const verdict = await screen(GATEWAY_URL, key, CHECK_MODEL, prompt, extra.signal)
        if (!verdict.allow) return fail(refusal(verdict))
      }
      const request = {
        gateway: GATEWAY_URL,
        key,
        model: lane ? MATURE_VIDEO_MODEL : model === 'presenter' ? PRESENTER_MODEL : model === 'premium' ? PREMIUM_MODEL : VIDEO_MODEL,
        prompt,
        seconds,
        size: (draft ? DRAFT_SHAPES : VIDEO_SHAPES)[shape],
        startImage,
        endImage,
        references: references.length ? references : undefined,
        signal: extra.signal,
      }
      const sources = [startPath || fromPath, endPath, ...refPaths].filter(Boolean)
      const stem = stemFrom(args.file_name, prompt)
      const save = async (bytes: Buffer, name: string) => {
        const target = await claim(ROOT, VIDEO_DIR, name, 'mp4')
        await fill(target, (tmp) => writeFile(tmp, bytes))
        const info = await probe(target.abs)
        await record(ROOT, { path: target.rel, how: 'video', prompt, sources: sources.length ? sources : undefined, seconds: info.seconds, at: Date.now() })
        const note = `Saved as ${target.rel}: ${clock(info.seconds)}, ${info.width}x${info.height}${draft ? ' (draft)' : ''}${lane ? ' (unfiltered model)' : ''}, ${info.hasAudio ? 'with sound' : 'silent'}`
        return withFrames(note, target.abs, info)
      }
      if (takes === 1) return save(await generateVideo(request), stem)

      // every take is its own job: the ones that succeed are kept even when another fails
      const made = await Promise.allSettled(Array.from({ length: takes }, () => generateVideo(request)))
      const content: Content[] = []
      const failed: string[] = []
      for (const [i, take] of made.entries()) {
        if (take.status === 'rejected') failed.push(`take ${i + 1}: ${(take.reason as Error).message}`)
        else content.push(...(await save(take.value, `${stem}-take${i + 1}`)).content)
      }
      if (!content.length) return fail(`None of the ${takes} takes was made. ${failed.join(' | ')}`)
      if (failed.length) content.push({ type: 'text', text: `Not made: ${failed.join(' | ')}` })
      content.push({ type: 'text', text: 'Keep the take that fits the shot best; the others stay in the chat and cost nothing more.' })
      return { content }
    }

    if (name === 'finish_video') {
      const path = str(args.video)
      if (!path) return fail('video is required: the path of the clip to finish')
      const key = gatewayKey()
      if (!key) return fail('Video is not available: the gateway key is not set on the server.')
      const abs = await resolveInside(ROOT, path)
      const info = await probe(abs)
      if (!info.hasVideo || !info.width || !info.height) return fail(`${path} is not a video clip`)
      if (Math.min(info.width, info.height) >= 1080) return fail(`${path} is already ${info.width}x${info.height}; there is nothing to finish`)
      const source = await readFile(abs)
      if (source.length > MAX_FINISH_BYTES) return fail(`${path} is larger than ${MAX_FINISH_BYTES / 1048576} MB; finish the clips before assembling them, one at a time`)
      const bytes = await generateVideo({
        gateway: GATEWAY_URL,
        key,
        model: FINISH_MODEL,
        prompt: 'Upscale this video',
        seconds: Math.max(1, Math.round(info.seconds)),
        size: FINISHED_SHAPES[shapeOf(info.width, info.height)],
        startImage: { bytes: source, mimeType: 'video/mp4', ext: 'mp4' },
        signal: extra.signal,
      })
      const from = path.replace(/^.*\//, '').replace(/\.[A-Za-z0-9]+$/, '')
      const target = await claim(ROOT, VIDEO_DIR, str(args.file_name) ? stemFrom(args.file_name, from) : `${from}-final`, 'mp4')
      await fill(target, (tmp) => writeFile(tmp, bytes))
      const done = await probe(target.abs)
      await record(ROOT, { path: target.rel, how: 'finished', prompt: `Finished at 1080p from ${path}`, sources: [path], seconds: done.seconds, at: Date.now() })
      // the finishing model has kept the sound in every test; if one day it does not, the model is told
      const sound = info.hasAudio && !done.hasAudio ? ' The result is silent: the source clip\'s sound was not carried over.' : ''
      return withFrames(`Saved as ${target.rel}: ${clock(done.seconds)}, ${done.width}x${done.height}, from ${path}.${sound}`, target.abs, done)
    }

    if (name === 'talking_photo') {
      const imagePath = str(args.image)
      const speechPath = str(args.speech)
      if (!imagePath || !speechPath) return fail('image and speech are both required: a portrait and a voice recording')
      const key = gatewayKey()
      if (!key) return fail('Video is not available: the gateway key is not set on the server.')
      const store = blobs()
      if (!store)
        return fail('A talking photo is not available on this server: the model reads the recording from a temporary web address, which needs file storage (HEYOFFICE_S3_BUCKET) to be set up. Use generate_video with model "presenter" and the line in quotes instead.')
      const speechAbs = await resolveInside(ROOT, speechPath)
      const sound = await probe(speechAbs)
      if (!sound.hasAudio) return fail(`${speechPath} has no sound`)
      if (sound.seconds > MAX_TALKING_SECONDS + 0.5) return fail(`${speechPath} is ${clock(sound.seconds)}; a talking photo takes up to ${MAX_TALKING_SECONDS} seconds. Split the script and make one video per part.`)
      const image = { bytes: await smallCopy(await resolveInside(ROOT, imagePath), 1536), mimeType: 'image/jpeg' }
      const temp = `tmp/talk/${randomBytes(16).toString('hex')}.${speechPath.split('.').pop()?.toLowerCase() === 'wav' ? 'wav' : speechPath.toLowerCase().endsWith('.m4a') ? 'm4a' : 'mp3'}`
      await store.put(temp, speechAbs)
      let bytes: Buffer
      try {
        bytes = await generateVideo({
          gateway: GATEWAY_URL,
          key,
          model: TALKING_MODEL,
          prompt: str(args.manner) || 'They speak naturally to the camera.',
          seconds: Math.max(1, Math.round(sound.seconds)),
          size: '',
          talking: { image, audioUrl: store.link(temp, EDIT_LINK_SECONDS) },
          signal: extra.signal,
        })
      } finally {
        await store.remove(temp).catch(() => {})
      }
      const target = await claim(ROOT, VIDEO_DIR, stemFrom(args.file_name, 'talking'), 'mp4')
      await fill(target, (tmp) => writeFile(tmp, bytes))
      const done = await probe(target.abs)
      await record(ROOT, { path: target.rel, how: 'talking', prompt: `Talking photo: ${imagePath} saying ${speechPath}`, sources: [imagePath, speechPath], seconds: done.seconds, at: Date.now() })
      return withFrames(`Saved as ${target.rel}: ${clock(done.seconds)}, ${done.width}x${done.height}, ${done.hasAudio ? 'with the voice' : 'silent: the voice was not carried over, so lay it back with assemble_video'}.`, target.abs, done)
    }

    if (name === 'edit_video') {
      const path = str(args.video)
      const instruction = str(args.instruction)
      if (!path) return fail('video is required: the path of the clip to change')
      if (!instruction) return fail('instruction is required: what to change and what must stay')
      if (instruction.length > MAX_PROMPT) return fail(`The instruction is ${instruction.length} characters; the limit is ${MAX_PROMPT}`)
      const key = gatewayKey()
      if (!key) return fail('Video is not available: the gateway key is not set on the server.')
      const store = blobs()
      if (!store)
        return fail('Editing a clip is not available on this server: the video model reads the clip from a temporary web address, which needs file storage (HEYOFFICE_S3_BUCKET) to be set up. Make the shot again with generate_video instead.')
      const abs = await resolveInside(ROOT, path)
      const info = await probe(abs)
      if (!info.hasVideo || !info.width || !info.height) return fail(`${path} is not a video clip`)
      if (info.seconds > MAX_SECONDS + 0.5)
        return fail(`${path} is ${clock(info.seconds)}; an edit takes a clip of up to ${MAX_SECONDS} seconds. Edit the single shot, not the assembled video, or trim_video it first.`)
      if ((await sizeOf(abs)) > MAX_FINISH_BYTES) return fail(`${path} is larger than ${MAX_FINISH_BYTES / 1048576} MB; edit the clip before finishing it`)
      const shape = shapeOf(info.width, info.height)
      const seconds = Math.min(MAX_SECONDS, Math.max(MIN_SECONDS, Math.round(info.seconds)))
      // a name nobody can guess, under a prefix no chat's files live in; removed as soon as the model is done with it
      const temp = `tmp/edit/${randomBytes(16).toString('hex')}.mp4`
      await store.put(temp, abs)
      let bytes: Buffer
      try {
        bytes = await generateVideo({
          gateway: GATEWAY_URL,
          key,
          model: VIDEO_MODEL,
          prompt: instruction,
          seconds,
          size: (str(args.quality) === 'draft' ? DRAFT_SHAPES : VIDEO_SHAPES)[shape],
          sourceVideo: store.link(temp, EDIT_LINK_SECONDS),
          signal: extra.signal,
        })
      } finally {
        await store.remove(temp).catch(() => {})
      }
      const from = path.replace(/^.*\//, '').replace(/\.[A-Za-z0-9]+$/, '')
      const target = await claim(ROOT, VIDEO_DIR, str(args.file_name) ? stemFrom(args.file_name, from) : `${from}-edit`, 'mp4')
      await fill(target, (tmp) => writeFile(tmp, bytes))
      const done = await probe(target.abs)
      await record(ROOT, { path: target.rel, how: 'edited', prompt: instruction, sources: [path], seconds: done.seconds, at: Date.now() })
      return withFrames(`Saved as ${target.rel}: ${clock(done.seconds)}, ${done.width}x${done.height}, edited from ${path}. Compare the frames with the original before keeping it.`, target.abs, done)
    }

    if (name === 'trim_video') {
      const path = str(args.video)
      if (!path) return fail('video is required: the path of the clip to trim')
      const abs = await resolveInside(ROOT, path)
      const info = await probe(abs)
      if (!info.hasVideo) return fail(`${path} is not a video clip`)
      const start = typeof args.start === 'number' && Number.isFinite(args.start) ? Math.max(0, args.start) : 0
      const end = typeof args.end === 'number' && Number.isFinite(args.end) ? Math.min(info.seconds, args.end) : info.seconds
      if (end - start < 0.5) return fail(`The kept part must be at least half a second: ${path} is ${clock(info.seconds)} and you asked for ${start} to ${end}`)
      if (start === 0 && end >= info.seconds) return fail('Give start, end or both: this would keep the whole clip')
      const from = path.replace(/^.*\//, '').replace(/\.[A-Za-z0-9]+$/, '')
      const target = await claim(ROOT, VIDEO_DIR, str(args.file_name) ? stemFrom(args.file_name, from) : `${from}-trim`, 'mp4')
      await fill(target, (tmp) => trim(abs, start, end, info.hasAudio, tmp, extra.signal))
      const done = await probe(target.abs)
      await record(ROOT, { path: target.rel, how: 'trimmed', prompt: `${clock(start)} to ${clock(end)} of ${path}`, sources: [path], seconds: done.seconds, at: Date.now() })
      return say(`Saved as ${target.rel}: ${clock(done.seconds)}, from ${clock(start)} to ${clock(end)} of ${path}`)
    }

    if (name === 'reframe_video') {
      const path = str(args.video)
      if (!path) return fail('video is required: the path of the clip to reframe')
      const shape = str(args.shape) as ReframeShape
      if (!(shape in REFRAME_SHAPES)) return fail(`shape must be one of: ${Object.keys(REFRAME_SHAPES).join(', ')}`)
      const mode = (str(args.fill) || 'crop') as ReframeFill
      if (!REFRAME_FILLS.includes(mode)) return fail(`fill must be one of: ${REFRAME_FILLS.join(', ')}`)
      const places = Array.isArray(args.position) ? args.position.filter((v): v is number => typeof v === 'number' && Number.isFinite(v)).slice(0, 60).map((v) => Math.max(0, Math.min(1, v))) : []
      const named = (str(args.focus) || 'auto') as (typeof REFRAME_FOCUS)[number]
      const focus: ReframeFocus = places.length ? places : named
      if (!REFRAME_FOCUS.includes(named)) return fail(`focus must be one of: ${REFRAME_FOCUS.join(', ')}`)
      const abs = await resolveInside(ROOT, path)
      const info = await probe(abs)
      if (!info.hasVideo || !info.width || !info.height) return fail(`${path} is not a video clip`)
      if (info.seconds > MAX_REFRAME_SECONDS) return fail(`${path} is ${clock(info.seconds)}; reframing takes a clip of up to ${MAX_REFRAME_SECONDS / 60} minutes.`)
      if (sameShape(info.width, info.height, REFRAME_SHAPES[shape], 1)) return fail(`${path} is already ${shape} (${info.width}x${info.height}); nothing to do.`)
      const from = path.replace(/^.*\//, '').replace(/\.[A-Za-z0-9]+$/, '')
      const target = await claim(ROOT, VIDEO_DIR, str(args.file_name) ? stemFrom(args.file_name, from) : `${from}-${shape}`, 'mp4')
      let made: { moves: boolean; found?: 'looked' | 'colour' } | undefined
      const key = gatewayKey()
      const looker = key ? { gateway: GATEWAY_URL, key, model: LOOK_MODEL } : undefined
      await fill(target, async (tmp) => {
        made = await reframe(abs, info, { shape, fill: mode, focus, looker }, tmp, extra.signal)
      })
      const done = await probe(target.abs)
      const how = mode === 'blur' ? 'whole picture over a blurred background' : typeof focus !== 'string' ? `cropped at ${places.map((v) => v.toFixed(2)).join(' to ')}` : focus !== 'auto' ? `cropped at the ${focus}` : made?.moves ? 'cropped, following the subject' : 'cropped, held on the subject'
      await record(ROOT, { path: target.rel, how: 'reframed', prompt: `${path} as ${shape}: ${how}`, sources: [path], seconds: done.seconds, at: Date.now() })
      const soft = mode === 'crop' && Math.min(info.width, info.height) < 1000 ? ' The crop was enlarged to this size, so it is softer than the original: finish_video sharpens it.' : ''
      return withFrames(`Saved as ${target.rel}: ${clock(done.seconds)}, ${done.width}x${done.height}, ${how}.${soft} Look at the frames: check that the subject is inside the picture throughout.`, target.abs, done, 6)
    }

    if (name === 'motion_graphic') {
      let spec
      try {
        spec = parseMotion(args)
      } catch (err) {
        return fail(err instanceof Error ? err.message : String(err))
      }
      if (!(await ffmpegAvailable())) return fail('Motion graphics are not available: ffmpeg is not installed on the server.')
      const words = spec.layers.map((l) => l.text).filter(Boolean).join(' / ')
      const target = await claim(ROOT, VIDEO_DIR, stemFrom(args.file_name, words || 'motion'), 'mp4')
      await fill(target, (tmp) => renderMotion(spec, tmp, extra.signal))
      const done = await probe(target.abs)
      await record(ROOT, { path: target.rel, how: 'motion', prompt: words.slice(0, 400) || 'Motion graphic', seconds: done.seconds, at: Date.now() })
      return withFrames(`Saved as ${target.rel}: ${clock(done.seconds)}, ${done.width}x${done.height}. Look at the frames: check that nothing overlaps or runs off the edge.`, target.abs, done)
    }

    if (name === 'generate_speech') {
      const text = str(args.text)
      if (!text) return fail('text is required')
      if (text.length > MAX_SPEECH_CHARS)
        return fail(`The text is ${text.length} characters; one voiceover call takes up to ${MAX_SPEECH_CHARS}. Split it into parts.`)
      const key = gatewayKey()
      if (!key) return fail('Voice is not available: the gateway key is not set on the server.')
      const premium = str(args.quality) === 'premium'
      const asked = str(args.voice)
      // a voice of the other model would be refused, so the default stands in for it
      const voice = premium ? (PREMIUM_VOICES.find((v) => v.toLowerCase() === asked.toLowerCase()) ?? PREMIUM_VOICES[0]!) : asked || DEFAULT_VOICE
      const target = await claim(ROOT, AUDIO_DIR, stemFrom(args.file_name, text), 'mp3')
      await fill(target, (tmp) => generateSpeech(GATEWAY_URL, key, premium ? PREMIUM_SPEECH_MODEL : SPEECH_MODEL, text, voice, tmp, extra.signal))
      const info = await probe(target.abs)
      await record(ROOT, { path: target.rel, how: 'speech', prompt: text, seconds: info.seconds, at: Date.now() })
      return say(`Saved as ${target.rel}: ${clock(info.seconds)} of speech (voice ${voice})`)
    }

    if (name === 'generate_music') {
      const prompt = str(args.prompt)
      if (!prompt) return fail('prompt is required: describe the music')
      if (prompt.length > MAX_PROMPT) return fail(`The description is ${prompt.length} characters; the limit is ${MAX_PROMPT}`)
      const key = gatewayKey()
      if (!key) return fail('Music is not available: the gateway key is not set on the server.')
      const seconds = typeof args.seconds === 'number' && Number.isFinite(args.seconds) ? Math.min(MAX_MUSIC_SECONDS, Math.max(5, Math.round(args.seconds))) : undefined
      const target = await claim(ROOT, AUDIO_DIR, stemFrom(args.file_name, 'music'), 'mp3')
      await fill(target, (tmp) => generateMusic(GATEWAY_URL, key, MUSIC_MODEL, prompt, seconds, tmp, extra.signal))
      const info = await probe(target.abs)
      await record(ROOT, { path: target.rel, how: 'music', prompt, seconds: info.seconds, at: Date.now() })
      const short = seconds && info.seconds < seconds - 1 ? ` The track came out shorter than the ${seconds} s asked for.` : ''
      return say(`Saved as ${target.rel}: ${clock(info.seconds)} of music.${short} Use listen to check it, or pass it to assemble_video as music.`)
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

    if (name === 'listen') {
      const path = str(args.path)
      if (!path) return fail('path is required')
      const key = gatewayKey()
      if (!key) return fail('Listening is not available: the gateway key is not set on the server.')
      const abs = await resolveInside(ROOT, path)
      const info = await probe(abs)
      if (!info.hasAudio) return say(`${path} has no sound (${clock(info.seconds)} long).`)
      const heard = await transcribe(GATEWAY_URL, key, TRANSCRIBE_MODEL, abs, extra.signal)
      if (!heard.length) return say(`${path}: ${clock(info.seconds)} long, with sound but no speech heard (music or ambient sound only).`)
      // a new line at each pause, so a gap or a line that was cut off is visible
      const lines: string[] = []
      let current: string[] = []
      let startedAt = heard[0]!.start
      heard.forEach((w, i) => {
        const prev = heard[i - 1]
        if (prev && w.start - prev.end > 0.6) {
          lines.push(`${startedAt.toFixed(1)}s  ${current.join(' ')}`)
          current = []
          startedAt = w.start
        }
        current.push(w.word)
      })
      lines.push(`${startedAt.toFixed(1)}s  ${current.join(' ')}`)
      return say(`${path}: ${clock(info.seconds)} long; speech ends at ${heard[heard.length - 1]!.end.toFixed(1)}s.\n${lines.join('\n').slice(0, 6000)}`)
    }

    if (name === 'add_captions') {
      const path = str(args.video)
      if (!path) return fail('video is required')
      const key = gatewayKey()
      if (!key) return fail('Captions are not available: the gateway key is not set on the server.')
      const abs = await resolveInside(ROOT, path)
      const info = await probe(abs)
      if (!info.hasVideo) return fail(`${path} has no picture`)
      if (!info.hasAudio) return fail(`${path} has no sound, so there is nothing to time captions to`)
      const heard = await transcribe(GATEWAY_URL, key, TRANSCRIBE_MODEL, abs, extra.signal)
      if (!heard.length) return fail(`No speech was heard in ${path}. If the voice is very quiet under music or clip sound, assemble it again with clip_sound "quiet" or "mute".`)
      const script = str(args.script)
      const captions = chunkCaptions(script ? alignScript(script, heard) : heard).slice(0, MAX_CAPTIONS)
      const position: CaptionPosition = ['lower', 'center', 'upper'].includes(str(args.position)) ? (str(args.position) as CaptionPosition) : 'lower'
      const target = await claim(ROOT, VIDEO_DIR, stemFrom(args.file_name, 'captioned'), 'mp4')
      await fill(target, (tmp) => burnCaptions({ video: abs, info, captions, position, out: tmp, signal: extra.signal }))
      const after = await probe(target.abs)
      await record(ROOT, {
        path: target.rel,
        how: 'captioned',
        prompt: `${captions.length} captions${script ? ' from the script' : ' from what was heard'}`,
        sources: [path],
        seconds: after.seconds,
        at: Date.now(),
      })
      const scriptWords = script.split(/\s+/).filter(Boolean).length
      let note = `Saved as ${target.rel}: ${captions.length} captions over ${clock(after.seconds)}, speech from ${clock(heard[0]!.start)} to ${clock(heard[heard.length - 1]!.end)}.`
      // a script far from what was heard means the timing was stretched over the wrong words
      if (script && Math.abs(scriptWords - heard.length) > Math.max(3, heard.length * 0.2))
        note += ` The script has ${scriptWords} words but ${heard.length} were heard, so the captions may drift from the voice: check that the script is what was recorded.`
      if (!script) note += ` Heard: "${heard.map((w) => w.word).join(' ').slice(0, 600)}". Check names and spelling; pass the script to correct them.`
      return withFrames(note, target.abs, after, 6)
    }

    return fail(`Unknown tool: ${name}`)
  } catch (err) {
    return fail((err as Error).message || 'The request failed')
  }
})

await server.connect(new StdioServerTransport())
