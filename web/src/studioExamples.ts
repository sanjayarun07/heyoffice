/** The media studio's gallery: things HeyOffice made, each with the request that made it. */

export type ExampleKind = 'video' | 'image' | 'audio'

export interface Example {
  id: string
  kind: ExampleKind
  title: string
  /** one line under the title */
  about: string
  /** the request, ready to edit and send */
  prompt: string
  /** what the person will want to replace with their own */
  swap: string
  /** files under /studio/; `poster` is the still shown for a video */
  src: string
  poster?: string
  /** more pictures of the same set */
  more?: string[]
  /** shown on the card: clip length */
  length?: string
  /** tool groups the request needs switched on */
  needs: string[]
}

export const EXAMPLES: Example[] = [
  {
    id: 'creator-ad',
    kind: 'video',
    title: 'Creator-style product ad',
    about: 'A person on camera, your product, captions',
    prompt:
      'Make a 20-second vertical creator-style ad for a vitamin C serum called Luma: 15% vitamin C, lightweight, $24 at lumaskin.example. A woman in her thirties films herself in her bathroom, holds the bottle up, says why she likes it and ends with where to buy it. Add captions.',
    swap: 'the product, its facts and price, who is on camera and where',
    src: 'creator-ad.mp4',
    poster: 'creator-ad.jpg',
    length: '0:22',
    needs: ['images', 'media'],
  },
  {
    id: 'kettle-ad',
    kind: 'video',
    title: 'Narrated product spot',
    about: 'Scenes joined under one voiceover',
    prompt:
      'Make a 10-second landscape ad for a small-batch coffee brand called Ember: a steaming mug on a wooden table by a window at sunrise, then a slow pour, with a warm voiceover: "Mornings are better with Ember."',
    swap: 'the brand, the scenes and the voiceover line',
    src: 'kettle-ad.mp4',
    poster: 'kettle-ad.jpg',
    length: '0:10',
    needs: ['images', 'media'],
  },
  {
    id: 'ocean',
    kind: 'video',
    title: 'Background clip',
    about: 'One short vertical clip from a description',
    prompt:
      'Make a 5-second vertical clip of calm waves rolling onto a beach at sunset, the sun low on the horizon, slow and steady camera.',
    swap: 'the scene, the time of day and the shape',
    src: 'ocean.mp4',
    poster: 'ocean.jpg',
    length: '0:05',
    needs: ['media'],
  },
  {
    id: 'serum',
    kind: 'image',
    title: 'Product photo',
    about: 'A clean studio shot with your label',
    prompt:
      'Create a square studio product photo of an amber glass dropper bottle with a cream label that reads "LUMA Vitamin C Serum", on a plain white background with a soft shadow.',
    swap: 'the product, the label text and the background',
    src: 'serum.jpg',
    needs: ['images'],
  },
  {
    id: 'bakery',
    kind: 'image',
    title: 'Social post set',
    about: 'Three matching posts in one style',
    prompt:
      'Create three square social images for a bakery opening on 5 March: one with the date, one of the bread counter, one of the shop front. Same colours and style in all three.',
    swap: 'the business, the date and what each post shows',
    src: 'bakery-date.jpg',
    more: ['bakery-counter.jpg', 'bakery-shop.jpg'],
    needs: ['images'],
  },
  {
    id: 'sneaker',
    kind: 'image',
    title: 'Campaign key visual',
    about: 'A product floating on a bold colour',
    prompt:
      'Create a square studio photo of a white running shoe with a coral sole floating at a slight angle against a solid teal backdrop, soft shadow beneath, crisp commercial lighting, no logos or text.',
    swap: 'the product and the backdrop colour',
    src: 'sneaker.jpg',
    needs: ['images'],
  },
  {
    id: 'breakfast',
    kind: 'image',
    title: 'Menu photo',
    about: 'An overhead food shot in natural light',
    prompt:
      'Create a landscape overhead photo of a cafe breakfast on a pale wooden table: avocado toast, a flat white, a bowl of berries and yoghurt, a linen napkin, soft morning window light.',
    swap: 'the dishes and the table',
    src: 'breakfast.jpg',
    needs: ['images'],
  },
  {
    id: 'livingroom',
    kind: 'image',
    title: 'Catalogue interior',
    about: 'A styled room for furniture or decor',
    prompt:
      'Create a landscape interior photo of a calm Scandinavian living room for a furniture catalogue: an oatmeal linen sofa, an oak coffee table, an olive tree in a clay pot, sheer curtains, late afternoon light, no people.',
    swap: 'the room, the furniture and the mood',
    src: 'livingroom.jpg',
    needs: ['images'],
  },
  {
    id: 'fintech',
    kind: 'image',
    title: 'Landing page illustration',
    about: 'Flat vector art in your palette',
    prompt:
      'Create a landscape flat vector illustration for a finance app landing page: a person at a desk reviewing a rising chart on a large screen, with plants, coins and a calendar around them, in navy, mint and warm yellow, no text.',
    swap: 'the subject and the three colours',
    src: 'fintech.jpg',
    needs: ['images'],
  },
  {
    id: 'headshot',
    kind: 'image',
    title: 'Editorial portrait',
    about: 'A made-up person for a mock-up or persona',
    prompt:
      'Create a portrait photo of a woman in her forties, a company founder, in a charcoal blazer, standing in a bright modern office with soft daylight, looking at the camera, relaxed and confident.',
    swap: 'who the person is, what they wear and where they are',
    src: 'headshot.jpg',
    needs: ['images'],
  },
  {
    id: 'voiceover',
    kind: 'audio',
    title: 'Voiceover',
    about: 'A script read aloud, ready for a video',
    prompt:
      'Record a warm voiceover of this script: "Mornings are better with Ember. Small-batch coffee, roasted on Mondays and at your door by Friday. Try your first bag today."',
    swap: 'the script, and ask for a different voice if you like',
    src: 'voiceover.mp3',
    length: '0:08',
    needs: ['media'],
  },
]

