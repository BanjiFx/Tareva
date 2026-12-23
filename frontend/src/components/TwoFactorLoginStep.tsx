// ============================================================
// TwoFactorLoginStep.tsx — the code screen shown after the password step
// ============================================================
// EMAIL method:         "we sent a code to ..." + resend button (unchanged).
// AUTHENTICATOR method: "open your authenticator app", NO resend button, and the person
//                       can switch to a BACKUP code (like 8ca25-5d223) if they lost their phone.

import { useState, useEffect } from 'react'
import { useAuthStore } from '@/stores/authStore'

const API_BASE = import.meta.env.VITE_API_URL || '/api'

async function post(path: string, body: object) {
  const res = await fetch(`${API_BASE}${path}`, {
    method: 'POST',
    credentials: 'include', // refresh_token cookie is set by this response
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const m = data?.message
    throw new Error((Array.isArray(m) ? m.join(', ') : m) || `Request failed (${res.status})`)
  }
  return data.data ?? data
}

interface Props {
  twoFactorToken: string
  maskedEmail?: string
  twoFactorMethod?: 'EMAIL' | 'AUTHENTICATOR'
  onBack: () => void
  onSuccess: (user: any) => void
}

export default function TwoFactorLoginStep({ twoFactorToken, maskedEmail, twoFactorMethod = 'EMAIL', onBack, onSuccess }: Props) {
  const { setUser, setAccessToken } = useAuthStore()
  const isApp = twoFactorMethod === 'AUTHENTICATOR'

  const [code, setCode] = useState('')
  const [useBackup, setUseBackup] = useState(false) // authenticator only: typing a backup code instead
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [info, setInfo] = useState<string | null>(null)
  const [cooldown, setCooldown] = useState(isApp ? 0 : 30)
  const [email, setEmail] = useState(maskedEmail)

  useEffect(() => {
    if (cooldown <= 0) return
    const t = setTimeout(() => setCooldown(c => c - 1), 1000)
    return () => clearTimeout(t)
  }, [cooldown])

  // what counts as a complete code right now
  const complete = useBackup
    ? /^[a-f0-9]{10}$/.test(code.toLowerCase().replace(/[\s-]/g, ''))
    : code.length === 6

  function onChangeCode(v: string) {
    if (useBackup) setCode(v.toLowerCase().replace(/[^a-f0-9-]/g, '').slice(0, 11)) // letters a-f, numbers, one dash
    else setCode(v.replace(/\D/g, '').slice(0, 6))
  }

  function toggleBackup() {
    setUseBackup(b => !b)
    setCode(''); setErr(null); setInfo(null)
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    if (!complete) return
    setErr(null); setInfo(null); setBusy(true)
    try {
      const d = await post('/auth/2fa/login/verify', { twoFactorToken, code })
      setAccessToken(d.accessToken)
      setUser(d.user)
      onSuccess(d.user)
    } catch (e: any) {
      setErr(e.message)
    } finally { setBusy(false) }
  }

  async function resend() {
    setErr(null); setInfo(null)
    try {
      const d = await post('/auth/2fa/login/resend', { twoFactorToken })
      if (d.maskedEmail) setEmail(d.maskedEmail)
      setInfo('A new code has been sent.')
      setCooldown(30)
    } catch (e: any) { setErr(e.message) }
  }

  const subtitle = !isApp
    ? `Enter the 6-digit code we sent to ${email ?? 'your email'}.`
    : useBackup
      ? 'Enter one of your backup codes. Each backup code only works once.'
      : 'Open your authenticator app and enter the 6-digit code shown for TAREVA.'

  return (
    <>
      <h1 className="text-[26px] font-extrabold tracking-tight text-ink mb-1.5">Two-step verification</h1>
      <p className="text-[13px] text-dim mb-6">{subtitle}</p>

      {err && (
        <div role="alert" className="bg-red-50 border border-red-100 text-red-600 text-[13px] font-medium px-4 py-3 rounded-xl mb-5">{err}</div>
      )}
      {info && (
        <div className="bg-green-50 border border-green-100 text-green-700 text-[13px] font-medium px-4 py-3 rounded-xl mb-5">{info}</div>
      )}

      <form onSubmit={submit} className="space-y-4">
        {useBackup ? (
          <input
            type="text" autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} autoFocus
            value={code} onChange={e => onChangeCode(e.target.value)}
            placeholder="xxxxx-xxxxx"
            className="w-full h-12 border border-black/[0.1] rounded-xl text-center text-[20px] font-bold tracking-[0.15em] text-ink bg-white outline-none placeholder:text-mist focus:border-brand focus:ring-2 focus:ring-brand/10"
          />
        ) : (
          <input
            inputMode="numeric" autoComplete="one-time-code" maxLength={6} autoFocus
            value={code} onChange={e => onChangeCode(e.target.value)}
            placeholder="••••••"
            className="w-full h-12 border border-black/[0.1] rounded-xl text-center text-[22px] font-bold tracking-[0.5em] text-ink bg-white outline-none placeholder:text-mist focus:border-brand focus:ring-2 focus:ring-brand/10"
          />
        )}
        <button type="submit" disabled={!complete || busy}
          className="w-full h-11 rounded-xl bg-brand text-white text-[13px] font-semibold disabled:opacity-50">
          {busy ? 'Verifying…' : 'Verify & sign in →'}
        </button>
        <div className="flex items-center justify-between text-[12px]">
          <button type="button" onClick={onBack} className="text-mist hover:text-dim">← Back to login</button>
          {isApp ? (
            <button type="button" onClick={toggleBackup} className="font-semibold text-brand">
              {useBackup ? 'Use app code instead' : 'Use a backup code instead'}
            </button>
          ) : (
            <button type="button" onClick={resend} disabled={cooldown > 0}
              className="font-semibold text-brand disabled:opacity-50">
              {cooldown > 0 ? `Resend in ${cooldown}s` : 'Resend code'}
            </button>
          )}
        </div>
      </form>
    </>
  )
}