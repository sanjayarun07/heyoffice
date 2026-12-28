import { useCallback, useEffect, useState } from 'react'
import { api, setSignedOutHandler, type AuthState } from './api'
import { App } from './App'
import { AuthScreen } from './AuthScreen'

/** Decides between the sign-in screen and the app, and returns to sign-in when the session ends. */
export function Root() {
  const [state, setState] = useState<AuthState | null>(null)
  const [failed, setFailed] = useState<string | null>(null)
  const [authError] = useState(() => {
    // a failed Google sign-in comes back as ?auth_error=…; show it once and clean the address bar
    const params = new URLSearchParams(window.location.search)
    const message = params.get('auth_error')
    if (message) window.history.replaceState(null, '', window.location.pathname + window.location.hash)
    return message
  })

  const refresh = useCallback(() => {
    setFailed(null)
    api
      .authState()
      .then(setState)
      .catch((err: Error) => setFailed(err.message))
  }, [])

  useEffect(() => {
    refresh()
    setSignedOutHandler(() => setState((s) => (s ? { ...s, user: null } : s)))
  }, [refresh])

  if (failed)
    return (
      <main className="auth">
        <div className="auth-card">
          <h1 className="auth-brand">HeyOffice</h1>
          <p className="auth-sub">{failed}</p>
          <button className="btn-wide primary" onClick={refresh}>
            Try again
          </button>
        </div>
      </main>
    )
  if (!state) return null
  if (!state.user)
    return (
      <AuthScreen
        state={state}
        initialError={authError}
        onSignedIn={(user) => setState({ ...state, user })}
      />
    )
  return (
    <App
      key={state.user.id}
      user={state.user}
      onSignOut={() => {
        api
          .signOut()
          .catch(() => undefined)
          .finally(() => {
            // nothing of the last account stays on screen or in the address bar
            window.location.hash = ''
            refresh()
          })
      }}
    />
  )
}
