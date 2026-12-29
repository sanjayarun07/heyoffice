import { Brain, Clapperboard, KeyRound, LogOut, PanelLeftClose, SquarePen, Trash2, Wand2, X } from 'lucide-react'
import { memo, useEffect, useState } from 'react'
import type { ConversationSummary, PublicUser } from './api'
import { AccessPanel } from './AccessPanel'
import { MemoryPanel } from './MemoryPanel'

interface Props {
  conversations: ConversationSummary[]
  activeId: string | null
  /** the page on screen when it is not a conversation */
  page: 'studio' | 'tools' | null
  open: boolean
  onClose: () => void
  /** puts the menu away on a wide screen */
  onCollapse: () => void
  onNew: () => void
  onDelete: (id: string) => void
  user: PublicUser
  onSignOut: () => void
}

function groupLabel(updatedAt: number, now: number): string {
  const day = 24 * 60 * 60 * 1000
  const startOfToday = new Date(now).setHours(0, 0, 0, 0)
  if (updatedAt >= startOfToday) return 'Today'
  if (updatedAt >= startOfToday - day) return 'Yesterday'
  if (updatedAt >= startOfToday - 7 * day) return 'Previous 7 days'
  return 'Older'
}

export const Sidebar = memo(function Sidebar({
  conversations,
  activeId,
  page,
  open,
  onClose,
  onCollapse,
  onNew,
  onDelete,
  user,
  onSignOut,
}: Props) {
  const [confirming, setConfirming] = useState<string | null>(null)
  const [memoryOpen, setMemoryOpen] = useState(false)
  const [accessOpen, setAccessOpen] = useState(false)
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])
  const now = Date.now()
  const groups: Array<{ label: string; items: ConversationSummary[] }> = []
  for (const c of conversations) {
    const label = groupLabel(c.updatedAt, now)
    const last = groups[groups.length - 1]
    if (last?.label === label) last.items.push(c)
    else groups.push({ label, items: [c] })
  }

  return (
    <>
      {open && <div className="scrim" onClick={onClose} aria-hidden="true" />}
      <nav className={`sidebar${open ? ' open' : ''}`} aria-label="Conversations">
        <div className="sidebar-head">
          <span className="brand">
            <span className="brand-mark" aria-hidden="true" />
            HeyOffice
          </span>
          <button className="icon-btn only-wide" aria-label="Hide the menu" title="Hide the menu" onClick={onCollapse}>
            <PanelLeftClose size={20} />
          </button>
          <button className="icon-btn only-narrow" aria-label="Close conversations" onClick={onClose}>
            <X size={20} />
          </button>
        </div>
        <button className="new-chat" onClick={onNew}>
          <SquarePen size={16} />
          New chat
        </button>
        <a
          className={`sidebar-link studio-link${page === 'studio' ? ' active' : ''}`}
          href="#/studio"
          aria-current={page === 'studio' ? 'page' : undefined}
        >
          <Clapperboard size={16} />
          Media studio
        </a>
        <a
          className={`sidebar-link studio-link${page === 'tools' ? ' active' : ''}`}
          href="#/tools"
          aria-current={page === 'tools' ? 'page' : undefined}
        >
          <Wand2 size={16} />
          Tools
        </a>
        <div className="sidebar-list">
          {conversations.length === 0 && <p className="sidebar-empty">No conversations yet.</p>}
          {groups.map((g) => (
            <section key={g.label}>
              <h2 className="group-label">{g.label}</h2>
              <ul>
                {g.items.map((c) => (
                  <li key={c.id} className={`conv${c.id === activeId ? ' active' : ''}`}>
                    <a
                      href={`#/c/${c.id}`}
                      aria-current={c.id === activeId ? 'page' : undefined}
                      title={c.title}
                    >
                      {c.title}
                    </a>
                    {confirming === c.id ? (
                      <span className="conv-confirm">
                        <button
                          className="text-btn danger"
                          onClick={() => {
                            setConfirming(null)
                            onDelete(c.id)
                          }}
                        >
                          Delete
                        </button>
                        <button className="text-btn" onClick={() => setConfirming(null)}>
                          Keep
                        </button>
                      </span>
                    ) : (
                      <button
                        className="icon-btn small conv-delete"
                        aria-label={`Delete conversation: ${c.title}`}
                        onClick={() => setConfirming(c.id)}
                      >
                        <Trash2 size={14} />
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
        <button className="sidebar-link" onClick={() => setMemoryOpen(true)}>
          <Brain size={16} />
          Memory
        </button>
        <button className="sidebar-link" onClick={() => setAccessOpen(true)}>
          <KeyRound size={16} />
          API and MCP
        </button>
        <div className="account">
          <span className="avatar" aria-hidden="true">
            {(user.name || user.email).slice(0, 1).toUpperCase()}
          </span>
          <span className="account-meta">
            <span className="account-name">{user.name}</span>
            <span className="account-email" title={user.email}>
              {user.email}
            </span>
          </span>
          <button className="icon-btn" aria-label="Sign out" title="Sign out" onClick={onSignOut}>
            <LogOut size={18} />
          </button>
        </div>
      </nav>
      {memoryOpen && <MemoryPanel onClose={() => setMemoryOpen(false)} />}
      {accessOpen && <AccessPanel onClose={() => setAccessOpen(false)} />}
    </>
  )
})
