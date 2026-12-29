import { LayoutGrid, Menu, PanelLeftOpen, SquarePen } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  baseName,
  MAX_TAGS,
  api,
  isPicture,
  listen,
  type AppConfig,
  type ConversationSummary,
  type FileRef,
  type PublicUser,
  type StreamEvent,
  type UiMessage,
} from './api'
import { Composer } from './Composer'
import { EmptyState, Hero } from './EmptyState'
import { MessageList } from './Messages'
import { PreviewPanel } from './PreviewPanel'
import { Workspace } from './Workspace'
import { latestMtime, refreshDelay } from './previewFollow'
import { Sidebar } from './Sidebar'
import { Studio, StudioHero } from './Studio'
import { MODES, type Example, type StudioMode } from './studioExamples'
import { Tools } from './Tools'
import { BrushEditor } from './BrushEditor'
import { brushRequest } from './brushLib'
import { TOOLS_NEED } from './toolsList'

export interface PreviewTarget {
  path: string
  mtime: number
}

function idFromHash(): string | null {
  const m = /^#\/c\/([0-9a-f-]{36})$/.exec(window.location.hash)
  return m ? m[1]! : null
}

type Page = 'studio' | 'tools' | null
/** a page that is not a conversation, from the address */
const pageFromHash = (): Page =>
  window.location.hash === '#/studio' ? 'studio' : window.location.hash === '#/tools' ? 'tools' : null

/** one array for "no tools", so the empty state is not redrawn with a new one on every render */
const NO_TOOLS: string[] = []

