/** The Tools page: one-step picture jobs. Each is a ready-made request run on the person's own picture. */

export interface ToolInput {
  /** what this file is, e.g. "Your product" */
  label: string
  /** a video clip instead of a picture */
  video?: boolean
}

export interface ToolField {
  label: string
  placeholder: string
  /** used when the person leaves the field empty */
  fallback: string
}

export interface Tool {
  id: string
  group: 'Marketing' | 'Image' | 'Video' | 'Camera and light'
  title: string
  tagline: string
  /** pictures for the card, as paths the site serves */
  before: string
  /** absent for a tool whose result is a video: the card then shows one picture */
  after?: string
  /** tool groups to switch on besides images */
  needs?: string[]
  /** the field must be filled in, e.g. the words to say */
  required?: boolean
  inputs: ToolInput[]
  field?: ToolField
  /** opens the brush screen instead of the usual form */
  brush?: boolean
  /** done by a slower single-purpose model: about a minute, not seconds */
  slow?: boolean
  /** the request sent with the pictures; `value` is the field's text */
  prompt: (value: string) => string
}

const keep = 'Save the result as a new image and show it to me; a sentence on what you did is enough.'

export const TOOLS: Tool[] = [
  {
    id: 'product-shot',
    group: 'Marketing',
    title: 'Product shot',
    tagline: 'A studio photo from a plain product picture',
    before: '/studio/serum.jpg',
    after: '/tools/product-shot.jpg',
    inputs: [{ label: 'Your product' }],
    field: {
      label: 'Setting',
      placeholder: 'e.g. on pale marble with eucalyptus, soft daylight',
      fallback: 'on a clean surface that suits the product, with soft daylight and a shallow depth of field',
    },
    prompt: (v) =>
      `Make a studio product photo of the product in the attached picture. Keep the product, its label and its proportions exactly as they are. Setting: ${v}. ${keep}`,
  },
  {
    id: 'product-replace',
    group: 'Marketing',
    title: 'Product in a scene',
    tagline: 'Your product placed into another photo',
    before: '/studio/breakfast.jpg',
    after: '/tools/product-replace.jpg',
    inputs: [{ label: 'Your product' }, { label: 'The scene' }],
    prompt: () =>
      `Two pictures are attached: the first is a product, the second is a scene. Put the product into the scene as if it was photographed there. Keep the product and its label exactly as they are, and match the scene's light, shadows and perspective. ${keep}`,
  },
  {
    id: 'try-on',
    group: 'Marketing',
    title: 'Try on',
    tagline: 'A person wearing a garment from another photo',
    before: '/studio/headshot.jpg',
    after: '/tools/try-on.jpg',
    inputs: [{ label: 'The person' }, { label: 'The garment' }],
    slow: true,
    prompt: () =>
      `Two pictures are attached: the first is a person, the second is a garment. Show the person wearing the garment (the try_on method), keeping the person, pose and background the same. ${keep}`,
  },
  {
    id: 'remove-background',
    group: 'Image',
    title: 'Remove background',
    tagline: 'The subject alone, on a transparent background',
    before: '/studio/sneaker.jpg',
    after: '/tools/remove-background.jpg',
    inputs: [{ label: 'Your picture' }],
    slow: true,
    prompt: () =>
      `Cut out the subject of the attached picture so it stands on a transparent background (the cutout method). ${keep}`,
  },
  {
    id: 'upscale',
    group: 'Image',
    title: 'Upscale',
    tagline: 'Four times the resolution, same picture',
    before: '/tools/upscale-before.jpg',
    after: '/tools/upscale.jpg',
    inputs: [{ label: 'Your picture' }],
    slow: true,
    prompt: () => `Upscale the attached picture to a higher resolution without changing anything in it (the upscale method). ${keep}`,
  },
  {
    id: 'multi-size',
    group: 'Image',
    title: 'New shape',
    tagline: 'Refit a picture for another screen',
    before: '/studio/breakfast.jpg',
    after: '/tools/multi-size.jpg',
    inputs: [{ label: 'Your picture' }],
    field: {
      label: 'Shape',
      placeholder: 'e.g. tall for a phone story, wide for a banner, square',
      fallback: 'tall portrait for a phone screen',
    },
    prompt: (v) =>
      `Recompose the attached picture in a new shape: ${v}. Keep the subject and style the same and extend the scene naturally to fill the new shape; do not stretch or crop the main subject. ${keep}`,
  },
  {
    id: 'translate',
    group: 'Image',
    title: 'Translate the text',
    tagline: 'Same design, another language',
    before: '/studio/bakery-date.jpg',
    after: '/tools/translate.jpg',
    inputs: [{ label: 'Your design' }],
    field: { label: 'Language', placeholder: 'e.g. Spanish', fallback: 'Spanish' },
    prompt: (v) =>
      `Translate all the text in the attached image into ${v}. Keep the design, layout, fonts and colours exactly the same; change only the words. ${keep}`,
  },
  {
    id: 'makeover',
    group: 'Image',
    title: 'Makeover',
    tagline: 'New clothes or hair, same person',
    before: '/studio/headshot.jpg',
    after: '/tools/makeover.jpg',
    inputs: [{ label: 'A portrait' }],
    field: {
      label: 'New look',
      placeholder: 'e.g. a cream knitted jumper, hair tied back',
      fallback: 'a smart casual outfit in neutral colours',
    },
    prompt: (v) =>
      `Give the person in the attached picture a new look: ${v}. Keep the same person, face, expression, pose and background. ${keep}`,
  },
  {
    id: 'relight',
    group: 'Camera and light',
    title: 'Relight',
    tagline: 'Change the light, keep the scene',
    before: '/studio/livingroom.jpg',
    after: '/tools/relight.jpg',
    inputs: [{ label: 'Your picture' }],
    field: {
      label: 'Light',
      placeholder: 'e.g. evening, a warm lamp and candles, dusk outside',
      fallback: 'golden hour, warm low sunlight from the side',
    },
    prompt: (v) =>
      `Relight the attached picture: ${v}. Keep everything in the picture exactly where it is; change only the light. ${keep}`,
  },
  {
    id: 'multi-angle',
    group: 'Camera and light',
    title: 'Another angle',
    tagline: 'The same subject from a new viewpoint',
    before: '/studio/sneaker.jpg',
    after: '/tools/multi-angle.jpg',
    inputs: [{ label: 'Your picture' }],
    field: {
      label: 'Angle',
      placeholder: 'e.g. from behind at three-quarters, from above, low and close',
      fallback: 'from the opposite side at a three-quarter angle',
    },
    prompt: (v) =>
      `Show the subject of the attached picture from a different camera angle: ${v}. Keep the subject, its colours and details, the background and the lighting the same. ${keep}`,
  },
]

