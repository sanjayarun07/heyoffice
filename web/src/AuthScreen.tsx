import { AlertCircle } from 'lucide-react'
import { useState, type FormEvent } from 'react'
import { api, type AuthState, type PublicUser } from './api'

const MIN_PASSWORD = 8

function GoogleMark() {
  return (
    <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
      <path
        fill="#4285F4"
        d="M17.64 9.2c0-.64-.06-1.25-.16-1.84H9v3.48h4.84a4.14 4.14 0 0 1-1.8 2.72v2.26h2.92c1.7-1.57 2.68-3.88 2.68-6.62z"
      />
      <path
        fill="#34A853"
        d="M9 18c2.43 0 4.47-.8 5.96-2.18l-2.92-2.26c-.8.54-1.84.86-3.04.86-2.34 0-4.32-1.58-5.03-3.7H.96v2.33A9 9 0 0 0 9 18z"
      />
      <path
        fill="#FBBC05"
        d="M3.97 10.72a5.4 5.4 0 0 1 0-3.44V4.95H.96a9 9 0 0 0 0 8.1l3.01-2.33z"
      />
      <path
        fill="#EA4335"
        d="M9 3.58c1.32 0 2.5.45 3.44 1.35l2.58-2.58A9 9 0 0 0 .96 4.95l3.01 2.33C4.68 5.16 6.66 3.58 9 3.58z"
      />
    </svg>
  )
}

export function AuthScreen({
  state,
  initialError,
  onSignedIn,
}: {
  state: AuthState
  initialError: string | null
  onSignedIn: (user: PublicUser) => void
}) {
  const canCreate = state.signup.open && state.signup.password
  const [mode, setMode] = useState<'signin' | 'signup'>('signin')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [name, setName] = useState('')
  const [code, setCode] = useState('')
  const [error, setError] = useState<string | null>(initialError)
  const [busy, setBusy] = useState(false)
  const creating = mode === 'signup' && canCreate

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (busy) return
    if (creating && password.length < MIN_PASSWORD) {
      setError(`Use a password of at least ${MIN_PASSWORD} characters.`)
      return
    }
    setBusy(true)
    setError(null)
    try {
      const { user } = creating
        ? await api.signUp({ email, password, name, code })
        : await api.signIn({ email, password })
      onSignedIn(user)
    } catch (err) {
      setError((err as Error).message)
      setBusy(false)
    }
  }

  return (
    <main className="auth">
      <div className="auth-card">
        <h1 className="auth-brand">HeyOffice</h1>
        <p className="auth-sub">
          {creating ? 'Create your account' : 'Sign in to your documents and chats'}
        </p>

        {error && (
          <p className="auth-error" role="alert">
            <AlertCircle size={16} />
            <span>{error}</span>
          </p>
        )}

        {state.google && (
          <>
            <a className="btn-wide outline" href="/api/auth/google/start">
              <GoogleMark />
              Continue with Google
            </a>
            <div className="auth-divider" role="separator">
              <span>or</span>
            </div>
          </>
        )}

        <form onSubmit={(e) => void submit(e)} noValidate>
          {creating && (
            <label className="field">
              <span>Name</span>
              <input
                type="text"
                autoComplete="name"
                value={name}
                maxLength={80}
                onChange={(e) => setName(e.target.value)}
              />
            </label>
          )}
          <label className="field">
            <span>Email</span>
            <input
              type="email"
              autoComplete="email"
              inputMode="email"
              autoCapitalize="none"
              spellCheck={false}
              required
              autoFocus
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </label>
          <label className="field">
            <span>Password</span>
            <input
              type="password"
              autoComplete={creating ? 'new-password' : 'current-password'}
              required
              minLength={creating ? MIN_PASSWORD : undefined}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              aria-describedby={creating ? 'pw-hint' : undefined}
            />
            {creating && (
              <small id="pw-hint" className="field-hint">
                At least {MIN_PASSWORD} characters.
              </small>
            )}
          </label>
          {creating && state.signup.needsCode && (
            <label className="field">
              <span>Invite code</span>
              <input
                type="text"
                autoComplete="off"
                required
                value={code}
                onChange={(e) => setCode(e.target.value)}
              />
            </label>
          )}
          <button className="btn-wide primary" type="submit" disabled={busy || !email || !password}>
            {busy ? 'One moment…' : creating ? 'Create account' : 'Sign in'}
          </button>
        </form>

        {canCreate ? (
          <p className="auth-switch">
            {creating ? 'Already have an account?' : 'New here?'}{' '}
            <button
              type="button"
              className="link-btn"
              onClick={() => {
                setMode(creating ? 'signin' : 'signup')
                setError(null)
              }}
            >
              {creating ? 'Sign in' : 'Create an account'}
            </button>
          </p>
        ) : state.signup.open && state.google ? (
          <p className="auth-switch">New here? Use Continue with Google to create your account.</p>
        ) : (
          <p className="auth-switch">New accounts are by invitation.</p>
        )}
      </div>
    </main>
  )
}