export function App({ user, onSignOut }: { user: PublicUser; onSignOut: () => void }) {
  const [config, setConfig] = useState<AppConfig | null>(null)
  const [conversations, setConversations] = useState<ConversationSummary[]>([])
  const [activeId, setActiveId] = useState<string | null>(idFromHash)
  const [page, setPage] = useState<Page>(pageFromHash)
  /** an example's request on its way into the message box */
  const [draft, setDraft] = useState<{ text: string; n: number } | null>(null)
  const [messages, setMessages] = useState<UiMessage[]>([])
  const [running, setRunning] = useState(false)
  const [loading, setLoading] = useState(false)
  const [model, setModel] = useState('')
  const [tools, setTools] = useState<string[]>([])
  /** mature content for this chat; only an allowed account is ever shown the switch */
  const [mature, setMature] = useState(false)
  const [preview, setPreview] = useState<PreviewTarget | null>(null)
  // the board, timeline and assets of the open chat; it shares the right-hand side with the preview
  const [workspace, setWorkspace] = useState(false)
  // The open preview follows the file being edited, but not edit by edit: see previewFollow.ts
  const previewRef = useRef(preview)
  previewRef.current = preview
  const messagesRef = useRef(messages)
  messagesRef.current = messages
  /** when the open preview was last loaded or refreshed */
  const previewAt = useRef(0)
  /** the newest version seen of the open file, waiting for its refresh */
  const previewWant = useRef<PreviewTarget | null>(null)
  const previewTimer = useRef<number | null>(null)
  const refreshPreview = useCallback(() => {
    previewTimer.current = null
    const want = previewWant.current
    previewWant.current = null
    if (!want) return
    previewAt.current = Date.now()
    setPreview((p) => (p && p.path === want.path && p.mtime !== want.mtime ? want : p))
  }, [])
  const dropPreviewRefresh = useCallback(() => {
    if (previewTimer.current) window.clearTimeout(previewTimer.current)
    previewTimer.current = null
    previewWant.current = null
  }, [])
  useEffect(() => dropPreviewRefresh, [dropPreviewRefresh])
  // the turn is over: the preview shows the finished file, whatever was still waiting
  const wasRunning = useRef(false)
  useEffect(() => {
    if (wasRunning.current && !running) {
      dropPreviewRefresh()
      previewAt.current = Date.now()
      setPreview((p) => {
        const mtime = p ? latestMtime(messagesRef.current, p.path) : undefined
        return p && mtime !== undefined && mtime !== p.mtime ? { path: p.path, mtime } : p
      })
    }
    wasRunning.current = running
  }, [running, dropPreviewRefresh])
  const [sidebarOpen, setSidebarOpen] = useState(false)
  /** on a wide screen the left menu can be put away; remembered on this device */
  const [menuHidden, setMenuHidden] = useState(() => {
    try {
      return localStorage.getItem('heyoffice.menuHidden') === '1'
    } catch {
      // storage switched off in this browser: the menu simply starts open
      return false
    }
  })
  const hideMenu = useCallback((hidden: boolean) => {
    setMenuHidden(hidden)
    try {
      localStorage.setItem('heyoffice.menuHidden', hidden ? '1' : '0')
    } catch {
      // not remembered, still works for this visit
    }
  }, [])
  const collapseMenu = useCallback(() => hideMenu(true), [hideMenu])
  const [banner, setBanner] = useState<string | null>(null)
  /** changes when the person moves to another conversation, not when a draft becomes one: the composer keeps its attachments */
  const [composerKey, setComposerKey] = useState(0)
  /** files of this chat the person is pointing at in the message being written */
  const [tags, setTags] = useState<FileRef[]>([])

  const activeRef = useRef(activeId)
  activeRef.current = activeId
  const detachRef = useRef<(() => void) | null>(null)
  const streamingId = useRef<string | null>(null)
  const pendingText = useRef('')
  const frame = useRef(0)
  /** a conversation this tab just created and is already showing: no reload needed when it becomes active */
  const adopted = useRef<string | null>(null)
  /** the chat whose stored model and tools are already in the pickers: a later reload must not undo a choice made since */
  const settingsFor = useRef<string | null>(null)
  /** counts loads and sends, so a reload that was asked for before a newer one cannot overwrite it */
  const loadSeq = useRef(0)
  const creating = useRef<Promise<string> | null>(null)
  const sendingRef = useRef(false)
  const looking = useRef(false)
  /** length of the reply being streamed, to pace how often it is redrawn */
  const streamedLen = useRef(0)

  const refreshList = useCallback(async () => {
    try {
      setConversations((await api.list()).conversations)
    } catch (err) {
      setBanner((err as Error).message)
    }
  }, [])

  useEffect(() => {
    api
      .config()
      .then((c) => {
        setConfig(c)
        setModel((m) => m || c.defaultModel)
        setTools((t) => (t.length ? t : c.servers.map((s) => s.id)))
        if (!c.keyPresent)
          setBanner('No gateway key found. Set HEYCHAT_GATEWAY_KEY and restart the server.')
      })
      .catch((err: Error) => setBanner(err.message))
    void refreshList()
  }, [refreshList])

  useEffect(() => {
    const onHash = () => {
      setActiveId(idFromHash())
      setPage(pageFromHash())
      if (pageFromHash()) setSidebarOpen(false)
    }
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])

  const flushText = useCallback(() => {
    if (frame.current) clearTimeout(frame.current)
    frame.current = 0
    const text = pendingText.current
    const id = streamingId.current
    if (!text || !id) return
    pendingText.current = ''
    setMessages((ms) => ms.map((m) => (m.id === id ? { ...m, text: m.text + text } : m)))
  }, [])

  const patchStreaming = useCallback((patch: (m: UiMessage) => UiMessage) => {
    const id = streamingId.current
    if (!id) return
    setMessages((ms) => ms.map((m) => (m.id === id ? patch(m) : m)))
  }, [])

  const load = useCallback(async (id: string, signal?: AbortSignal): Promise<boolean> => {
    const seq = ++loadSeq.current
    const data = await api.get(id, signal)
    if (activeRef.current !== id) return false
    // a message was sent, or a newer reload started, while this one was on its way: its picture is out of date
    if (seq !== loadSeq.current) return data.running
    setMessages(data.conversation.messages)
    if (settingsFor.current !== id) {
      settingsFor.current = id
      setModel(data.conversation.model)
      setTools(data.conversation.tools)
      setMature(!!data.conversation.mature)
    }
    setRunning(data.running)
    return data.running
  }, [])

  const attach = useCallback(
    (id: string) => {
      detachRef.current?.()
      const onEvent = (event: StreamEvent & { idle?: boolean }) => {
        if (activeRef.current !== id) return
        switch (event.type) {
          case 'snapshot':
            pendingText.current = ''
            streamingId.current = event.message.id
            streamedLen.current = event.message.text.length
            setMessages((ms) =>
              ms.some((m) => m.id === event.message.id)
                ? ms.map((m) => (m.id === event.message.id ? event.message : m))
                : [...ms, event.message],
            )
            break
          case 'text':
            pendingText.current += event.delta
            streamedLen.current += event.delta.length
            // One re-render (and one Markdown parse of the whole reply so far) per interval, however fast the
            // tokens arrive. The parse grows with the reply, so a long reply is redrawn less often.
            if (!frame.current)
              frame.current = window.setTimeout(
                flushText,
                streamedLen.current > 12_000 ? 240 : streamedLen.current > 4_000 ? 120 : 60,
              )
            break
          case 'step':
            flushText()
            patchStreaming((m) => {
              const steps = m.steps ?? []
              const i = steps.findIndex((s) => s.id === event.step.id)
              return {
                ...m,
                steps: i < 0 ? [...steps, event.step] : steps.map((s, j) => (j === i ? event.step : s)),
              }
            })
            break
          case 'files':
            patchStreaming((m) => ({ ...m, files: event.files }))
            // an open preview follows the file as the assistant edits it, a refresh at a time rather than an edit at a time
            {
              const open = previewRef.current
              const hit = open && event.files.find((f) => f.path === open.path)
              if (hit && hit.mtime !== open.mtime) {
                previewWant.current = { path: hit.path, mtime: hit.mtime }
                previewTimer.current ??= window.setTimeout(refreshPreview, refreshDelay(Date.now(), previewAt.current))
              }
            }
            break
          case 'error':
            patchStreaming((m) => ({ ...m, error: event.message }))
            break
          case 'done':
            flushText()
            streamingId.current = null
            detachRef.current = null
            // "idle" means this server is not running the turn, not that it is over: the reload below decides
            if (!event.idle) setRunning(false)
            // the stored conversation is the source of truth once the turn is over
            void load(id)
              .then((stillRunning) => {
                // Still working, but not on the server that answered: the turn is running on another server, or
                // was cut off by a restart and is about to be continued. Look again shortly; once it is running
                // where this tab can reach it, the live stream picks up.
                if (stillRunning && activeRef.current === id)
                  window.setTimeout(() => {
                    if (activeRef.current === id && !detachRef.current) attach(id)
                  }, 2500)
              })
              .catch(() => undefined)
            void refreshList()
            break
        }
      }
      const onDrop = () => {
        if (activeRef.current !== id) return
        detachRef.current = null
        // The connection dropped, not the turn: reload and re-attach if it is still going. A server that is
        // restarting may not answer the first time, so keep trying, slower each time, while this chat is open.
        const retry = (wait: number) =>
          setTimeout(() => {
            if (activeRef.current !== id || detachRef.current) return
            load(id)
              .then((stillRunning) => {
                if (stillRunning && activeRef.current === id && !detachRef.current) attach(id)
              })
              .catch((err: Error) => {
                setBanner(`${err.message} Trying again…`)
                retry(Math.min(wait * 2, 15_000))
              })
          }, wait)
        retry(1500)
      }
      detachRef.current = listen(id, onEvent, onDrop)
    },
    [flushText, patchStreaming, load, refreshList, refreshPreview],
  )

  useEffect(() => {
    detachRef.current?.()
    detachRef.current = null
    streamingId.current = null
    pendingText.current = ''
    setPreview(null)
    setSidebarOpen(false)
    if (!activeId) {
      settingsFor.current = null
      setMessages([])
      setRunning(false)
      setLoading(false)
      setComposerKey((k) => k + 1)
      setTags([])
      return
    }
    if (adopted.current === activeId) {
      adopted.current = null
      return
    }
    setComposerKey((k) => k + 1)
    setTags([])
    const controller = new AbortController()
    setLoading(true)
    setMessages([])
    load(activeId, controller.signal)
      .then((isRunning) => {
        if (isRunning && activeRef.current === activeId) attach(activeId)
      })
      .catch((err: Error) => {
        if (controller.signal.aborted) return
        setBanner(err.message)
        window.location.hash = ''
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [activeId, load, attach])

  // a turn started from another tab or device shows up when this tab is looked at again
  useEffect(() => {
    const onVisible = () => {
      const id = activeRef.current
      // coming back to the tab fires both events: one look is enough
      if (document.visibilityState !== 'visible' || !id || detachRef.current || looking.current) return
      looking.current = true
      load(id)
        .then((isRunning) => {
          if (isRunning && activeRef.current === id && !detachRef.current) attach(id)
        })
        .catch(() => undefined)
        .finally(() => {
          looking.current = false
        })
      void refreshList()
    }
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('focus', onVisible)
    return () => {
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('focus', onVisible)
    }
  }, [load, attach, refreshList])

  useEffect(
    () => () => {
      detachRef.current?.()
      if (frame.current) clearTimeout(frame.current)
    },
    [],
  )

  const ensureConversation = useCallback((): Promise<string> => {
    if (activeRef.current) return Promise.resolve(activeRef.current)
    // two callers at once (a double click, or several files dropped together) share one new chat
    creating.current ??= api
      .create(model, tools, mature)
      .then(({ conversation }) => {
        adopted.current = conversation.id
        settingsFor.current = conversation.id
        activeRef.current = conversation.id
        window.location.hash = `#/c/${conversation.id}`
        setActiveId(conversation.id)
        return conversation.id
      })
      .finally(() => {
        creating.current = null
      })
    return creating.current
  }, [model, tools, mature])

  const send = useCallback(
    async (text: string, attachments: FileRef[], tagged: FileRef[] = [], withTools?: string[]): Promise<boolean> => {
      if (sendingRef.current) return false
      sendingRef.current = true
      try {
        const id = await ensureConversation()
        const started = await api.send(id, {
          text,
          attachments: attachments.map((a) => a.path),
          tagged: tagged.map((a) => a.path),
          model,
          tools: withTools ?? tools,
          // sent only by an account that has the switch: for everyone else the field would be refused when on
          ...(config?.matureAllowed ? { mature } : {}),
        })
        if (activeRef.current !== id) return true
        loadSeq.current++
        streamingId.current = started.assistant.id
        streamedLen.current = 0
        setMessages((ms) => [...ms, started.userMessage, started.assistant])
        setRunning(true)
        setBanner(null)
        attach(id)
        void refreshList()
        return true
      } catch (err) {
        setBanner((err as Error).message)
        return false
      } finally {
        sendingRef.current = false
      }
    },
    [ensureConversation, model, tools, mature, config?.matureAllowed, attach, refreshList],
  )

  const toggleTag = useCallback((file: FileRef) => {
    setTags((list) =>
      list.some((t) => t.path === file.path)
        ? list.filter((t) => t.path !== file.path)
        : list.length >= MAX_TAGS
          ? list
          : [...list, file],
    )
  }, [])

  /** every picture in this chat, newest first, for the tag picker */
  const imagesRef = useRef<FileRef[]>([])
  const chatImages = (() => {
    const byPath = new Map<string, FileRef>()
    for (const m of messages) {
      for (const f of m.attachments ?? []) if (isPicture(f.path)) byPath.set(f.path, f)
      for (const f of m.files ?? []) if (isPicture(f.path)) byPath.set(f.path, f)
    }
    const next = [...byPath.values()].reverse()
    const prev = imagesRef.current
    // the same list object while the pictures are the same, so the composer is not redrawn for every piece of text
    if (next.length === prev.length && next.every((f, i) => f.path === prev[i]!.path && f.mtime === prev[i]!.mtime))
      return prev
    imagesRef.current = next
    return next
  })()
  const taggedRef = useRef(new Set<string>())
  const taggedPaths = (() => {
    const prev = taggedRef.current
    if (tags.length === prev.size && tags.every((t) => prev.has(t.path))) return prev
    taggedRef.current = new Set(tags.map((t) => t.path))
    return taggedRef.current
  })()

  const stop = useCallback(() => {
    const id = activeRef.current
    if (id) api.stop(id).catch((err: Error) => setBanner(err.message))
  }, [])

  const upload = useCallback(
    // "into" keeps a batch of files in the chat the first one went to, even if the person has moved on since
    async (file: File, into?: string): Promise<{ file: FileRef; id: string }> => {
      const id = into ?? (await ensureConversation())
      return { file: (await api.upload(id, file)).file, id }
    },
    [ensureConversation],
  )

  const newChat = useCallback(() => {
    window.location.hash = ''
    setActiveId(null)
    setPage(null)
    setSidebarOpen(false)
    // a new chat starts with mature content off: it is chosen per chat, not left on
    setMature(false)
  }, [])

  const remove = useCallback(
    async (id: string) => {
      try {
        await api.remove(id)
        if (activeRef.current === id) newChat()
        await refreshList()
      } catch (err) {
        setBanner((err as Error).message)
      }
    },
    [newChat, refreshList],
  )

  const openPreview = useCallback(
    (file: { path: string; mtime: number }) => {
      dropPreviewRefresh()
      previewAt.current = Date.now()
      setWorkspace(false)
      setPreview({ path: file.path, mtime: file.mtime })
    },
    [dropPreviewRefresh],
  )
  const closePreview = useCallback(() => setPreview(null), [])
  // grows with every file a reply reports and when a turn ends, so the workspace list is fetched again then
  const workspaceVersion = messages.reduce((n, m) => n + (m.files?.length ?? 0), 0) * 2 + (running ? 0 : 1)
  const closeWorkspace = useCallback(() => setWorkspace(false), [])
  const sendFromWorkspace = useCallback((text: string) => send(text, []), [send])
  const draftFromWorkspace = useCallback((text: string) => setDraft((d) => ({ text, n: (d?.n ?? 0) + 1 })), [])
  // Moving to another chat drops the last chat's messages in the same render, not in the effect after it:
  // otherwise they are drawn once under the new chat's id and its pictures and videos are requested from the wrong chat.
  const [shownFor, setShownFor] = useState(activeId)
  if (shownFor !== activeId) {
    setShownFor(activeId)
    if (adopted.current !== activeId) {
      setMessages([])
      setPreview(null)
      // so the new chat opens on its loading state, not a flash of the empty start screen
      if (activeId) setLoading(true)
    }
  }

  const closeSidebar = useCallback(() => setSidebarOpen(false), [])
  const pick = useCallback((text: string) => void send(text, []), [send])
  const serverIds = useMemo(() => config?.servers.map((s) => s.id) ?? null, [config])
  const recreate = useCallback((example: Example) => {
    // the request needs its tool groups on; the ones the person already had stay on
    setTools((t) => [...new Set([...t, ...example.needs])])
    setDraft((d) => ({ text: example.prompt, n: (d?.n ?? 0) + 1 }))
  }, [])

  // a file dropped beside the composer would otherwise make the browser leave the app and open the file
  useEffect(() => {
    const block = (e: DragEvent) => {
      if (e.dataTransfer?.types.includes('Files')) e.preventDefault()
    }
    window.addEventListener('dragover', block)
    window.addEventListener('drop', block)
    return () => {
      window.removeEventListener('dragover', block)
      window.removeEventListener('drop', block)
    }
  }, [])

  const [studioMode, setStudioMode] = useState<StudioMode>('general')
  const pickMode = useCallback((mode: StudioMode) => {
    setStudioMode(mode)
    const needs = MODES.find((m) => m.id === mode)?.needs ?? []
    if (needs.length) setTools((t) => [...new Set([...t, ...needs])])
  }, [])

  const reply = useCallback((text: string) => void send(text, []), [send])

  /** a tool from the Tools page: the pictures go into a new chat and the request is sent with them */
  const runTool = useCallback(
    async (request: string, files: File[], needs: string[] = []): Promise<boolean> => {
      const withTools = [...new Set([...tools, TOOLS_NEED, ...needs])]
      try {
        const first = await upload(files[0]!)
        const rest = await Promise.all(files.slice(1).map((f) => upload(f, first.id)))
        setTools(withTools)
        return await send(request, [first.file, ...rest.map((r) => r.file)], [], withTools)
      } catch (err) {
        setBanner((err as Error).message)
        return false
      }
    },
    [tools, upload, send],
  )
  /** the brush screen: on a picture of the open chat, or with none chosen yet (from the Tools page) */
  const [brush, setBrush] = useState<{ file?: FileRef; id?: string } | null>(null)
  const openBrush = useCallback((file: FileRef) => setBrush({ file, id: activeRef.current ?? undefined }), [])
  const pickBrush = useCallback(() => setBrush({}), [])
  const closeBrush = useCallback(() => setBrush(null), [])
  const applyBrush = useCallback(
    async (mask: Blob, wish: string, picked?: File): Promise<boolean> => {
      const withTools = [...new Set([...tools, TOOLS_NEED])]
      try {
        let id = brush?.id
        let path = brush?.file?.path
        if (picked) {
          const up = await upload(picked)
          id = up.id
          path = up.file.path
        }
        if (!id || !path) return false
        const painted = await upload(new File([mask], 'brush-mask.png', { type: 'image/png' }), id)
        setTools(withTools)
        const ok = await send(brushRequest(path, painted.file.path, wish), [painted.file], [], withTools)
        if (ok) setBrush(null)
        return ok
      } catch (err) {
        setBanner((err as Error).message)
        return false
      }
    },
    [brush, tools, upload, send],
  )
  const shown: Page = activeId ? null : page
  const title = shown === 'studio' ? 'Media studio' : shown === 'tools' ? 'Tools' : (conversations.find((c) => c.id === activeId)?.title ?? 'New chat')
  const modelHasTools = config?.models.find((m) => m.id === model)?.tools ?? true
  const empty = !activeId || (!loading && messages.length === 0)
  /** a new chat: greeting, message box and suggestions together in the middle of the page */
  const home = shown === null && empty

  return (
    <div className={`app${(preview || workspace) && activeId ? ' has-preview' : ''}${menuHidden ? ' menu-hidden' : ''}`}>
      <Sidebar
        conversations={conversations}
        activeId={activeId}
        page={shown}
        open={sidebarOpen}
        onCollapse={collapseMenu}
        onClose={closeSidebar}
        onNew={newChat}
        onDelete={remove}
        user={user}
        onSignOut={onSignOut}
      />
      <main className={`chat${home ? ' home' : shown === 'studio' ? ' home studio-home' : shown ? ' page' : ''}`}>
        <header className="topbar">
          <button
            className="icon-btn only-narrow"
            aria-label="Open conversations"
            onClick={() => setSidebarOpen(true)}
          >
            <Menu size={20} />
          </button>
          {menuHidden && (
            <button className="icon-btn only-wide" aria-label="Show the menu" title="Show the menu" onClick={() => hideMenu(false)}>
              <PanelLeftOpen size={20} />
            </button>
          )}
          <h1 className="topbar-title">{title}</h1>
          {activeId && (
            <button
              className={`btn ws-open${workspace ? ' on' : ''}`}
              aria-pressed={workspace}
              onClick={() => {
                setPreview(null)
                setWorkspace((w) => !w)
              }}
            >
              <LayoutGrid size={16} />
              <span className="btn-label">Workspace</span>
            </button>
          )}
          <button className="icon-btn only-narrow" aria-label="New chat" onClick={newChat}>
            <SquarePen size={20} />
          </button>
        </header>

        {banner && (
          <div className="banner" role="alert">
            <span>{banner}</span>
            <button className="text-btn" onClick={() => setBanner(null)}>
              Dismiss
            </button>
          </div>
        )}

        {shown === 'studio' ? (
          <StudioHero servers={serverIds} mode={studioMode} onMode={pickMode} />
        ) : shown === 'tools' ? (
          <Tools servers={serverIds} onRun={runTool} onBrush={pickBrush} />
        ) : empty ? (
          <Hero />
        ) : (
          <MessageList
            conversationId={activeId!}
            messages={messages}
            running={running}
            loading={loading}
            onPreview={openPreview}
            onTag={toggleTag}
            onBrush={openBrush}
            taggedPaths={taggedPaths}
            onReply={reply}
          />
        )}

        {/* the Tools page has its own form for each tool, so the message box would only take its room */}
        {shown !== 'tools' && (
          <Composer
            key={composerKey}
            config={config}
            model={model}
            tools={tools}
            running={running}
            onModel={setModel}
            onTools={setTools}
            mature={mature}
            onMature={setMature}
            onSend={send}
            onStop={stop}
            onUpload={upload}
            onError={setBanner}
            tags={tags}
            onTags={setTags}
            onToggleTag={toggleTag}
            images={chatImages}
            conversationId={activeId}
            draft={draft}
          />
        )}
        {/* under the message box, which stays the same element when the first message is sent */}
        {shown === 'studio' && <Studio servers={serverIds} onRecreate={recreate} />}
        {home && <EmptyState ready={config !== null} tools={modelHasTools ? tools : NO_TOOLS} onPick={pick} />}
      </main>
      {workspace && activeId && (
        <Workspace
          key={activeId}
          conversationId={activeId}
          version={workspaceVersion}
          running={running}
          onClose={closeWorkspace}
          onSend={sendFromWorkspace}
          onDraft={draftFromWorkspace}
        />
      )}
      {preview && !workspace && activeId && (
        <PreviewPanel
          conversationId={activeId}
          target={preview}
          onClose={closePreview}
          onError={setBanner}
          canOpenInEditor={config?.desktopEditor === true}
        />
      )}
      {brush && (
        <BrushEditor
          // a new screen for each picture, so nothing painted on one carries to the next
          key={brush.file?.path ?? 'pick'}
          src={brush.file && brush.id ? api.fileUrl(brush.id, brush.file.path, brush.file.mtime) : undefined}
          name={brush.file ? baseName(brush.file.path) : undefined}
          onClose={closeBrush}
          onApply={applyBrush}
        />
      )}
    </div>
  )
}