const clip = 'Show me the result; a sentence on what you did is enough. Do not ask me anything first and do not write a plan: this is a one-step job.'

TOOLS.push(
  {
    id: 'image-edit',
    group: 'Image',
    title: 'Edit with words',
    tagline: 'Describe a change and get the picture back with it',
    before: '/studio/livingroom.jpg',
    inputs: [{ label: 'Your picture' }],
    field: { label: 'The change', placeholder: 'e.g. make the sofa dark green', fallback: 'improve the light and colour so it looks professionally shot' },
    prompt: (v) => `Change the attached picture: ${v}. Keep everything else exactly as it is. ${keep}`,
  },
  {
    id: 'brush',
    group: 'Image',
    title: 'Brush edit',
    tagline: 'Paint over one part and change only that part',
    before: '/studio/brush-before.jpg',
    after: '/studio/brush-after.jpg',
    brush: true,
    inputs: [{ label: 'Your picture' }],
    prompt: () => '',
  },
  {
    id: 'erase',
    group: 'Image',
    title: 'Erase',
    tagline: 'Take something out and fill in what was behind it',
    before: '/studio/breakfast.jpg',
    inputs: [{ label: 'Your picture' }],
    field: { label: 'What to remove', placeholder: 'e.g. the cup on the left', fallback: 'any text, logos and watermarks' },
    prompt: (v) => `Remove this from the attached picture: ${v}. Fill the space with what would naturally be behind it and keep everything else the same. ${keep}`,
  },
  {
    id: 'borrow-look',
    group: 'Image',
    title: 'Borrow a look',
    tagline: 'Your subject in the style of another picture',
    before: '/studio/sneaker.jpg',
    after: '/studio/fintech.jpg',
    inputs: [{ label: 'Your subject' }, { label: 'The look' }],
    prompt: () =>
      `Two pictures are attached: the first is my subject, the second has the look I want. Make a new picture of my subject in the second picture's style: its colours, light, composition and mood. Keep my subject itself recognisably the same. ${keep}`,
  },
  {
    id: 'animate',
    group: 'Video',
    title: 'Animate a picture',
    tagline: 'A short clip that starts from your picture',
    before: '/studio/ocean.jpg',
    needs: ['media'],
    slow: true,
    inputs: [{ label: 'Your picture' }],
    field: { label: 'What moves', placeholder: 'e.g. slow push-in, steam rising', fallback: 'gentle natural motion in the scene and a slow push-in' },
    prompt: (v) => `Make a 5-second clip that starts from the attached picture, in its shape: ${v}. If the picture shows a real person, use the presenter model. ${clip}`,
  },
  {
    id: 'talking-photo',
    group: 'Video',
    title: 'Talking photo',
    tagline: 'A portrait that says your words',
    before: '/studio/headshot.jpg',
    needs: ['media'],
    slow: true,
    required: true,
    inputs: [{ label: 'A portrait' }],
    field: { label: 'The words', placeholder: 'What they should say, up to about 100 words', fallback: '' },
    prompt: (v) => `Record these words as a voiceover with the premium quality, in a voice that suits the person in the attached portrait, then make the portrait say it with talking_photo: "${v}". ${clip}`,
  },
  {
    id: 'change-clip',
    group: 'Video',
    title: 'Change a clip',
    tagline: 'Redo one thing in a clip and keep the rest',
    before: '/studio/kettle-ad.jpg',
    needs: ['media'],
    slow: true,
    required: true,
    inputs: [{ label: 'Your clip', video: true }],
    field: { label: 'The change', placeholder: 'e.g. make the mug deep blue', fallback: '' },
    prompt: (v) => `Edit the attached clip with edit_video: ${v}. Keep everything else the same. ${clip}`,
  },
  {
    id: 'extend-clip',
    group: 'Video',
    title: 'Extend a clip',
    tagline: 'Carry the shot on from its last frame',
    before: '/studio/ocean.jpg',
    needs: ['media'],
    slow: true,
    inputs: [{ label: 'Your clip', video: true }],
    field: { label: 'What happens next', placeholder: 'e.g. the camera rises over the water', fallback: 'the shot carries on naturally in the same direction' },
    prompt: (v) => `Make a 5-second clip that continues from the attached clip (continue_from): ${v}. Then join the two into one video. ${clip}`,
  },
  {
    id: 'reframe-clip',
    group: 'Video',
    title: 'Reframe a clip',
    tagline: 'Landscape to phone, or back, without black bars',
    before: '/studio/creator-ad.jpg',
    needs: ['media'],
    inputs: [{ label: 'Your clip', video: true }],
    field: { label: 'New shape', placeholder: 'portrait, square or landscape', fallback: 'portrait' },
    prompt: (v) => `Reframe the attached clip with reframe_video to this shape: ${v}. Look at the frames it returns; if the subject is cut off or off-centre, do it again with position set to where the subject is. ${clip}`,
  },
  {
    id: 'sharpen-clip',
    group: 'Video',
    title: 'Sharpen a clip',
    tagline: 'The same clip at 1080p',
    before: '/studio/creator-ad.jpg',
    needs: ['media'],
    slow: true,
    inputs: [{ label: 'Your clip', video: true }],
    prompt: () => `Finish the attached clip at 1080p with finish_video. ${clip}`,
  },
)

/** tool group every tool here needs switched on */
export const TOOLS_NEED = 'images'

/** The request for a tool, with the field's text or its fallback when left empty. */
export function requestFor(tool: Tool, value: string): string {
  const v = value.replace(/\s+/g, ' ').trim().replace(/[.]+$/, '')
  return tool.prompt(v || tool.field?.fallback || '')
}
