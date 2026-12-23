// ============================================================
// TwoFactorCard.tsx — 2FA settings: Email code OR Authenticator app
// ============================================================
// Turning ON:   pick "Email code" (as before) or "Authenticator app"
//               (password -> scan QR -> type first code -> save backup codes).
// Turning OFF:  email users: emailed code + password (as before).
//               authenticator users: app code (or backup code) + password. No email is sent.
// Extras:       authenticator users can get new backup codes.
//               email users can switch to the authenticator app.
// Props are the same as before, so ProfilePage.tsx does not change.
//
// UPDATED (this pass): MOBILE FIXES
//   - The two method buttons now wrap their text (the old button style never wrapped).
//   - The popup scrolls when it is taller than the screen (QR step on a phone).
//   - Inputs are 16px on small screens so iPhone Safari does not zoom in on tap.

import { useState, useEffect } from 'react'
import { createPortal } from 'react-dom'
import { useAuthStore } from '@/stores/authStore'

const API_BASE = import.meta.env.VITE_API_URL || '/api'

async function request(method: 'GET' | 'POST', path: string, body?: object) {
  const token = useAuthStore.getState().accessToken
  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const m = data?.message
    throw new Error((Array.isArray(m) ? m.join(', ') : m) || `Request failed (${res.status})`)
  }
  return data
}
const post = (path: string, body: object) => request('POST', path, body)
const get = (path: string) => request('GET', path)

type Method = 'EMAIL' | 'AUTHENTICATOR'
type Status = { twoFactorEnabled: boolean; twoFactorMethod: Method; backupCodesRemaining: number }
type Mode =
  | 'choose'         // pick Email or Authenticator
  | 'email'          // turn on: emailed code
  | 'totp-password'  // authenticator step 1: password
  | 'totp-scan'      // authenticator step 2: QR + first code
  | 'backup'         // show the backup codes once
  | 'disable-email'  // turn off (email method)
  | 'disable-totp'   // turn off (authenticator method)
  | 'regen'          // new backup codes

// A 6-digit app code, or a 10-character backup code (dash and spaces ignored)
function looksLikeCode(v: string) {
  const c = v.toLowerCase().replace(/[\s-]/g, '')
  return /^\d{6}$/.test(c) || /^[a-f0-9]{10}$/.test(c)
}

const TITLES: Record<Mode, string> = {
  'choose': 'Turn on 2FA',
  'email': 'Turn on 2FA (email code)',
  'totp-password': 'Use an authenticator app',
  'totp-scan': 'Scan the QR code',
  'backup': 'Save your backup codes',
  'disable-email': 'Turn off 2FA',
  'disable-totp': 'Turn off 2FA',
  'regen': 'New backup codes',
}

// The method buttons: the shared .ps-ghost style never wraps text, so wrapping is forced here
const OPTION_STYLE: React.CSSProperties = {
  display: 'block',
  width: '100%',
  textAlign: 'left',
  padding: '14px 16px',
  whiteSpace: 'normal',
  overflowWrap: 'anywhere',
  lineHeight: 1.4,
}
const OPTION_TEXT: React.CSSProperties = {
  display: 'block',
  fontSize: 11,
  color: '#6B7280',
  fontWeight: 400,
  marginTop: 2,
  whiteSpace: 'normal',
}

// Makes the popup usable on phones (scrolls if too tall, no iOS zoom on inputs)
const MOBILE_CSS = `
  .tfa-modal { max-height: calc(100vh - 32px); max-height: calc(100dvh - 32px); overflow-y: auto; -webkit-overflow-scrolling: touch; }
  .tfa-modal .pp-modal-hd { position: sticky; top: 0; background: #fff; z-index: 1; }
  .tfa-modal .ps-ghost { white-space: normal; }
  @media (max-width: 480px) {
    .tfa-modal input { font-size: 16px; }
    .tfa-modal .pp-modal-form { padding: 16px; }
  }
`

