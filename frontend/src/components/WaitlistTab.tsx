import { useState, useEffect } from 'react'
import { Skeleton, Modal } from '@/components/ui'
import { superAdminApi } from '@/api/services'
import { useUIStore } from '@/stores/uiStore'
import dayjs from 'dayjs'

const body = (res: any) => res?.data?.data ?? res?.data

const card = 'bg-white border border-gray-100 rounded-2xl shadow-sm'
const input = 'w-full border border-gray-200 rounded-xl px-3.5 h-11 text-[13px] text-gray-900 bg-gray-50 outline-none focus:border-emerald-500 focus:bg-white focus:ring-2 focus:ring-emerald-500/10 transition-all'
const lbl = 'block text-[10px] font-semibold text-gray-400 uppercase tracking-wider mb-1.5'
const btnP = 'h-10 px-5 rounded-xl bg-[#0B3D2A] text-white text-[13px] font-semibold hover:bg-[#0F5138] disabled:opacity-40 disabled:cursor-not-allowed transition-colors'
const btnG = 'h-10 px-4 rounded-xl border border-gray-200 text-gray-700 text-[13px] font-semibold hover:bg-gray-50 disabled:opacity-40 disabled:cursor-not-allowed transition-colors'

const PILL: Record<string, string> = {
  green: 'bg-emerald-50 text-emerald-700 ring-emerald-200',
  blue: 'bg-blue-50 text-blue-700 ring-blue-200',
  amber: 'bg-amber-50 text-amber-700 ring-amber-200',
  gray: 'bg-gray-100 text-gray-500 ring-gray-200',
}
function Pill({ color, children }: { color: string; children: React.ReactNode }) {
  return <span className={`inline-flex rounded-md px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide ring-1 ${PILL[color]}`}>{children}</span>
}

function StatBox({ label, value, sub, accent }: { label: string; value: number; sub?: string; accent?: boolean }) {
  return (
    <div className={`${accent ? 'bg-[#0B3D2A] text-white' : 'bg-white text-gray-900'} border border-gray-100 rounded-2xl shadow-sm p-5`}>
      <p className={`text-[10px] font-semibold uppercase tracking-wider mb-2 ${accent ? 'text-emerald-200/80' : 'text-gray-400'}`}>{label}</p>
      <p className="text-[28px] leading-none font-extrabold tabular-nums">{value.toLocaleString()}</p>
      {sub && <p className={`text-[11px] mt-2 ${accent ? 'text-emerald-100/70' : 'text-gray-400'}`}>{sub}</p>}
    </div>
  )
}