export const KINDS: Array<{ id: ExampleKind | 'all'; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'video', label: 'Video' },
  { id: 'image', label: 'Images' },
  { id: 'audio', label: 'Audio' },
]

/** The examples whose tool groups this server has, of one kind or all. */
export function examplesFor(kind: ExampleKind | 'all', servers: string[]): Example[] {
  return EXAMPLES.filter((e) => (kind === 'all' || e.kind === kind) && e.needs.every((n) => servers.includes(n)))
}

/** What the message box is set up for on the studio page; each mode switches on the tool groups it needs. */
export type StudioMode = 'general' | 'video' | 'image' | 'audio'
export const MODES: Array<{ id: StudioMode; label: string; needs: string[] }> = [
  { id: 'general', label: 'General', needs: [] },
  { id: 'video', label: 'Video', needs: ['images', 'media'] },
  { id: 'image', label: 'Image', needs: ['images'] },
  { id: 'audio', label: 'Audio', needs: ['media'] },
]

/** The row of starting points above the gallery: an example under a shorter name. */
export const QUICK_STARTS: Array<{ label: string; example: string }> = [
  { label: 'Product ad', example: 'kettle-ad' },
  { label: 'UGC video', example: 'creator-ad' },
  { label: 'Cinematic clip', example: 'ocean' },
  { label: 'Product photo', example: 'serum' },
  { label: 'Social posts', example: 'bakery' },
]

/** The steps HeyOffice goes through to make an example, shown before the person commits to it. */
export function stepsFor(example: Example): string[] {
  if (example.kind === 'audio') return ['Write the script from your request', 'Record it in the voice you choose', 'Listen back and fix any line that reads wrong']
  if (example.kind === 'image')
    return example.more
      ? ['Settle one look: colours, type and style', 'Create each picture in that look', 'Check them side by side', 'Change any one by asking']
      : ['Create the picture from your description', 'Check it against the request', 'Change details by asking; each version is kept']
  return example.needs.includes('images')
    ? ['Plan the shots and show the price', 'Make a still for each shot', 'Make draft clips and check them', 'Finish the clips you keep at 1080p', 'Join them with voiceover and captions']
    : ['Make a draft clip from the description', 'Check the frames', 'Finish it at 1080p']
}
