import { Component, type ErrorInfo, type ReactNode } from 'react'

/** A fault while drawing the page shows a way back instead of an empty window. */
export class ErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true }
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('HeyOffice could not draw the page', error, info.componentStack)
  }

  render(): ReactNode {
    if (!this.state.failed) return this.props.children
    return (
      <main className="auth">
        <div className="auth-card" role="alert">
          <h1 className="auth-brand">HeyOffice</h1>
          <p className="auth-sub">Something went wrong showing this page. Your chats and files are safe.</p>
          <button className="btn-wide primary" onClick={() => window.location.reload()}>
            Reload
          </button>
        </div>
      </main>
    )
  }
}
