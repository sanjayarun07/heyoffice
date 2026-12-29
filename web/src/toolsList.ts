/** The Tools page: one-step picture jobs. Each is a ready-made request run on the person's own picture. */

export interface ToolInput {
  /** what this picture is, e.g. "Your product" */
  label: string
}

export interface ToolField {
  label: string
  placeholder: string
  /** used when the person leaves the field empty */
  fallback: string
}

export interface Tool {
  id: string
  group: 'Marketing' | 'Image' | 'Camera and light'
  title: string
  tagline: string
  /** pictures for the card, as paths the site serves */
  before: string
  after: string
  inputs: ToolInput[]
  field?: ToolField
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

/** tool group every tool here needs switched on */
export const TOOLS_NEED = 'images'

/** The request for a tool, with the field's text or its fallback when left empty. */
export function requestFor(tool: Tool, value: string): string {
  const v = value.replace(/\s+/g, ' ').trim().replace(/[.]+$/, '')
  return tool.prompt(v || tool.field?.fallback || '')
}