export default function WaitlistTab({ standalone = false }: { standalone?: boolean }) {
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
      showToast(r?.sent ? 'Test sent. Check your inbox and spam.' : 'Test failed. Check Mailjet keys and EMAIL_FROM', r?.sent ? 'success' : 'error')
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

  const content = (
    <div className="space-y-5">
      {/* Header */}
      <div className={`${card} p-5 sm:p-6 flex items-center justify-between gap-4 flex-wrap`}>
        <div className="min-w-0">
          <h1 className="text-[18px] font-extrabold text-gray-900 tracking-tight">Waitlist</h1>
          <p className="text-[12.5px] text-gray-500 mt-1 max-w-xl">
            Everyone who joined before launch. When you're ready, send the launch email to people who haven't been emailed yet.
          </p>
        </div>
        <div className="flex gap-2">
          <button onClick={load} className={btnG}>Refresh</button>
          <button onClick={() => setOpen(true)} className={btnP}>Email waitlist →</button>
        </div>
      </div>

      {/* Stats */}
      {stats ? (
        <div className="grid grid-cols-2 lg:grid-cols-5 gap-4">
          <StatBox accent label="Joined" value={stats.total} />
          <StatBox label="Waiting for email" value={stats.pending} sub="not emailed yet" />
          <StatBox label="Already emailed" value={stats.notified} />
          <StatBox label="Phone only" value={stats.phoneOnly} sub="no email to send to" />
          <StatBox label="Unsubscribed" value={stats.unsubscribed} />
        </div>
      ) : (
        <div className="grid grid-cols-2 lg:grid-cols-5 gap-4">{[...Array(5)].map((_, i) => <Skeleton key={i} className="h-28 rounded-2xl" />)}</div>
      )}

      {/* Table */}
      <div className={`${card} overflow-hidden`}>
        <div className="px-5 sm:px-6 py-4 border-b border-gray-50 flex items-center justify-between gap-3 flex-wrap">
          <input value={search} onChange={e => { setSearch(e.target.value); setPage(1) }} placeholder="Search name, email or phone…" className={`${input} max-w-sm`} />
          {pag && <p className="text-[12px] text-gray-400">{pag.total} {pag.total === 1 ? 'person' : 'people'}</p>}
        </div>

        {loading ? (
          <div className="p-5 space-y-2">{[...Array(5)].map((_, i) => <Skeleton key={i} className="h-12 rounded-xl" />)}</div>
        ) : rows.length === 0 ? (
          <div className="py-16 text-center">
            <p className="text-[14px] font-semibold text-gray-800">No sign-ups yet</p>
            <p className="text-[12px] text-gray-400 mt-1">People who join from the waitlist page will appear here.</p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[720px]">
              <thead className="bg-gray-50/70">
                <tr>{['Name', 'Contact', 'Interested in', 'Joined', 'Status'].map(h => (
                  <th key={h} className="px-5 sm:px-6 py-3 text-left text-[10px] font-semibold text-gray-400 uppercase tracking-wider whitespace-nowrap">{h}</th>
                ))}</tr>
              </thead>
              <tbody className="divide-y divide-gray-50">
                {rows.map((r: any) => (
                  <tr key={r.id} className="hover:bg-gray-50/70 transition-colors">
                    <td className="px-5 sm:px-6 py-4 text-[13px] font-semibold text-gray-900">{r.name}</td>
                    <td className="px-5 sm:px-6 py-4 text-[12px] text-gray-700">
                      {r.email || <span className="text-gray-300">no email</span>}
                      {r.phone && <span className="block text-[11px] text-gray-400 font-mono mt-0.5">{r.phone}</span>}
                    </td>
                    <td className="px-5 sm:px-6 py-4">
                      <div className="flex gap-1.5 flex-wrap">
                        {(r.interests || []).length === 0 ? <span className="text-gray-300 text-[12px]">—</span> :
                          (r.interests as string[]).map(i => (
                            <span key={i} className="rounded-md bg-gray-100 text-gray-600 px-2 py-0.5 text-[10.5px] font-medium">{i.replace(/-/g, ' ')}</span>
                          ))}
                      </div>
                    </td>
                    <td className="px-5 sm:px-6 py-4 text-[12px] text-gray-500 whitespace-nowrap">{dayjs(r.created_at).format('MMM D, h:mm A')}</td>
                    <td className="px-5 sm:px-6 py-4">{status(r)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {pag && pag.totalPages > 1 && (
          <div className="flex items-center justify-between px-5 sm:px-6 py-3.5 border-t border-gray-50">
            <p className="text-[12px] text-gray-400">Page {pag.page} of {pag.totalPages}</p>
            <div className="flex gap-2">
              <button disabled={page === 1} onClick={() => setPage(p => p - 1)} className={btnG}>Prev</button>
              <button disabled={page >= pag.totalPages} onClick={() => setPage(p => p + 1)} className={btnG}>Next</button>
            </div>
          </div>
        )}
      </div>

      {/* Email modal */}
      <Modal open={open} onClose={() => { setOpen(false); setConfirm('') }} title="Email the waitlist" size="md"
        footer={
          <div className="flex gap-2 justify-end w-full">
            <button onClick={() => { setOpen(false); setConfirm('') }} className={btnG}>Cancel</button>
            <button disabled={busy || !stats?.pending || confirm !== 'SEND' || !subject.trim() || !message.trim()} onClick={sendAll} className={btnP}>
              {busy ? 'Sending…' : `Send to up to ${limit || 100} people`}
            </button>
          </div>
        }>
        <div className="space-y-4">
          <div className="bg-amber-50 border border-amber-100 rounded-xl px-4 py-3">
            <p className="text-[12.5px] font-semibold text-amber-800">{stats?.pending ?? 0} people waiting for an email</p>
            <p className="text-[11.5px] text-amber-700 mt-0.5 leading-relaxed">
              Each person is emailed once. Mailjet's free plan allows 200 emails a day, so send in batches (150 or less) and press again tomorrow for the rest.
            </p>
          </div>
          <div><label className={lbl}>Subject</label><input className={input} value={subject} onChange={e => setSubject(e.target.value)} /></div>
          <div><label className={lbl}>Message</label><textarea rows={6} className={`${input} h-auto py-3`} value={message} onChange={e => setMessage(e.target.value)} /></div>
          <div className="flex gap-2 items-end">
            <div className="flex-1"><label className={lbl}>Send yourself a test first</label><input type="email" className={input} value={testTo} onChange={e => setTestTo(e.target.value)} placeholder="your@email.com" /></div>
            <button disabled={busy} onClick={sendTest} className={btnG}>Send test</button>
          </div>
          <div><label className={lbl}>How many to send now</label><input type="number" min={1} max={1000} className={input} value={limit} onChange={e => setLimit(e.target.value)} /></div>
          <div><label className={lbl}>Type SEND to confirm</label><input className={input} value={confirm} onChange={e => setConfirm(e.target.value)} placeholder="SEND" /></div>
        </div>
      </Modal>
    </div>
  )

  if (!standalone) return content
  return (
    <div className="bg-[#F8F9FB] min-h-screen">
      <div className="p-4 sm:p-6 max-w-7xl mx-auto">{content}</div>
    </div>
  )
}