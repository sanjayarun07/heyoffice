/**
 * Burned-in captions: word timings become short on-screen phrases, each drawn as
 * a transparent picture and laid over the video for the moment it is spoken.
 * Drawn here and not by ffmpeg's text filters, which many ffmpeg builds leave out.
 */

export interface Word {
  word: string
  start: number
  end: number
}

export interface Caption {
  text: string
  start: number
  end: number
}

export type CaptionPosition = 'lower' | 'center' | 'upper'

const clean = (text: string): string[] => text.replace(/\s+/g, ' ').trim().split(' ').filter(Boolean)

/**
 * The words of the script, timed by what was heard. Speech recognition gets the timing right and the
 * spelling of a brand name wrong, so the script supplies the words and the recording supplies the times:
 * the script's nth word takes the time of the heard word at the same relative place.
 */
export function alignScript(script: string, heard: Word[]): Word[] {
  const words = clean(script)
  if (!words.length || !heard.length) return heard
  return words.map((word, i) => {
    const at = words.length === 1 ? 0 : Math.round((i * (heard.length - 1)) / (words.length - 1))
    const h = heard[at]!
    return { word, start: h.start, end: h.end }
  })
}

/**
 * Groups words into phrases short enough to read at a glance: a phrase ends at a full stop, comma or
 * question mark, at a pause, or when it is as long as the frame allows. Each stays up until the next
 * begins, so the text does not flicker between words.
 */
export function chunkCaptions(words: Word[], maxChars = 18, maxWords = 3): Caption[] {
  const out: Caption[] = []
  let current: Word[] = []
  const flush = (): void => {
    if (!current.length) return
    out.push({
      text: current.map((w) => w.word).join(' '),
      start: current[0]!.start,
      end: current[current.length - 1]!.end,
    })
    current = []
  }
  for (const w of words) {
    const text = w.word.trim()
    if (!text) continue
    const length = current.reduce((n, c) => n + c.word.length + 1, 0) + text.length
    const pause = current.length ? w.start - current[current.length - 1]!.end : 0
    const closes = /[.!?,;:…]["')\]]?$/.test(text)
    if (current.length && (length > maxChars || current.length >= maxWords || pause > 0.45)) {
      // A phrase's last word is not left on screen alone ("right with Morning" / "Kettle."): the word before it
      // moves down to keep it company, when that still fits and no pause separates them.
      const mate = current[current.length - 1]!
      if (closes && current.length >= 2 && pause <= 0.45 && mate.word.length + 1 + text.length <= maxChars) {
        current.pop()
        flush()
        current.push(mate)
      } else flush()
    }
    current.push({ ...w, word: text })
    if (closes) flush()
  }
  flush()
  for (let i = 0; i < out.length; i++) {
    const c = out[i]!
    const next = out[i + 1]
    c.start = Math.max(0, c.start)
    // held to the next phrase across a short gap; across a real pause it leaves the screen
    c.end = next && next.start - c.end < 0.6 ? next.start : c.end + 0.25
    if (c.end - c.start < 0.2) c.end = c.start + 0.2
    // trailing commas and full stops read as clutter at this size; question and exclamation marks carry meaning
    c.text = c.text.replace(/[.,;:]+$/, '')
  }
  return out.filter((c) => c.text)
}

const escapeXml = (s: string): string =>
  s.replace(/[<>&"']/g, (ch) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[ch]!)

/** Size of the caption strip for a frame, and where it sits. */
export function captionLayout(width: number, height: number, position: CaptionPosition): { stripHeight: number; y: number; fontSize: number } {
  // sized from the shorter side, so a phone-shaped and a wide video get text of the same visual weight
  const fontSize = Math.round(Math.min(width, height) * 0.085)
  const stripHeight = Math.round(fontSize * 1.9) + (Math.round(fontSize * 1.9) % 2)
  // "lower" stays clear of the buttons and captions that social apps draw over the bottom fifth
  const centre = position === 'upper' ? 0.2 : position === 'center' ? 0.5 : 0.72
  const y = Math.round(height * centre - stripHeight / 2)
  return { stripHeight, y: Math.max(0, Math.min(height - stripHeight, y)), fontSize }
}

/** One phrase as an SVG strip the width of the video: bold white letters with a dark outline, readable over any picture. */
export function captionSvg(text: string, width: number, layout: { stripHeight: number; fontSize: number }): string {
  // a bold sans letter is about 0.6 of its size wide: shrink the rare phrase that would not fit
  const estimated = text.length * layout.fontSize * 0.6
  const size = estimated > width * 0.9 ? Math.max(18, Math.floor((width * 0.9) / (text.length * 0.6))) : layout.fontSize
  const stroke = Math.max(4, Math.round(size * 0.16))
  const y = Math.round(layout.stripHeight / 2 + size * 0.35)
  const common = `x="${width / 2}" y="${y}" text-anchor="middle" font-family="Arial Black, Arial, Helvetica Neue, Liberation Sans, DejaVu Sans, sans-serif" font-weight="800" font-size="${size}"`
  const body = escapeXml(text)
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${layout.stripHeight}">` +
    `<text ${common} fill="none" stroke="#000000" stroke-opacity="0.9" stroke-width="${stroke}" stroke-linejoin="round">${body}</text>` +
    `<text ${common} fill="#ffffff">${body}</text>` +
    `</svg>`
  )
}

/** The ffmpeg arguments that lay each caption picture over the video for its time span; the sound is copied as it is. */
export function captionArgs(video: string, pictures: string[], captions: Caption[], y: number, out: string): string[] {
  const args = ['-v', 'error', '-y', '-i', video]
  for (const p of pictures) args.push('-i', p)
  const parts: string[] = []
  let last = '0:v'
  captions.forEach((c, i) => {
    const next = i === captions.length - 1 ? 'vout' : `c${i}`
    parts.push(`[${last}][${i + 1}:v]overlay=0:${y}:enable='between(t,${c.start.toFixed(3)},${c.end.toFixed(3)})'[${next}]`)
    last = next
  })
  args.push(
    '-filter_complex', parts.join(';'),
    '-map', '[vout]', '-map', '0:a?',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p',
    '-c:a', 'copy',
    '-movflags', '+faststart', '-f', 'mp4', out,
  )
  return args
}
