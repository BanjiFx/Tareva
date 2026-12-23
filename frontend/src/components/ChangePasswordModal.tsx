// ============================================================
// ChangePasswordModal.tsx — change password while logged in
// ============================================================
// Asks for: current password, new password (twice).
// If 2FA is on it also asks for a code:
//   - authenticator users: the 6-digit app code (or a backup code)
//   - email users:         a code that is emailed when the popup opens
// After a successful change, every OTHER device is signed out (done by the backend).
// Opens from the "Change password" button in ProfilePage.tsx.

import { useState, useEffect } from 'react'
import { createPortal } from 'react-dom'
import { authApi } from '@/api/services'

type Method = 'EMAIL' | 'AUTHENTICATOR'

// Same rule as the backend: 8+ characters with a lowercase letter, an uppercase letter and a number
const PW_RULE = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d).{8,}$/

function errText(e: any): string {
  const m = e?.response?.data?.message ?? e?.message
  return (Array.isArray(m) ? m.join(', ') : m) || 'Something went wrong. Please try again.'
}

// A 6-digit app code, or a 10-character backup code (dash and spaces ignored)
function looksLikeCode(v: string) {
  const c = v.toLowerCase().replace(/[\s-]/g, '')
  return /^\d{6}$/.test(c) || /^[a-f0-9]{10}$/.test(c)
}

const MODAL_CSS = `
  .cpw-modal { max-height: calc(100vh - 32px); max-height: calc(100dvh - 32px); overflow-y: auto; -webkit-overflow-scrolling: touch; }
  .cpw-modal .pp-modal-hd { position: sticky; top: 0; background: #fff; z-index: 1; }
  .cpw-modal .ps-ghost { white-space: normal; }
  .cpw-show { display: flex; align-items: center; gap: 8px; font-size: 12px; color: #6B7280; cursor: pointer; }
  @media (max-width: 480px) {
    .cpw-modal input[type="text"], .cpw-modal input[type="password"] { font-size: 16px; }
    .cpw-modal .pp-modal-form { padding: 16px; }
  }
`

