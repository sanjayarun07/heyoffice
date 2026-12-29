import { AudioLines } from 'lucide-react'
import type { WorkspaceItem } from './api'

/** A small picture of a piece: the image, a frame of the clip, or a wave for a sound. */
export function Thumb({ item, src }: { item: WorkspaceItem; src: string }) {
  if (item.kind === 'image') return <img src={src} alt="" loading="lazy" decoding="async" draggable={false} />
  // #t asks the browser for a frame from past the middle: the first frames of a clip are often dark, or an empty title card
  if (item.kind === 'video') return <video src={`${src}#t=${item.seconds ? (item.seconds * 0.6).toFixed(1) : '0.1'}`} muted playsInline preload="metadata" tabIndex={-1} />
  return (
    <span className="ws-wave" aria-hidden="true">
      <AudioLines size={28} />
    </span>
  )
}
