/**
 * How the open preview follows a file the assistant is editing. Every edit changes the file, and a fresh
 * preview renders every page of it again, so the panel is refreshed at most once per interval while the turn
 * runs, and once more when the turn ends.
 */
export const PREVIEW_REFRESH_MS = 25_000

/** How long to wait before the next refresh, given when the preview was last loaded. 0 means now. */
export function refreshDelay(now: number, lastLoadedAt: number, every = PREVIEW_REFRESH_MS): number {
  return Math.max(0, Math.min(every, lastLoadedAt + every - now))
}

/** The newest version of a file the chat knows about: its modified time on the latest reply that lists it. */
export function latestMtime(
  messages: ReadonlyArray<{ files?: ReadonlyArray<{ path: string; mtime: number }> }>,
  path: string,
): number | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const hit = messages[i]!.files?.find((f) => f.path === path)
    if (hit) return hit.mtime
  }
  return undefined
}