export default function ChangePasswordModal({ onClose, onDone }: { onClose: () => void; onDone?: () => void }) {
  const [loaded, setLoaded] = useState(false)
  const [twoFA, setTwoFA] = useState<{ enabled: boolean; method: Method }>({ enabled: false, method: 'EMAIL' })
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [confirmPw, setConfirmPw] = useState('')
  const [code, setCode] = useState('')
  const [show, setShow] = useState(false)
  const [busy, setBusy] = useState(false)
  const [sending, setSending] = useState(false)
  const [sentTo, setSentTo] = useState<string | null>(null)
  const [cooldown, setCooldown] = useState(0)
  const [err, setErr] = useState<string | null>(null)
  const [done, setDone] = useState(false)

  const needsCode = twoFA.enabled
  const usesEmailCode = twoFA.enabled && twoFA.method === 'EMAIL'

  // Find out whether 2FA is on (and which kind); email users get their code straight away
  useEffect(() => {
    let alive = true
    ;(async () => {
      try {
        const r: any = await authApi.getTwoFactorStatus()
        const body = r?.data
        const s = body?.data ?? body
        if (!alive) return
        const enabled = !!s?.twoFactorEnabled
        const method: Method = s?.twoFactorMethod === 'AUTHENTICATOR' ? 'AUTHENTICATOR' : 'EMAIL'
        setTwoFA({ enabled, method })
        setLoaded(true)
        if (enabled && method === 'EMAIL') sendCode()
      } catch (e: any) {
        if (!alive) return
        setErr('Could not load your security settings. Close this and try again.')
      }
    })()
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (cooldown <= 0) return
    const t = setTimeout(() => setCooldown(c => c - 1), 1000)
    return () => clearTimeout(t)
  }, [cooldown])

  async function sendCode() {
    setErr(null); setSending(true)
    try {
      const r: any = await authApi.sendChangePasswordCode()
      const body = r?.data
      const d = body?.data ?? body
      setSentTo(d?.maskedEmail ?? null)
      setCooldown(30)
    } catch (e: any) {
      setErr(errText(e))
    } finally { setSending(false) }
  }

  // Why the button is still disabled (shown under the form so the person is never guessing)
  function problem(): string | null {
    if (!current) return null
    if (next && !PW_RULE.test(next)) return 'New password: at least 8 characters with uppercase, lowercase and a number.'
    if (next && next === current) return 'Your new password must be different from the current one.'
    if (confirmPw && confirmPw !== next) return 'The two new passwords do not match.'
    return null
  }

  const codeOk = !needsCode || (usesEmailCode ? /^\d{6}$/.test(code) : looksLikeCode(code))
  const canSubmit =
    loaded && !busy && current.length > 0 && PW_RULE.test(next) && next === confirmPw && next !== current && codeOk

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    e.stopPropagation() // React events bubble through portals to the outer settings <form>
    if (!canSubmit) return
    setErr(null); setBusy(true)
    try {
      await authApi.changePassword({
        currentPassword: current,
        newPassword: next,
        ...(needsCode ? { code } : {}),
      })
      setDone(true)
      onDone?.()
    } catch (e: any) {
      setErr(errText(e))
    } finally { setBusy(false) }
  }

  const hint = problem()
  const pwType = show ? 'text' : 'password'

  return createPortal(
    <div className="pp-overlay" onClick={() => { if (!busy) onClose() }}>
      <style>{MODAL_CSS}</style>
      <div className="pp-modal cpw-modal" onClick={e => e.stopPropagation()}>
        <div className="pp-modal-hd">
          <span className="pp-modal-title">{done ? 'Password changed' : 'Change password'}</span>
          <button type="button" className="pp-modal-x" onClick={() => { if (!busy) onClose() }}>✕</button>
        </div>

        {done ? (
          <div className="pp-modal-form">
            <p className="ps-status ok" role="status">Your password was changed.</p>
            <p className="ps-tiny" style={{ fontSize: 12 }}>
              Your other devices have been signed out. Use your new password the next time you log in.
            </p>
            <button type="button" className="pp-submit" onClick={onClose}>Done</button>
          </div>
        ) : (
          <form className="pp-modal-form" onSubmit={submit}>
            <div className="pp-form-field">
              <label>Current password</label>
              <input type={pwType} value={current} autoFocus autoComplete="current-password"
                onChange={e => setCurrent(e.target.value)} />
            </div>
            <div className="pp-form-field">
              <label>New password</label>
              <input type={pwType} value={next} autoComplete="new-password"
                onChange={e => setNext(e.target.value)} />
            </div>
            <div className="pp-form-field">
              <label>Confirm new password</label>
              <input type={pwType} value={confirmPw} autoComplete="new-password"
                onChange={e => setConfirmPw(e.target.value)} />
            </div>
            <label className="cpw-show">
              <input type="checkbox" checked={show} onChange={e => setShow(e.target.checked)} /> Show passwords
            </label>

            {needsCode && (
              <>
                <p className="ps-tiny" style={{ fontSize: 12 }}>
                  {usesEmailCode
                    ? (sending ? 'Sending code…' : sentTo ? `For your security, enter the 6-digit code we sent to ${sentTo}.` : 'For your security, enter the 6-digit code sent to your email.')
                    : 'For your security, enter the 6-digit code from your authenticator app. You can also use a backup code.'}
                </p>
                <div className="pp-form-field">
                  <label>{usesEmailCode ? 'Email code' : 'App code or backup code'}</label>
                  {usesEmailCode ? (
                    <input inputMode="numeric" maxLength={6} value={code} placeholder="123456" autoComplete="one-time-code"
                      onChange={e => setCode(e.target.value.replace(/\D/g, ''))} />
                  ) : (
                    <input type="text" maxLength={16} value={code} placeholder="123456" autoComplete="one-time-code"
                      onChange={e => setCode(e.target.value)} />
                  )}
                </div>
                {usesEmailCode && (
                  <button type="button" className="ps-ghost" disabled={sending || cooldown > 0} onClick={sendCode}>
                    {cooldown > 0 ? `Resend code in ${cooldown}s` : 'Resend code'}
                  </button>
                )}
              </>
            )}

            {hint && !err && <p className="ps-tiny" style={{ fontSize: 11 }}>{hint}</p>}
            {err && <p className="ps-status err" role="alert">{err}</p>}

            <button type="submit" className="pp-submit" disabled={!canSubmit}>
              {busy ? 'Changing…' : 'Change password'}
            </button>
          </form>
        )}
      </div>
    </div>,
    document.body
  )
}