export default function TwoFactorCard({ enabled, onChange }: { enabled: boolean; onChange: (v: boolean) => void }) {
  const [status, setStatus] = useState<Status | null>(null)
  const [open, setOpen] = useState(false)
  const [mode, setMode] = useState<Mode>('choose')
  const [code, setCode] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [sending, setSending] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [sentTo, setSentTo] = useState<string | null>(null)
  const [cooldown, setCooldown] = useState(0)
  const [qr, setQr] = useState<string | null>(null)
  const [manualKey, setManualKey] = useState<string | null>(null)
  const [backupCodes, setBackupCodes] = useState<string[]>([])
  const [copied, setCopied] = useState(false)

  // What is really on the server (falls back to the prop until it loads)
  const isOn = status ? status.twoFactorEnabled : enabled
  const method: Method = status?.twoFactorMethod ?? 'EMAIL'

  async function loadStatus() {
    try {
      const r = await get('/auth/2fa/status')
      setStatus((r.data ?? r) as Status)
    } catch { /* the card still works from the prop */ }
  }

  useEffect(() => { loadStatus() }, [])

  useEffect(() => {
    if (cooldown <= 0) return
    const t = setTimeout(() => setCooldown(c => c - 1), 1000)
    return () => clearTimeout(t)
  }, [cooldown])

  function resetFields() {
    setCode(''); setPassword(''); setErr(null); setSentTo(null)
    setQr(null); setManualKey(null); setBackupCodes([]); setCopied(false)
  }

  function openFlow(startMode: Mode) {
    resetFields()
    setMode(startMode)
    setOpen(true)
    if (startMode === 'email') sendCode('enable')
    if (startMode === 'disable-email') sendCode('disable')
  }

  // The switch: off -> choose a method, on -> turn off
  function onSwitch() {
    if (isOn) openFlow(method === 'AUTHENTICATOR' ? 'disable-totp' : 'disable-email')
    else openFlow('choose')
  }

  function close() { if (!busy) setOpen(false) }

  async function sendCode(purpose: 'enable' | 'disable') {
    setErr(null); setSending(true)
    try {
      const r = await post('/auth/2fa/send-otp', { purpose })
      const d = r.data ?? r
      setSentTo(d.maskedEmail ?? null)
      setCooldown(30)
    } catch (e: any) {
      setErr(e.message)
    } finally { setSending(false) }
  }

  function chooseEmail() {
    setErr(null); setCode(''); setMode('email')
    sendCode('enable')
  }

  function chooseAuthenticator() {
    setErr(null); setCode(''); setPassword(''); setMode('totp-password')
  }

  // Authenticator step 1
  async function startTotp(e: React.FormEvent) {
    e.preventDefault()
    e.stopPropagation() // React events bubble through portals to the outer settings <form>
    setErr(null); setBusy(true)
    try {
      const r = await post('/auth/2fa/totp/setup', { password })
      const d = r.data ?? r
      setQr(d.qrDataUrl); setManualKey(d.manualKey)
      setPassword(''); setCode(''); setMode('totp-scan')
    } catch (e: any) {
      setErr(e.message)
    } finally { setBusy(false) }
  }

  // Authenticator step 2
  async function confirmTotp(e: React.FormEvent) {
    e.preventDefault()
    e.stopPropagation()
    setErr(null); setBusy(true)
    try {
      const r = await post('/auth/2fa/totp/enable', { code })
      const d = r.data ?? r
      setBackupCodes(d.backupCodes ?? [])
      setStatus({ twoFactorEnabled: true, twoFactorMethod: 'AUTHENTICATOR', backupCodesRemaining: (d.backupCodes ?? []).length })
      onChange(true)
      setCode(''); setMode('backup')
    } catch (e: any) {
      setErr(e.message)
    } finally { setBusy(false) }
  }

  // Email method: turn on
  async function confirmEmail(e: React.FormEvent) {
    e.preventDefault()
    e.stopPropagation()
    setErr(null); setBusy(true)
    try {
      await post('/auth/2fa/enable', { code })
      setStatus({ twoFactorEnabled: true, twoFactorMethod: 'EMAIL', backupCodesRemaining: 0 })
      onChange(true)
      setOpen(false)
    } catch (e: any) {
      setErr(e.message)
    } finally { setBusy(false) }
  }

  // Both methods: turn off
  async function confirmDisable(e: React.FormEvent) {
    e.preventDefault()
    e.stopPropagation()
    setErr(null); setBusy(true)
    try {
      await post('/auth/2fa/disable', { password, code })
      setStatus({ twoFactorEnabled: false, twoFactorMethod: 'EMAIL', backupCodesRemaining: 0 })
      onChange(false)
      setOpen(false)
    } catch (e: any) {
      setErr(e.message)
    } finally { setBusy(false) }
  }

  // Authenticator method: new backup codes
  async function confirmRegen(e: React.FormEvent) {
    e.preventDefault()
    e.stopPropagation()
    setErr(null); setBusy(true)
    try {
      const r = await post('/auth/2fa/backup-codes/regenerate', { password, code })
      const d = r.data ?? r
      setBackupCodes(d.backupCodes ?? [])
      setStatus(s => s ? { ...s, backupCodesRemaining: (d.backupCodes ?? []).length } : s)
      setPassword(''); setCode(''); setMode('backup')
    } catch (e: any) {
      setErr(e.message)
    } finally { setBusy(false) }
  }

  async function copyCodes() {
    try {
      await navigator.clipboard.writeText(backupCodes.join('\n'))
      setCopied(true); setTimeout(() => setCopied(false), 2000)
    } catch { /* clipboard not available: the codes are still on screen */ }
  }

  // Friendly spacing for the manual key: "ABCD EFGH IJKL ..."
  const prettyKey = manualKey ? manualKey.replace(/(.{4})/g, '$1 ').trim() : ''

  const rowText = !isOn
    ? 'Off — add a login code for extra security'
    : method === 'AUTHENTICATOR'
      ? 'On — use the 6-digit code from your authenticator app when you log in'
      : 'On — a code is emailed each time you log in'

  return (
    <>
      <div className="ps-row">
        <div>
          <span className="ps-row-title">Two-factor authentication (2FA)</span>
          <p className="ps-tiny">{rowText}</p>
        </div>
        <button type="button" role="switch" aria-checked={isOn} aria-label="Two-factor authentication"
          className={`ps-switch ${isOn ? 'on' : ''}`} onClick={onSwitch}><span /></button>
      </div>

      {isOn && method === 'AUTHENTICATOR' && (
        <div className="ps-row ps-row-line">
          <div>
            <span className="ps-row-title">Backup codes</span>
            <p className="ps-tiny">{status?.backupCodesRemaining ?? 0} left — use one if you lose your phone</p>
          </div>
          <button type="button" className="ps-ghost" onClick={() => openFlow('regen')}>New backup codes</button>
        </div>
      )}

      {isOn && method === 'EMAIL' && (
        <div className="ps-row ps-row-line">
          <div>
            <span className="ps-row-title">Authenticator app</span>
            <p className="ps-tiny">Use Google Authenticator or similar instead of email codes</p>
          </div>
          <button type="button" className="ps-ghost" onClick={() => openFlow('totp-password')}>Switch</button>
        </div>
      )}

      {open && createPortal(
        <div className="pp-overlay" onClick={close}>
          <style>{MOBILE_CSS}</style>
          <div className="pp-modal tfa-modal" onClick={e => e.stopPropagation()}>
            <div className="pp-modal-hd">
              <span className="pp-modal-title">{TITLES[mode]}</span>
              <button type="button" className="pp-modal-x" onClick={close}>✕</button>
            </div>

            {/* ── choose a method ── */}
            {mode === 'choose' && (
              <div className="pp-modal-form">
                <p className="ps-tiny" style={{ fontSize: 12 }}>How do you want to get your login code?</p>
                <button type="button" className="ps-ghost" style={OPTION_STYLE} onClick={chooseAuthenticator}>
                  <strong style={{ fontSize: 13, display: 'block' }}>Authenticator app (recommended)</strong>
                  <span style={OPTION_TEXT}>Google Authenticator, Microsoft Authenticator or Authy. Works without network.</span>
                </button>
                <button type="button" className="ps-ghost" style={OPTION_STYLE} onClick={chooseEmail}>
                  <strong style={{ fontSize: 13, display: 'block' }}>Email code</strong>
                  <span style={OPTION_TEXT}>We email you a 6-digit code every time you log in.</span>
                </button>
              </div>
            )}

            {/* ── email: turn on ── */}
            {mode === 'email' && (
              <form className="pp-modal-form" onSubmit={confirmEmail}>
                <p className="ps-tiny" style={{ fontSize: 12 }}>
                  {sending ? 'Sending code…' : sentTo ? `We sent a 6-digit code to ${sentTo}.` : 'Enter the 6-digit code sent to your email.'}
                </p>
                <div className="pp-form-field">
                  <label>Verification code</label>
                  <input inputMode="numeric" maxLength={6} value={code} autoFocus
                    onChange={e => setCode(e.target.value.replace(/\D/g, ''))} placeholder="123456" />
                </div>
                {err && <p className="ps-status err" role="alert">{err}</p>}
                <button type="submit" className="pp-submit" disabled={!/^\d{6}$/.test(code) || busy}>
                  {busy ? 'Confirming…' : 'Turn on 2FA'}
                </button>
                <button type="button" className="ps-ghost" disabled={sending || cooldown > 0} onClick={() => sendCode('enable')}>
                  {cooldown > 0 ? `Resend code in ${cooldown}s` : 'Resend code'}
                </button>
              </form>
            )}

            {/* ── authenticator step 1: password ── */}
            {mode === 'totp-password' && (
              <form className="pp-modal-form" onSubmit={startTotp}>
                <p className="ps-tiny" style={{ fontSize: 12 }}>
                  Enter your password to continue. You will need an authenticator app on your phone, such as Google Authenticator.
                </p>
                <div className="pp-form-field">
                  <label>Password</label>
                  <input type="password" value={password} autoFocus autoComplete="current-password"
                    onChange={e => setPassword(e.target.value)} />
                </div>
                {err && <p className="ps-status err" role="alert">{err}</p>}
                <button type="submit" className="pp-submit" disabled={password.length === 0 || busy}>
                  {busy ? 'Please wait…' : 'Continue'}
                </button>
              </form>
            )}

            {/* ── authenticator step 2: scan + first code ── */}
            {mode === 'totp-scan' && (
              <form className="pp-modal-form" onSubmit={confirmTotp}>
                <p className="ps-tiny" style={{ fontSize: 12 }}>
                  1. Open your authenticator app and add a new account.<br />
                  2. Scan this QR code.<br />
                  3. Type the 6-digit code the app shows.
                </p>
                {qr && (
                  <div style={{ display: 'flex', justifyContent: 'center' }}>
                    <img src={qr} alt="QR code for your authenticator app" width={200} height={200}
                      style={{ width: 200, height: 200, maxWidth: '100%', background: '#fff', border: '1px solid #E5E7EB', borderRadius: 10, padding: 6 }} />
                  </div>
                )}
                {prettyKey && (
                  <div>
                    <p className="ps-tiny" style={{ fontSize: 11, marginBottom: 4 }}>Can't scan? Type this key into your app instead:</p>
                    <code style={{ display: 'block', fontSize: 13, fontWeight: 600, letterSpacing: '.05em', background: '#F9FAFB', border: '1px solid #E5E7EB', borderRadius: 8, padding: '10px 12px', wordBreak: 'break-all', userSelect: 'all' }}>
                      {prettyKey}
                    </code>
                  </div>
                )}
                <div className="pp-form-field">
                  <label>6-digit code from the app</label>
                  <input inputMode="numeric" maxLength={6} value={code} autoFocus
                    onChange={e => setCode(e.target.value.replace(/\D/g, ''))} placeholder="123456" />
                </div>
                {err && <p className="ps-status err" role="alert">{err}</p>}
                <button type="submit" className="pp-submit" disabled={!/^\d{6}$/.test(code) || busy}>
                  {busy ? 'Confirming…' : 'Turn on 2FA'}
                </button>
              </form>
            )}

            {/* ── backup codes (shown once) ── */}
            {mode === 'backup' && (
              <div className="pp-modal-form">
                <p className="ps-tiny" style={{ fontSize: 12 }}>
                  Save these codes somewhere safe, like a password manager or a note on paper. If you lose your phone, each code lets you log in once.
                  <strong> They are only shown now.</strong>
                </p>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, background: '#F9FAFB', border: '1px solid #E5E7EB', borderRadius: 10, padding: 14 }}>
                  {backupCodes.map(c => (
                    <code key={c} style={{ fontSize: 14, fontWeight: 600, letterSpacing: '.04em', userSelect: 'all' }}>{c}</code>
                  ))}
                </div>
                <button type="button" className="ps-ghost" onClick={copyCodes}>{copied ? 'Copied!' : 'Copy all codes'}</button>
                <button type="button" className="pp-submit" onClick={() => setOpen(false)}>I have saved them</button>
              </div>
            )}

            {/* ── turn off: email method ── */}
            {mode === 'disable-email' && (
              <form className="pp-modal-form" onSubmit={confirmDisable}>
                <p className="ps-tiny" style={{ fontSize: 12 }}>
                  {sending ? 'Sending code…' : sentTo ? `We sent a 6-digit code to ${sentTo}.` : 'Enter the 6-digit code sent to your email.'}
                </p>
                <div className="pp-form-field">
                  <label>Password</label>
                  <input type="password" value={password} onChange={e => setPassword(e.target.value)} autoComplete="current-password" />
                </div>
                <div className="pp-form-field">
                  <label>Verification code</label>
                  <input inputMode="numeric" maxLength={6} value={code} autoFocus
                    onChange={e => setCode(e.target.value.replace(/\D/g, ''))} placeholder="123456" />
                </div>
                {err && <p className="ps-status err" role="alert">{err}</p>}
                <button type="submit" className="pp-submit" disabled={!/^\d{6}$/.test(code) || password.length === 0 || busy}>
                  {busy ? 'Confirming…' : 'Turn off 2FA'}
                </button>
                <button type="button" className="ps-ghost" disabled={sending || cooldown > 0} onClick={() => sendCode('disable')}>
                  {cooldown > 0 ? `Resend code in ${cooldown}s` : 'Resend code'}
                </button>
              </form>
            )}

            {/* ── turn off: authenticator method ── */}
            {mode === 'disable-totp' && (
              <form className="pp-modal-form" onSubmit={confirmDisable}>
                <p className="ps-tiny" style={{ fontSize: 12 }}>
                  Enter your password and the 6-digit code from your authenticator app. You can also use a backup code.
                </p>
                <div className="pp-form-field">
                  <label>Password</label>
                  <input type="password" value={password} onChange={e => setPassword(e.target.value)} autoComplete="current-password" autoFocus />
                </div>
                <div className="pp-form-field">
                  <label>App code or backup code</label>
                  <input value={code} maxLength={16} autoComplete="one-time-code"
                    onChange={e => setCode(e.target.value)} placeholder="123456" />
                </div>
                {err && <p className="ps-status err" role="alert">{err}</p>}
                <button type="submit" className="pp-submit" disabled={!looksLikeCode(code) || password.length === 0 || busy}>
                  {busy ? 'Confirming…' : 'Turn off 2FA'}
                </button>
              </form>
            )}

            {/* ── new backup codes ── */}
            {mode === 'regen' && (
              <form className="pp-modal-form" onSubmit={confirmRegen}>
                <p className="ps-tiny" style={{ fontSize: 12 }}>
                  This makes 10 new backup codes. Your old codes will stop working. Enter your password and a code from your app.
                </p>
                <div className="pp-form-field">
                  <label>Password</label>
                  <input type="password" value={password} onChange={e => setPassword(e.target.value)} autoComplete="current-password" autoFocus />
                </div>
                <div className="pp-form-field">
                  <label>App code or backup code</label>
                  <input value={code} maxLength={16} autoComplete="one-time-code"
                    onChange={e => setCode(e.target.value)} placeholder="123456" />
                </div>
                {err && <p className="ps-status err" role="alert">{err}</p>}
                <button type="submit" className="pp-submit" disabled={!looksLikeCode(code) || password.length === 0 || busy}>
                  {busy ? 'Please wait…' : 'Make new codes'}
                </button>
              </form>
            )}
          </div>
        </div>,
        document.body
      )}
    </>
  )
}