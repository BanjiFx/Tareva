import { useState, useEffect } from 'react'
import { Skeleton, Modal } from '@/components/ui'
import { superAdminApi } from '@/api/services'
import { useUIStore } from '@/stores/uiStore'
import dayjs from 'dayjs'

const body = (res: any) => res?.data?.data ?? res?.data
const card = 'bg-white border border-gray-100 rounded-2xl shadow-sm overflow-hidden'
const input = 'w-full border border-gray-200 rounded-lg px-3 h-10 text-[12px] text-gray-900 bg-gray-50 outline-none focus:border-emerald-500 focus:bg-white'
const lbl = 'block text-[9.5px] font-semibold text-gray-400 uppercase tracking-wider mb-1.5'
const btnP = 'h-9 px-4 rounded-lg bg-[#0B3D2A] text-white text-[12px] font-semibold hover:bg-[#0F5138] disabled:opacity-40 disabled:cursor-not-allowed'
const btnG = 'h-9 px-4 rounded-lg border border-gray-200 text-gray-700 text-[12px] font-semibold hover:bg-gray-50 disabled:opacity-40'

function Pill({ color, children }: { color: string; children: React.ReactNode }) {
  const c: any = {
    green: 'bg-emerald-50 text-emerald-700 ring-emerald-200',
    blue: 'bg-blue-50 text-blue-700 ring-blue-200',
    amber: 'bg-amber-50 text-amber-700 ring-amber-200',
    gray: 'bg-gray-100 text-gray-500 ring-gray-200',
  }
  return <span className={`inline-flex rounded-md px-2 py-0.5 text-[9px] font-bold uppercase ring-1 ${c[color]}`}>{children}</span>
}

function StatBox({ label, value, sub }: { label: string; value: number; sub?: string }) {
  return (
    <div className="bg-white border border-gray-100 rounded-2xl shadow-sm p-4">
      <p className="text-[9.5px] font-semibold text-gray-400 uppercase tracking-wider mb-1">{label}</p>
      <p className="text-[22px] font-bold text-gray-900">{value.toLocaleString()}</p>
      {sub && <p className="text-[11px] text-gray-400">{sub}</p>}
    </div>
  )
}

export default function WaitlistTab() {
  const { showToast } = useUIStore()
  const [stats, setStats] = useState<any>(null)
  const [rows, setRows] = useState<any[]>([])
  const [pag, setPag] = useState<any>(null)
  const [page, setPage] = useState(1)
  const [search, setSearch] = useState('')
  const [loading, setLoading] = useState(true)
  const [open, setOpen] = useState(false)
  const [subject, setSubject] = useState('TAREVA is live')
  const [message, setMessage] = useState('Good news: TAREVA has launched. You joined our waitlist, so you are among the first to get in.\n\nCreate your account and start saving with your people.')
  const [limit, setLimit] = useState('100')
  const [testTo, setTestTo] = useState('')
  const [confirm, setConfirm] = useState('')
  const [busy, setBusy] = useState(false)

  const load = async () => {
    setLoading(true)
    try {
      const [s, l] = await Promise.all([
        superAdminApi.getWaitlistStats(),
        superAdminApi.getWaitlist({ page, limit: 30, search: search || undefined }),
      ])
      setStats(body(s))
      const d = body(l)
      setRows(d?.rows || [])
      setPag(d?.pagination)
    } catch { showToast('Could not load the waitlist', 'error') }
    finally { setLoading(false) }
  }
  useEffect(() => { load() }, [page, search])

  const sendTest = async () => {
    if (!testTo) return showToast('Enter your own email for the test', 'error')
    setBusy(true)
    try {
      const r = body(await superAdminApi.sendWaitlistTest({ to: testTo, subject, message }))
      showToast(r?.sent ? 'Test email sent' : 'Test failed. Check Mailjet keys and EMAIL_FROM', r?.sent ? 'success' : 'error')
    } catch (e: any) { showToast(e?.response?.data?.message || 'Test failed', 'error') }
    finally { setBusy(false) }
  }

  const sendAll = async () => {
    setBusy(true)
    try {
      const r = body(await superAdminApi.sendWaitlistLaunch({ subject, message, limit: Number(limit) || 100 }))
      showToast(`Sent ${r.sent} of ${r.attempted}${r.failed ? ` (${r.failed} failed)` : ''}. ${r.remaining} still waiting.`, r.failed ? 'error' : 'success')
      setConfirm(''); setOpen(false); load()
    } catch (e: any) { showToast(e?.response?.data?.message || 'Send failed', 'error') }
    finally { setBusy(false) }
  }

  const status = (r: any) =>
    r.unsubscribed ? <Pill color="gray">unsubscribed</Pill>
    : !r.email ? <Pill color="amber">no email</Pill>
    : r.notified_at ? <Pill color="green">emailed</Pill>
    : <Pill color="blue">waiting</Pill>

  return (
    <div className="space-y-4">
      <div className="bg-emerald-50 border border-emerald-100 rounded-xl px-4 py-3 flex items-center justify-between gap-3 flex-wrap">
        <div>
          <p className="text-[12px] font-semibold text-emerald-800">Waitlist</p>
          <p className="text-[11px] text-emerald-700">Everyone who joined from the TAREVA waitlist page. Press the button to send the launch email to people not emailed yet.</p>
        </div>
        <button disabled={!stats?.pending} onClick={() => setOpen(true)} className={btnP}>Email waitlist →</button>
      </div>

      {stats && (
        <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
          <StatBox label="Joined" value={stats.total} />
          <StatBox label="Can be emailed" value={stats.pending} sub="not emailed yet" />
          <StatBox label="Already emailed" value={stats.notified} />
          <StatBox label="Phone only" value={stats.phoneOnly} sub="no email to send to" />
          <StatBox label="Unsubscribed" value={stats.unsubscribed} />
        </div>
      )}

      <div className={card}>
        <div className="px-5 py-4">
          <input value={search} onChange={e => { setSearch(e.target.value); setPage(1) }} placeholder="Search name, email or phone…" className={`${input} max-w-sm`} />
        </div>
        {loading ? (
          <div className="p-4 space-y-2">{[...Array(5)].map((_, i) => <Skeleton key={i} className="h-10 rounded-lg" />)}</div>
        ) : rows.length === 0 ? (
          <p className="py-12 text-center text-[13px] text-gray-500">No sign-ups yet</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[640px]">
              <thead className="bg-gray-50/70">
                <tr>{['Name', 'Contact', 'Interested in', 'Joined', 'Status'].map(h => (
                  <th key={h} className="px-5 py-2.5 text-left text-[9.5px] font-semibold text-gray-400 uppercase tracking-wider">{h}</th>
                ))}</tr>
              </thead>
              <tbody className="divide-y divide-gray-50">
                {rows.map((r: any) => (
                  <tr key={r.id} className="hover:bg-gray-50/80">
                    <td className="px-5 py-3 text-[12px] font-semibold text-gray-900">{r.name}</td>
                    <td className="px-5 py-3 text-[11px] text-gray-600">{r.email || '—'}<br /><span className="text-gray-400 font-mono">{r.phone || ''}</span></td>
                    <td className="px-5 py-3 text-[11px] text-gray-500">{(r.interests || []).join(', ') || '—'}</td>
                    <td className="px-5 py-3 text-[11px] text-gray-500 whitespace-nowrap">{dayjs(r.created_at).format('MMM D, h:mm A')}</td>
                    <td className="px-5 py-3">{status(r)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {pag && pag.totalPages > 1 && (
          <div className="flex items-center justify-between px-5 py-3 border-t border-gray-50">
            <p className="text-[11px] text-gray-400">Page {pag.page} of {pag.totalPages} · {pag.total} people</p>
            <div className="flex gap-2">
              <button disabled={page === 1} onClick={() => setPage(p => p - 1)} className={btnG}>Prev</button>
              <button disabled={page >= pag.totalPages} onClick={() => setPage(p => p + 1)} className={btnG}>Next</button>
            </div>
          </div>
        )}
      </div>

      <Modal open={open} onClose={() => { setOpen(false); setConfirm('') }} title="Email the waitlist" size="md"
        footer={
          <div className="flex gap-2 justify-end w-full">
            <button onClick={() => { setOpen(false); setConfirm('') }} className={btnG}>Cancel</button>
            <button disabled={busy || confirm !== 'SEND' || !subject.trim() || !message.trim()} onClick={sendAll} className={btnP}>
              {busy ? 'Sending…' : `Send to up to ${limit || 100} people`}
            </button>
          </div>
        }>
        <div className="space-y-4">
          <div className="bg-amber-50 border border-amber-100 rounded-xl px-4 py-3">
            <p className="text-[12px] font-semibold text-amber-800">{stats?.pending ?? 0} people can be emailed</p>
            <p className="text-[11px] text-amber-700 mt-0.5">Each person is emailed once. Mailjet's free plan allows 200 emails a day, so send in batches (keep the number at 150 or less) and press again tomorrow for the rest.</p>
          </div>
          <div><label className={lbl}>Subject</label><input className={input} value={subject} onChange={e => setSubject(e.target.value)} /></div>
          <div><label className={lbl}>Message</label><textarea rows={6} className={`${input} h-auto py-2`} value={message} onChange={e => setMessage(e.target.value)} /></div>
          <div><label className={lbl}>How many to send now</label><input type="number" min={1} max={1000} className={input} value={limit} onChange={e => setLimit(e.target.value)} /></div>
          <div className="flex gap-2 items-end">
            <div className="flex-1"><label className={lbl}>Send yourself a test first</label><input type="email" className={input} value={testTo} onChange={e => setTestTo(e.target.value)} placeholder="your@email.com" /></div>
            <button disabled={busy} onClick={sendTest} className={btnG}>Send test</button>
          </div>
          <div><label className={lbl}>Type SEND to confirm</label><input className={input} value={confirm} onChange={e => setConfirm(e.target.value)} placeholder="SEND" /></div>
        </div>
      </Modal>
    </div>
  )
}