import { useState, useEffect, useRef } from 'react'
import { useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import { motion, AnimatePresence } from 'framer-motion'
import { useSearchParams, useNavigate } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import DashboardLayout from '@/components/layout/DashboardLayout'
import StatementModal, { StatementData } from '@/components/StatementModal'
import RibbonPanel from '../../components/ui/RibbonPanel'
import { CARD, LABEL, FIELD, BTN_LIME, BTN_ON_DARK, BTN_PRIMARY, Pill, rise } from '@/lib/ui'
import { Button, Skeleton, Modal, Input, Select } from '@/components/ui'
import { useWallet, useWalletTransactions, useInitiatePayment } from '@/hooks/useApi'
import { paymentsApi, authApi, kycApi, walletApi, supportApi } from '@/api/services'
import api from '@/lib/api'
import DedicatedAccountCard from '@/components/DedicatedAccountCard'
import { useUIStore } from '@/stores/uiStore'
import { useAuthStore } from '@/stores/authStore'
import type { Transaction } from '@/types'
import dayjs from 'dayjs'

// Change this if your identity-verification page lives at a different route (check App.tsx)
const KYC_ROUTE = '/verify-identity'

// TAREVA logo shown at the top of a printed receipt
const RECEIPT_LOGO = 'https://res.cloudinary.com/dmjakrnby/image/upload/v1793386985/Tareva_Green_Leaf_Logo_mrzfsd.png'

const fundSchema = z.object({ amount: z.coerce.number().min(100, 'Minimum ₦100'), provider: z.enum(['paystack']) })
type FundData = z.infer<typeof fundSchema>

const setPinSchema = z.object({
  pin:        z.string().length(4, 'PIN must be 4 digits').regex(/^\d{4}$/, 'Digits only'),
  confirmPin: z.string().length(4, 'PIN must be 4 digits'),
}).refine(d => d.pin === d.confirmPin, { message: 'PINs do not match', path: ['confirmPin'] })
type SetPinData = z.infer<typeof setPinSchema>

// Change-PIN: verify password -> emailed OTP -> OTP + new PIN.
const changePinSchema = z.object({
  otp:        z.string().min(4, 'Enter the code sent to your email'),
  newPin:     z.string().length(4, 'PIN must be 4 digits').regex(/^\d{4}$/, 'Digits only'),
  confirmPin: z.string().length(4, 'PIN must be 4 digits'),
}).refine(d => d.newPin === d.confirmPin, { message: 'PINs do not match', path: ['confirmPin'] })
type ChangePinData = z.infer<typeof changePinSchema>

const TX_CREDIT = new Set(['WALLET_FUNDING', 'PAYOUT', 'REFUND', 'REVERSAL'])
const TX_LABEL: Record<string, string> = {
  WALLET_FUNDING: 'Wallet funded via Paystack', PAYOUT: 'Payout received', REFUND: 'Refund', REVERSAL: 'Reversal',
  CONTRIBUTION: 'Group contribution', WITHDRAWAL: 'Withdrawal to bank', PENALTY: 'Penalty',
}

function naira(n: number) {
  return n.toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

function describe(tx: Transaction) {
  const meta = (tx as any).metadata || {}
  if (tx.type === 'WITHDRAWAL' && meta.bankName) return `Withdrawal to ${meta.bankName}`
  if (tx.type === 'CONTRIBUTION' && meta.groupName) return `Contribution to ${meta.groupName}`
  return TX_LABEL[tx.type] || tx.type.replace(/_/g, ' ')
}

function StatusPill({ status }: { status: string }) {
  const tone = status === 'COMPLETED' ? 'success' : status === 'FAILED' ? 'danger' : 'warn'
  return <Pill tone={tone}>{status === 'COMPLETED' ? 'Successful' : status.charAt(0) + status.slice(1).toLowerCase()}</Pill>
}

// ── Receipt modal ──────────────────────────────────────────────
function ReceiptModal({ tx, onClose }: { tx: Transaction | null; onClose: () => void }) {
  const { showToast } = useUIStore()
  const [reporting, setReporting] = useState(false)
  const [issueText, setIssueText] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [sent, setSent] = useState(false)
  const [busyAction, setBusyAction] = useState<'' | 'pdf' | 'img'>('')

  useEffect(() => { setReporting(false); setIssueText(''); setSent(false) }, [tx?.id])

  if (!tx) return null
  const isCredit = TX_CREDIT.has(tx.type)
  const meta = (tx as any).metadata || {}
  // what this money was for: the group, the product or plan, or the bank for a withdrawal
  const purpose = (() => {
    const desc = (tx as any).description as string | undefined
    if (meta.groupName) return (tx.type === 'PAYOUT' ? 'Payout from group: ' : 'Contribution to group: ') + meta.groupName
    if (tx.type === 'WITHDRAWAL' && meta.bankName) return 'Withdrawal to ' + meta.bankName
    if (desc) return desc
    return describe(tx)
  })()
  const maskAcc = (a: string) => a ? a.slice(0,3) + '****' + a.slice(-3) : '—'
  const accountDisplay = meta.accountLast4 ? `••••${meta.accountLast4}` : meta.accountNumber ? maskAcc(meta.accountNumber) : '—'
  const feeVal = tx.fee ? Number(tx.fee) : 0
  const rows = [
    { label: 'Transaction ID', val: tx.id },
    { label: 'Reference',      val: tx.reference || '—' },
    { label: 'Type',           val: tx.type.replace(/_/g,' ') },
    { label: 'For',            val: purpose },
    ...(meta.orderNumber ? [{ label: 'Plan number', val: String(meta.orderNumber) }] : []),
    { label: 'Amount',         val: `${isCredit ? '+' : '-'}₦${tx.amount.toLocaleString()}` },
    { label: 'Status',         val: tx.status },
    { label: 'Date & time',    val: dayjs(tx.createdAt).format('MMM D, YYYY h:mm A') },
    ...(tx.type === 'WITHDRAWAL' ? [
      { label: 'Bank',           val: meta.bankName || '—' },
      { label: 'Account number', val: accountDisplay },
      { label: 'Recipient',      val: meta.accountName || '—' },
      { label: 'Fee',            val: feeVal ? `₦${feeVal.toLocaleString()}` : '₦0' },
    ] : []),
  ]

  // ── Receipts: print as PDF or save as an image. Each one carries a verification link ──
  // Ask the server for this receipt's verification code. Without it, no receipt is issued.
  const getVerify = async (): Promise<{ code: string; url: string } | null> => {
    try {
      const res = await api.get('/receipts/' + tx.id + '/code')
      const body: any = res.data
      const d = body?.data ?? body
      if (!d?.code) throw new Error('no code')
      return { code: d.code, url: window.location.origin + '/verify-receipt/' + d.code }
    } catch {
      showToast('Could not create a verifiable receipt. Check your connection and try again.', 'error')
      return null
    }
  }

  const statusText = tx.status === 'COMPLETED' ? 'Successful' : tx.status.charAt(0) + tx.status.slice(1).toLowerCase()
  const moneyText = (isCredit ? '+' : '-') + '₦' + tx.amount.toLocaleString()
  const VERIFY_NOTE = 'Only trust this receipt if every detail on that page matches it. Receipts can be copied or edited, so always check before handing over goods or money.'

  const printReceipt = async () => {
    if (busyAction) return
    setBusyAction('pdf')
    const v = await getVerify()
    if (!v) { setBusyAction(''); return }

    const esc = (x: any) => String(x ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
    const rowsHtml = rows.map(r => '<tr><td class="l">' + esc(r.label) + '</td><td class="v">' + esc(r.val) + '</td></tr>').join('')
    const html =
      '<!doctype html><html><head><meta charset="utf-8"><title>TAREVA receipt</title><style>' +
      '@page{size:A4;margin:16mm}' +
      '*{box-sizing:border-box}' +
      'body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif;color:#111;-webkit-print-color-adjust:exact;print-color-adjust:exact}' +
      '.wm{position:fixed;top:50%;left:50%;transform:translate(-50%,-50%) rotate(-30deg);font-size:110px;font-weight:800;letter-spacing:10px;color:rgba(27,92,60,0.09);white-space:nowrap;z-index:0;pointer-events:none}' +
      '.page{position:relative;z-index:1;max-width:560px;margin:0 auto}' +
      '.logo{text-align:center;margin-bottom:8px}.logo img{height:90px;width:auto}' +
      'h1{text-align:center;font-size:18px;margin:6px 0 18px;color:#1B5C3C}' +
      '.amt{text-align:center;margin-bottom:18px}.amt small{display:block;font-size:11px;letter-spacing:.12em;text-transform:uppercase;color:#888}.amt b{font-size:34px}' +
      '.st{display:inline-block;margin-top:6px;padding:3px 10px;border-radius:99px;background:#E7F5EC;color:#1B5C3C;font-size:12px;font-weight:600}' +
      'table{width:100%;border-collapse:collapse}td{padding:9px 4px;border-bottom:1px solid #e5e5e5;font-size:13px;vertical-align:top}' +
      '.l{color:#777;width:38%}.v{text-align:right;font-weight:600;word-break:break-all}' +
      '.ver{margin-top:22px;padding:12px 14px;border:1px dashed #1B5C3C;border-radius:8px;font-size:11px;color:#333;line-height:1.6}.u{color:#1B5C3C;font-weight:700;word-break:break-all}' +
      '.foot{margin-top:18px;text-align:center;font-size:11px;color:#888;line-height:1.6}' +
      '</style></head><body>' +
      '<div class="wm">TAREVA</div><div class="page">' +
      '<div class="logo"><img id="lg" src="' + RECEIPT_LOGO + '" alt="TAREVA"></div>' +
      '<h1>Transaction receipt</h1>' +
      '<div class="amt"><small>' + (isCredit ? 'Money in' : 'Money out') + '</small><b>' + esc(moneyText) + '</b><br><span class="st">' + esc(statusText) + '</span></div>' +
      '<table>' + rowsHtml + '</table>' +
      '<div class="ver"><b>Verify this receipt</b><br>Open this link to see the real record in TAREVA:<br><span class="u">' + esc(v.url) + '</span><br>' + esc(VERIFY_NOTE) + '</div>' +
      '<div class="foot">Generated on ' + esc(dayjs().format('MMM D, YYYY h:mm A')) + '.<br>Issued electronically by TAREVA.</div>' +
      '</div></body></html>'

    const frame = document.createElement('iframe')
    frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0'
    document.body.appendChild(frame)
    const doc = frame.contentWindow?.document
    if (!doc) { showToast('Could not open the print view', 'error'); frame.remove(); setBusyAction(''); return }
    doc.open(); doc.write(html); doc.close()

    let done = false
    const go = () => {
      if (done) return
      done = true
      try { frame.contentWindow?.focus(); frame.contentWindow?.print() }
      catch { showToast('Could not print this receipt', 'error') }
      setBusyAction('')
      setTimeout(() => frame.remove(), 60000)
    }
    // wait for the logo so it is on the page when printing
    const img = doc.getElementById('lg') as HTMLImageElement | null
    if (img && !img.complete) { img.onload = go; img.onerror = go; setTimeout(go, 4000) }
    else setTimeout(go, 300)
  }

  const loadImage = (src: string): Promise<HTMLImageElement | null> =>
    new Promise(resolve => {
      const img = new Image()
      img.crossOrigin = 'anonymous'
      img.onload = () => resolve(img)
      img.onerror = () => resolve(null)
      img.src = src
    })

  const saveReceiptImage = async () => {
    if (busyAction) return
    setBusyAction('img')
    const v = await getVerify()
    if (!v) { setBusyAction(''); return }
    try {
      const W = 800, PAD = 48, SCALE = 2, LABEL_W = 210, ROW_LH = 26
      const FONT = 'Arial, Helvetica, sans-serif'
      const VALUE_MAX = W - PAD * 2 - LABEL_W
      const mctx = document.createElement('canvas').getContext('2d') as CanvasRenderingContext2D

      // split text into lines that fit a width (long ids are broken so nothing runs off the page)
      const wrap = (ctx: CanvasRenderingContext2D, text: string, maxW: number): string[] => {
        const out: string[] = []
        let line = ''
        for (const w of String(text).split(' ')) {
          const test = line ? line + ' ' + w : w
          if (ctx.measureText(test).width <= maxW) { line = test; continue }
          if (line) { out.push(line); line = '' }
          if (ctx.measureText(w).width <= maxW) { line = w; continue }
          let chunk = ''
          for (const ch of w) {
            if (ctx.measureText(chunk + ch).width > maxW && chunk) { out.push(chunk); chunk = ch } else chunk += ch
          }
          line = chunk
        }
        if (line) out.push(line)
        return out.length ? out : ['']
      }
      const box = (ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) => {
        ctx.beginPath()
        ctx.moveTo(x + r, y); ctx.lineTo(x + w - r, y); ctx.quadraticCurveTo(x + w, y, x + w, y + r)
        ctx.lineTo(x + w, y + h - r); ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h)
        ctx.lineTo(x + r, y + h); ctx.quadraticCurveTo(x, y + h, x, y + h - r)
        ctx.lineTo(x, y + r); ctx.quadraticCurveTo(x, y, x + r, y); ctx.closePath()
      }

      // measure first so the picture is exactly as tall as it needs to be
      mctx.font = 'bold 20px ' + FONT
      const blocks = rows.map(r => ({ label: r.label, lines: wrap(mctx, String(r.val), VALUE_MAX) }))
      mctx.font = 'bold 16px ' + FONT
      const urlLines = wrap(mctx, v.url, W - PAD * 2 - 32)
      mctx.font = '14px ' + FONT
      const noteLines = wrap(mctx, VERIFY_NOTE, W - PAD * 2 - 32)
      const rowsH = blocks.reduce((h, b) => h + b.lines.length * ROW_LH + 20, 0)
      const boxTop = 360 + rowsH + 30
      const noteY0 = boxTop + 56 + (urlLines.length - 1) * 22 + 28
      const boxH = (noteY0 - boxTop) + (noteLines.length - 1) * 20 + 18
      const H = boxTop + boxH + 64

      const canvas = document.createElement('canvas')
      canvas.width = W * SCALE
      canvas.height = H * SCALE
      const ctx = canvas.getContext('2d') as CanvasRenderingContext2D
      ctx.scale(SCALE, SCALE)
      ctx.fillStyle = '#ffffff'
      ctx.fillRect(0, 0, W, H)

      // TAREVA watermark behind everything
      ctx.save()
      ctx.translate(W / 2, H / 2); ctx.rotate(-Math.PI / 6)
      ctx.font = 'bold 150px ' + FONT; ctx.fillStyle = 'rgba(27,92,60,0.09)'
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle'
      ctx.fillText('TAREVA', 0, 0)
      ctx.restore()
      ctx.textBaseline = 'alphabetic'

      // logo at the top
      const logo = await loadImage(RECEIPT_LOGO)
      if (logo) { const lh = 100; const lw = (logo.width / logo.height) * lh; ctx.drawImage(logo, (W - lw) / 2, 28, lw, lh) }
      else { ctx.font = 'bold 40px ' + FONT; ctx.fillStyle = '#1B5C3C'; ctx.textAlign = 'center'; ctx.fillText('TAREVA', W / 2, 90) }

      ctx.textAlign = 'center'
      ctx.fillStyle = '#1B5C3C'; ctx.font = 'bold 22px ' + FONT; ctx.fillText('Transaction receipt', W / 2, 172)
      ctx.fillStyle = '#888888'; ctx.font = '600 14px ' + FONT; ctx.fillText(isCredit ? 'MONEY IN' : 'MONEY OUT', W / 2, 214)
      ctx.fillStyle = '#111111'; ctx.font = 'bold 46px ' + FONT; ctx.fillText(moneyText, W / 2, 268)
      ctx.font = '600 15px ' + FONT
      const pw = ctx.measureText(statusText).width + 28
      ctx.fillStyle = '#E7F5EC'; box(ctx, (W - pw) / 2, 286, pw, 30, 15); ctx.fill()
      ctx.fillStyle = '#1B5C3C'; ctx.fillText(statusText, W / 2, 307)

      // the details
      let y = 360
      ctx.strokeStyle = '#e5e5e5'; ctx.lineWidth = 1
      for (const b of blocks) {
        ctx.textAlign = 'left'; ctx.fillStyle = '#777777'; ctx.font = '16px ' + FONT
        ctx.fillText(b.label, PAD, y + 26)
        ctx.textAlign = 'right'; ctx.fillStyle = '#111111'; ctx.font = 'bold 20px ' + FONT
        b.lines.forEach((ln, i) => ctx.fillText(ln, W - PAD, y + 26 + i * ROW_LH))
        y += b.lines.length * ROW_LH + 20
        ctx.beginPath(); ctx.moveTo(PAD, y); ctx.lineTo(W - PAD, y); ctx.stroke()
      }

      // how to verify it
      ctx.setLineDash([6, 4]); ctx.strokeStyle = '#1B5C3C'; ctx.lineWidth = 1.5
      box(ctx, PAD, boxTop, W - PAD * 2, boxH, 10); ctx.stroke()
      ctx.setLineDash([])
      ctx.textAlign = 'left'
      ctx.fillStyle = '#1B5C3C'; ctx.font = 'bold 17px ' + FONT; ctx.fillText('Verify this receipt', PAD + 16, boxTop + 30)
      ctx.font = 'bold 16px ' + FONT
      urlLines.forEach((ln, i) => ctx.fillText(ln, PAD + 16, boxTop + 56 + i * 22))
      ctx.fillStyle = '#333333'; ctx.font = '14px ' + FONT
      noteLines.forEach((ln, i) => ctx.fillText(ln, PAD + 16, noteY0 + i * 20))

      ctx.textAlign = 'center'; ctx.fillStyle = '#888888'; ctx.font = '13px ' + FONT
      ctx.fillText('Generated on ' + dayjs().format('MMM D, YYYY h:mm A') + ' · Issued electronically by TAREVA', W / 2, boxTop + boxH + 38)

      const blob: Blob | null = await new Promise(resolve => canvas.toBlob(b => resolve(b), 'image/png'))
      if (!blob) throw new Error('no image')
      const href = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = href
      a.download = 'TAREVA-receipt-' + String(tx.reference || tx.id).slice(-8) + '.png'
      document.body.appendChild(a); a.click(); a.remove()
      setTimeout(() => URL.revokeObjectURL(href), 10000)
      showToast('Receipt image saved', 'success')
    } catch {
      showToast('Could not save the image. Try Print or PDF instead.', 'error')
    } finally {
      setBusyAction('')
    }
  }

  const submitIssue = async () => {
    if (!issueText.trim()) { showToast('Tell us what happened first', 'error'); return }
    setSubmitting(true)
    try {
      const details = rows.map(r => `${r.label}: ${r.val}`).join('\n')
      await supportApi.createTicket({
        subject: `Issue with transaction ${tx.id}`,
        message: `${issueText.trim()}\n\n— Transaction details —\n${details}`,
        priority: 'MEDIUM',
      })
      setSent(true)
      showToast('Sent to customer care', 'success')
    } catch (err: any) {
      showToast(err?.response?.data?.message || 'Could not send report', 'error')
    } finally { setSubmitting(false) }
  }

  return (
    <Modal open={!!tx} onClose={onClose} title="Receipt" size="sm"
      footer={
        sent ? <Button onClick={onClose}>Close</Button>
        : reporting ? (<><Button variant="secondary" onClick={() => setReporting(false)}>Back</Button><Button onClick={submitIssue} loading={submitting}>Send to customer care</Button></>)
        : (<><Button variant="secondary" onClick={() => setReporting(true)}>Report an issue</Button><Button onClick={onClose}>Close</Button></>)
      }>
      <div className="space-y-3">
        <div className="text-center py-4">
          <p className={LABEL}>{isCredit ? 'Money in' : 'Money out'}</p>
          <p className="text-[30px] font-semibold text-ink tabular-nums tracking-tight mt-1">{isCredit ? '+' : '-'}₦{tx.amount.toLocaleString()}</p>
          <div className="mt-2.5"><StatusPill status={tx.status} /></div>
        </div>
        <div className="bg-warm rounded-lg p-4 space-y-2.5">
          {rows.map(r => (
            <div key={r.label} className="flex justify-between gap-4">
              <span className="text-[12px] text-mist flex-shrink-0">{r.label}</span>
              <span className="text-[12px] font-medium text-ink text-right break-all">{r.val}</span>
            </div>
          ))}
        </div>
        {!sent && !reporting && (
          <div className="space-y-1.5">
            <div className="grid grid-cols-2 gap-2">
              <button type="button" disabled={!!busyAction} onClick={printReceipt}
                className="h-10 rounded-lg border border-black/[0.1] bg-white text-[12px] font-semibold text-dim hover:bg-warm disabled:opacity-60 transition-colors">
                {busyAction === 'pdf' ? 'Preparing…' : 'Print / save PDF'}
              </button>
              <button type="button" disabled={!!busyAction} onClick={saveReceiptImage}
                className="h-10 rounded-lg border border-black/[0.1] bg-white text-[12px] font-semibold text-dim hover:bg-warm disabled:opacity-60 transition-colors">
                {busyAction === 'img' ? 'Saving…' : 'Save as image'}
              </button>
            </div>
            <p className="text-[11px] text-mist text-center">Every receipt has a link anyone can open to check it is real.</p>
          </div>
        )}
        {sent ? (
          <div className="bg-emerald-50 border border-emerald-100 rounded-lg p-4 text-center">
            <p className="text-[13px] font-semibold text-emerald-700">Report sent</p>
            <p className="text-[11px] text-emerald-600 mt-1">Customer care has this transaction's details and will follow up by email.</p>
          </div>
        ) : reporting ? (
          <div className="space-y-2">
            <label className="text-[12px] font-semibold text-dim">What happened?</label>
            <textarea autoFocus rows={4} value={issueText} onChange={e => setIssueText(e.target.value)}
              placeholder="e.g. Money was deducted but my wallet wasn't credited…"
              className={`${FIELD} resize-none`}/>
            <p className="text-[11px] text-mist">The transaction details above are sent along with your message automatically.</p>
          </div>
        ) : null}
      </div>
    </Modal>
  )
}

// ── Payment verify hook ────────────────────────────────────────
function usePaymentVerify() {
  const [searchParams] = useSearchParams()
  const navigate = useNavigate()
  const { showToast } = useUIStore()
  const [verifying, setVerifying] = useState(false)
  const verifyCalledRef = useRef(false)
  useEffect(() => {
    const reference = searchParams.get('reference') || searchParams.get('trxref')
    if (!reference || verifyCalledRef.current) return
    verifyCalledRef.current = true
    setVerifying(true)
    paymentsApi.verify(reference, 'paystack')
      .then(() => { showToast('Payment verified — wallet funded!', 'success'); navigate('/wallet', { replace: true }) })
      .catch(() => { showToast('Verification failed. Contact support if funds were deducted.', 'error'); navigate('/wallet', { replace: true }) })
      .finally(() => setVerifying(false))
  }, [searchParams])
  return { verifying }
}

// ── Set PIN modal ──────────────────────────────────────────────
function SetPinModal({ open, onClose, onSuccess }: { open: boolean; onClose: () => void; onSuccess: () => void }) {
  const { showToast } = useUIStore()
  const { setUser, user } = useAuthStore()
  const [loading, setLoading] = useState(false)
  const { register, handleSubmit, formState: { errors }, reset } = useForm<SetPinData>({ resolver: zodResolver(setPinSchema) })
  const onSubmit = async (data: SetPinData) => {
    setLoading(true)
    try { await authApi.setTransactionPin(data.pin); showToast('Transaction PIN set', 'success'); if (user) setUser({ ...user, hasTransactionPin: true }); reset(); onSuccess(); onClose() }
    catch (err: any) { showToast(err?.response?.data?.message || 'Failed to set PIN', 'error') }
    finally { setLoading(false) }
  }
  return (
    <Modal open={open} onClose={onClose} title="Set transaction PIN" size="sm"
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button onClick={handleSubmit(onSubmit)} loading={loading}>Set PIN</Button></>}>
      <div className="space-y-4">
        <div className="bg-amber-50 border border-amber-100 rounded-lg p-4">
          <p className="text-[13px] font-semibold text-amber-800">Required for all payments</p>
          <p className="text-[12px] text-amber-600 mt-1">You'll enter this 4-digit PIN every time you make a contribution or withdrawal.</p>
        </div>
        <Input label="4-digit PIN" type="password" maxLength={4} placeholder="••••" error={errors.pin?.message} {...register('pin')}/>
        <Input label="Confirm PIN" type="password" maxLength={4} placeholder="••••" error={errors.confirmPin?.message} {...register('confirmPin')}/>
      </div>
    </Modal>
  )
}

// ── Change PIN modal ───────────────────────────────────────────
type ChangePinStep = 'password' | 'otp'
function ChangePinModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { showToast } = useUIStore()
  const { user } = useAuthStore()
  const [step, setStep]           = useState<ChangePinStep>('password')
  const [loading, setLoading]     = useState(false)
  const [verifying, setVerifying] = useState(false)
  const [sendingOtp, setSendingOtp] = useState(false)
  const [resending, setResending] = useState(false)
  const [password, setPassword]   = useState('')
  const [passwordError, setPasswordError] = useState('')
  const { register, handleSubmit, formState: { errors }, reset } = useForm<ChangePinData>({ resolver: zodResolver(changePinSchema) })

  const sendOtp = async () => {
    setSendingOtp(true)
    try { await authApi.sendPinChangeOtp(); setStep('otp'); showToast(`Code sent to ${user?.email}`, 'success') }
    catch (err: any) { showToast(err?.response?.data?.message || 'Could not send code', 'error') }
    finally { setSendingOtp(false) }
  }
  const verifyPassword = async () => {
    if (!password) { setPasswordError('Enter your password'); return }
    setVerifying(true); setPasswordError('')
    try { await authApi.verifyPassword(password); await sendOtp() }
    catch (err: any) { setPasswordError(err?.response?.data?.message || 'Incorrect password') }
    finally { setVerifying(false) }
  }
  const resendOtp = async () => {
    setResending(true)
    try { await authApi.sendPinChangeOtp(); showToast(`Code resent to ${user?.email}`, 'success') }
    catch (err: any) { showToast(err?.response?.data?.message || 'Could not resend code', 'error') }
    finally { setResending(false) }
  }
  const handleClose = () => { reset(); setStep('password'); setPassword(''); setPasswordError(''); onClose() }
  const onSubmit = async (data: ChangePinData) => {
    setLoading(true)
    try { await authApi.changePinWithOtp({ otp: data.otp, newPin: data.newPin }); showToast('PIN changed', 'success'); handleClose() }
    catch (err: any) { showToast(err?.response?.data?.message || 'Failed', 'error') }
    finally { setLoading(false) }
  }

  return (
    <Modal open={open} onClose={handleClose} title="Change transaction PIN" size="sm"
      footer={<>
        <Button variant="secondary" onClick={handleClose}>Cancel</Button>
        {step === 'password'
          ? <Button onClick={verifyPassword} loading={verifying || sendingOtp}>Continue</Button>
          : <Button onClick={handleSubmit(onSubmit)} loading={loading}>Change PIN</Button>}
      </>}>
      <div className="space-y-4">
        {step === 'password' ? (
          <>
            <div className="bg-warm border border-black/[0.06] rounded-lg p-4">
              <p className="text-[13px] font-semibold text-ink">Security check required</p>
              <p className="text-[12px] text-dim mt-1">Enter your account password. We'll then email you a one-time code to confirm the change.</p>
            </div>
            <Input label="Password" type="password" placeholder="••••••••" value={password}
              onChange={e => setPassword(e.target.value)} error={passwordError}
              onKeyDown={e => { if (e.key === 'Enter') verifyPassword() }}/>
          </>
        ) : (
          <>
            <div className="bg-warm border border-black/[0.06] rounded-lg p-4">
              <p className="text-[13px] font-semibold text-ink">Enter the code we emailed you</p>
              <p className="text-[12px] text-dim mt-1">Sent to <strong>{user?.email}</strong>. Didn't get it?{' '}
                <button type="button" onClick={resendOtp} disabled={resending} className="font-semibold text-ink hover:text-brand disabled:opacity-50">
                  {resending ? 'Resending…' : 'Resend'}
                </button>
              </p>
            </div>
            <Input label="OTP code" placeholder="Enter code from email" error={errors.otp?.message} {...register('otp')}/>
            <Input label="New 4-digit PIN" type="password" maxLength={4} placeholder="••••" error={errors.newPin?.message} {...register('newPin')}/>
            <Input label="Confirm new PIN" type="password" maxLength={4} placeholder="••••" error={errors.confirmPin?.message} {...register('confirmPin')}/>
          </>
        )}
      </div>
    </Modal>
  )
}

// ── Withdraw modal (saved bank accounts + transaction PIN) ─────
interface SavedAccount {
  id: string; bankName: string; accountName: string; last4: string
  isDefault: boolean; usableAfter: string
}
const hoursLeft = (iso: string) => Math.ceil((new Date(iso).getTime() - Date.now()) / 3600_000)

function WithdrawModal({ open, onClose, onSuccess }: { open: boolean; onClose: () => void; onSuccess: () => void }) {
  const { showToast } = useUIStore()
  const navigate = useNavigate()
  const { user } = useAuthStore()

  const [accounts, setAccounts]       = useState<SavedAccount[]>([])
  const [loadingAcc, setLoadingAcc]   = useState(false)
  const [accountId, setAccountId]     = useState('')
  const [amount, setAmount]           = useState('')
  const [amountError, setAmountError] = useState('')
  const [pin, setPin]                 = useState('')
  const [pinError, setPinError]       = useState('')
  const [fees, setFees]               = useState<any>(null)
  const [submitting, setSubmitting]   = useState(false)
  const [step, setStep]               = useState<'form' | 'confirm'>('form')
  const amountNum = Number(amount)

  // Load the user's saved bank accounts each time the modal opens.
  useEffect(() => {
    if (!open) return
    setLoadingAcc(true)
    api.get('/bank-accounts')
      .then(res => {
        const body: any = res.data
        const list: SavedAccount[] = Array.isArray(body) ? body : Array.isArray(body?.data) ? body.data : []
        setAccounts(list)
        const ready = list.find(a => a.isDefault && hoursLeft(a.usableAfter) <= 0) ?? list.find(a => hoursLeft(a.usableAfter) <= 0)
        setAccountId(ready?.id ?? list[0]?.id ?? '')
      })
      .catch(() => showToast('Could not load your bank accounts', 'error'))
      .finally(() => setLoadingAcc(false))
  }, [open])

  // Debounced fee lookup; token discards stale responses.
  const feesTokenRef = useRef(0)
  useEffect(() => {
    if (!amountNum || amountNum < 500) { setFees(null); return }
    const token = ++feesTokenRef.current
    const handle = setTimeout(() => {
      paymentsApi.getWithdrawalFees(amountNum)
        .then(res => {
          if (feesTokenRef.current !== token) return
          const d = (res as any).data
          setFees(d?.breakdown ? d : d?.data ?? null)
        })
        .catch(() => { if (feesTokenRef.current === token) setFees(null) })
    }, 350)
    return () => clearTimeout(handle)
  }, [amountNum])

  const selected       = accounts.find(a => a.id === accountId)
  const selectedLocked = !!selected && hoursLeft(selected.usableAfter) > 0
  const hasPin         = !!user?.hasTransactionPin

  const handleClose = () => {
    setAmount(''); setAmountError(''); setPin(''); setPinError(''); setFees(null); setStep('form'); onClose()
  }

  const goConfirm = () => {
    if (!amountNum || amountNum < 500) { setAmountError('Minimum ₦500'); return }
    if (!selected) return
    if (selectedLocked) return
    setAmountError(''); setStep('confirm')
  }

  const submit = async () => {
    if (!/^\d{4}$/.test(pin)) { setPinError('Enter your 4-digit PIN'); return }
    setPinError(''); setSubmitting(true)
    try {
      // 60s timeout: the backend can take 15–20s while it talks to Paystack.
      await api.post('/payments/withdraw', { amount: amountNum, accountId, transactionPin: pin }, { timeout: 60000 })
      showToast('Withdrawal received. It can take up to 2 working days.', 'success')
      handleClose(); onSuccess()
    } catch (e: any) {
      if (e?.code === 'ECONNABORTED') {
        // The request may still have gone through. Don't claim failure.
        showToast('This is taking longer than usual. Check your transaction history before trying again.', 'error')
        handleClose(); onSuccess()
        return
      }
      const msg = e?.response?.data?.message || 'Withdrawal failed'
      const msgText = Array.isArray(msg) ? msg[0] : msg
      showToast(msgText, 'error')
      setPin('')
      if (String(msgText).includes('KYC_REQUIRED')) {
        handleClose()
        navigate(KYC_ROUTE)
      } else if (e?.response?.status === 403) setPinError('Incorrect PIN')
      else setStep('form')
    } finally { setSubmitting(false) }
  }

  const noAccounts = !loadingAcc && accounts.length === 0

  return (
    <Modal open={open} onClose={handleClose} title={step === 'confirm' ? 'Confirm withdrawal' : 'Withdraw funds'} size="sm"
      footer={
        <>
          <Button variant="secondary" onClick={step === 'confirm' ? () => { setStep('form'); setPin(''); setPinError('') } : handleClose}>
            {step === 'confirm' ? 'Back' : 'Cancel'}
          </Button>
          {step === 'form'
            ? <Button onClick={goConfirm} disabled={noAccounts || loadingAcc || !selected || selectedLocked}>Continue</Button>
            : <Button onClick={submit} loading={submitting} disabled={!hasPin || pin.length !== 4}>Confirm withdrawal</Button>}
        </>
      }>
      {step === 'form' ? (
        <div className="space-y-4">
          <Input label="Amount (₦)" type="number" placeholder="5000" value={amount}
            onChange={e => { setAmount(e.target.value); setAmountError('') }} error={amountError}/>

          {fees && (
            <div className="bg-warm rounded-lg p-3.5 space-y-1.5">
              {fees.breakdown?.map((b: any) => (
                <div key={b.label} className="flex justify-between text-[12px]">
                  <span className="text-mist">{b.label}</span>
                  <span className={`font-medium tabular-nums ${b.amount < 0 ? 'text-red-500' : 'text-ink'}`}>
                    {b.amount < 0 ? '-' : ''}₦{Math.abs(b.amount).toLocaleString()}
                  </span>
                </div>
              ))}
            </div>
          )}

          <div>
            <p className="text-[12px] font-semibold text-dim mb-2">Withdraw to</p>
            {loadingAcc ? (
              <Skeleton className="h-14 w-full rounded-lg"/>
            ) : noAccounts ? (
              <div className="bg-amber-50 border border-amber-100 rounded-lg p-4">
                <p className="text-[13px] font-semibold text-amber-800">No bank account saved yet</p>
                <p className="text-[12px] text-amber-600 mt-1">For your security, you can only withdraw to a bank account you've added to your profile, in your own name.</p>
                <button type="button" onClick={() => { handleClose(); navigate('/profile') }}
                  className="mt-3 h-8 px-4 rounded-lg bg-amber-600 text-white text-[12px] font-semibold hover:bg-amber-700">
                  Add bank account
                </button>
              </div>
            ) : (
              <div className="space-y-2">
                {accounts.map(a => {
                  const hold = hoursLeft(a.usableAfter)
                  const isSel = a.id === accountId
                  return (
                    <button key={a.id} type="button" onClick={() => setAccountId(a.id)}
                      className={`w-full text-left rounded-lg border p-3 flex items-center gap-3 transition-colors ${isSel ? 'border-brand bg-brand-pale/40' : 'border-black/[0.09] hover:bg-warm'}`}>
                      <span className={`w-4 h-4 rounded-full border-2 flex-shrink-0 ${isSel ? 'border-brand bg-brand' : 'border-stone'}`}/>
                      <span className="min-w-0 flex-1">
                        <span className="block text-[13px] font-semibold text-ink truncate">{a.bankName} ••••{a.last4}</span>
                        <span className="block text-[11px] text-mist truncate">{a.accountName}</span>
                      </span>
                      {hold > 0 && <span className="text-[9px] font-bold uppercase text-amber-700 bg-amber-100 px-2 py-1 rounded-md whitespace-nowrap">Ready in {hold}h</span>}
                      {a.isDefault && hold <= 0 && <span className="text-[9px] font-bold uppercase text-emerald-700 bg-emerald-100 px-2 py-1 rounded-md">Default</span>}
                    </button>
                  )
                })}
                {selectedLocked && (
                  <p className="text-[11px] text-amber-700">This account was added recently and can receive withdrawals in about {hoursLeft(selected!.usableAfter)}h. Pick another account or try again later.</p>
                )}
              </div>
            )}
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          <div className="bg-warm rounded-lg p-4 space-y-2.5">
            {[
              { label: 'Account name', val: selected?.accountName || '—' },
              { label: 'Bank',         val: selected ? `${selected.bankName} ••••${selected.last4}` : '—' },
              { label: 'Amount',       val: `₦${amountNum.toLocaleString()}` },
              { label: 'You receive',  val: fees ? `₦${fees.youWillReceive?.toLocaleString()}` : '—' },
              { label: 'Fees',         val: fees?.totalFees ? `₦${Number(fees.totalFees).toLocaleString()}` : '₦0' },
            ].map(r => (
              <div key={r.label} className="flex justify-between text-[13px]">
                <span className="text-mist">{r.label}</span>
                <span className="font-semibold text-ink">{r.val}</span>
              </div>
            ))}
          </div>

          {hasPin ? (
            <Input label="Transaction PIN" type="password" maxLength={4} placeholder="••••" value={pin}
              onChange={e => { setPin(e.target.value.replace(/\D/g, '')); setPinError('') }} error={pinError}
              onKeyDown={e => { if (e.key === 'Enter' && pin.length === 4) submit() }}/>
          ) : (
            <div className="bg-amber-50 border border-amber-100 rounded-lg p-4">
              <p className="text-[13px] font-semibold text-amber-800">Set your transaction PIN first</p>
              <p className="text-[12px] text-amber-600 mt-1">You need a PIN to confirm withdrawals. Close this and tap "Set PIN" on the wallet page.</p>
            </div>
          )}

          <p className="text-[12px] text-mist">Withdrawals usually arrive within minutes, but can take up to 2 working days. This cannot be undone.</p>
        </div>
      )}
    </Modal>
  )
}

// ── Outstanding debts ──────────────────────────────────────────
function DebtsSection({ onSettled }: { onSettled: () => void }) {
  const { showToast } = useUIStore()
  const [debts, setDebts]         = useState<any[] | null>(null)
  const [loading, setLoading]     = useState(true)
  const [settlingId, setSettlingId] = useState<string | null>(null)

  const loadDebts = () => {
    setLoading(true)
    kycApi.getDebts()
      .then(res => setDebts((res.data as any)?.data || res.data || []))
      .catch(() => setDebts([]))
      .finally(() => setLoading(false))
  }
  useEffect(() => { loadDebts() }, [])

  const outstanding = (debts || []).filter(d => d.status === 'OUTSTANDING')
  const handleSettle = async (debtId: string) => {
    setSettlingId(debtId)
    try { await kycApi.settleDebt(debtId); showToast('Debt settled', 'success'); loadDebts(); onSettled() }
    catch (err: any) { showToast(err?.response?.data?.message || 'Could not settle this debt', 'error') }
    finally { setSettlingId(null) }
  }
  if (loading || outstanding.length === 0) return null
  const totalOwed = outstanding.reduce((s, d) => s + Number(d.totalOwed), 0)

  return (
    <motion.div className="bg-red-50 border border-red-200 rounded-xl overflow-hidden" initial={{ opacity: 0, y: -8 }} animate={{ opacity: 1, y: 0 }}>
      <div className="px-4 sm:px-5 py-4">
        <p className="text-[13px] sm:text-[14px] font-semibold text-red-800">You have an outstanding debt of ₦{totalOwed.toLocaleString()}</p>
        <p className="text-[12px] text-red-600 mt-0.5">This must be settled before you can join or create another group.</p>
      </div>
      <div className="border-t border-red-100 divide-y divide-red-100">
        {outstanding.map(d => (
          <div key={d.id} className="px-4 sm:px-5 py-3.5 flex items-center justify-between gap-3 flex-wrap">
            <div className="min-w-0">
              <p className="text-[12.5px] font-semibold text-red-800">{d.description || 'Missed contribution'}</p>
              <p className="text-[11px] text-red-500 mt-0.5">₦{Number(d.amount).toLocaleString()} owed + ₦{Number(d.lateFee).toLocaleString()} late fee{d.createdAt ? ` · ${dayjs(d.createdAt).format('MMM D, YYYY')}` : ''}</p>
            </div>
            <div className="flex items-center gap-3 flex-shrink-0">
              <p className="text-[14px] font-semibold text-red-800 tabular-nums">₦{Number(d.totalOwed).toLocaleString()}</p>
              <button onClick={() => handleSettle(d.id)} disabled={settlingId === d.id}
                className="h-8 px-3.5 rounded-lg bg-red-600 text-white text-[12px] font-semibold hover:bg-red-700 disabled:opacity-60 transition-colors">
                {settlingId === d.id ? 'Paying…' : 'Pay from wallet'}
              </button>
            </div>
          </div>
        ))}
      </div>
    </motion.div>
  )
}

// ── Quick operation card ───────────────────────────────────────
function OpCard({ title, sub, icon, onClick }: { title: string; sub: string; icon: React.ReactNode; onClick: () => void }) {
  return (
    <button onClick={onClick} className={`${CARD} text-left p-4 hover:border-brand/40 hover:bg-brand-pale/20 transition-colors`}>
      <div className="w-8 h-8 rounded-lg bg-warm flex items-center justify-center text-brand mb-3">{icon}</div>
      <p className="text-[13px] font-semibold text-ink">{title}</p>
      <p className="text-[11.5px] text-mist mt-0.5 leading-snug">{sub}</p>
    </button>
  )
}
const ico = (d: string) => <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d={d}/></svg>

// ── Main page ──────────────────────────────────────────────────
const PAGE_SIZE = 15
const ALL_SIZE  = 500
const BALANCE_HIDDEN_KEY = 'walletBalanceHidden'

export default function WalletPage() {
  const navigate = useNavigate()
  const [fundOpen,      setFundOpen]      = useState(false)
  const [withdrawOpen,  setWithdrawOpen]  = useState(false)
  const [setPinOpen,    setSetPinOpen]    = useState(false)
  const [changePinOpen, setChangePinOpen] = useState(false)
  const [txType,        setTxType]        = useState('')
  const [page,          setPage]          = useState(1)
  const [showAll,       setShowAll]       = useState(false)
  const [receiptTx,     setReceiptTx]     = useState<Transaction | null>(null)
  const [statementOpen, setStatementOpen] = useState(false)

  const [balanceHidden, setBalanceHidden] = useState(() => localStorage.getItem(BALANCE_HIDDEN_KEY) === 'true')
  const toggleBalance = () => setBalanceHidden(prev => { const next = !prev; localStorage.setItem(BALANCE_HIDDEN_KEY, String(next)); return next })

  const { verifying } = usePaymentVerify()
  const { user }      = useAuthStore()
  const { data: wallet, isLoading: walletLoading, refetch: refetchWallet } = useWallet()
  const { data: txData, isLoading: txLoading } = useWalletTransactions({
    page: showAll ? 1 : page, limit: showAll ? ALL_SIZE : PAGE_SIZE, type: txType || undefined,
  })
  const initPayment = useInitiatePayment()

  const { data: statsData } = useQuery({
    queryKey: ['wallet-stats'],
    queryFn:  () => walletApi.getStats(),
    select:   (res) => (res.data as any)?.data || res.data,
  })

  const { register, handleSubmit, formState: { errors }, reset } = useForm<FundData>({
    resolver: zodResolver(fundSchema), defaultValues: { provider: 'paystack' },
  })

  useEffect(() => { if (!verifying) refetchWallet() }, [verifying])

  const onFund = async (data: FundData) => {
    await initPayment.mutateAsync({ ...data, purpose: 'wallet_funding' })
    setFundOpen(false); reset()
  }

  const transactions: Transaction[] = (txData as any)?.transactions || []
  const pagination = (txData as any)?.pagination
  const w = wallet as any
  const hasPin = user?.hasTransactionPin
  const kycBlocked   = !walletLoading && w?.kycVerified === false
  const openFund     = () => kycBlocked ? navigate(KYC_ROUTE) : setFundOpen(true)
  const openWithdraw = () => kycBlocked ? navigate(KYC_ROUTE) : setWithdrawOpen(true)
  const totalFunded: number = statsData?.totalFunded ?? statsData?.totalDeposited ?? w?.totalFunded ?? w?.totalDeposited ?? 0
  const mask = (v: string) => balanceHidden ? '₦••••••' : v
  const balance = w?.balance ?? 0
  const locked  = w?.lockedBalance ?? 0

  const TX_TYPE_LABELS: Record<string, string> = {
    '': 'All transactions', WALLET_FUNDING: 'Funding', CONTRIBUTION: 'Contributions', PAYOUT: 'Payouts', WITHDRAWAL: 'Withdrawals',
  }

  // every transaction, page by page, for the printed statement
  const loadStatement = async (): Promise<StatementData> => {
    const all: any[] = []
    let current = 1, pages = 1
    do {
      const res: any = await walletApi.getTransactions({ page: current, limit: 100 })
      const data = res?.data?.data ?? res?.data
      all.push(...(data?.transactions || []))
      pages = data?.pagination?.totalPages || 1
      current++
    } while (current <= pages && current <= 100)
    const u = user as any
    return {
      person: { name: [u?.firstName, u?.lastName].filter(Boolean).join(' '), username: u?.username, email: u?.email, balance },
      truncated: pages > 100,
      rows: all.map(tx => ({
        createdAt: tx.createdAt, type: tx.type, status: tx.status, amount: Number(tx.amount),
        description: tx.description || describe(tx), reference: tx.reference, direction: tx.metadata?.direction,
      })),
    }
  }

  return (
    <DashboardLayout title="Wallet" subtitle="Manage your funds securely">
      <div className="w-full max-w-6xl mx-auto p-4 pb-24 sm:p-6 sm:pb-6 space-y-4">

        <DebtsSection onSettled={() => refetchWallet()}/>

        {kycBlocked && (
          <div className="bg-amber-50 border border-amber-200 rounded-lg px-4 py-3 flex items-center justify-between gap-3 flex-wrap">
            <div>
              <p className="text-[13px] font-semibold text-amber-800">Verify your identity</p>
              <p className="text-[12px] text-amber-600 mt-0.5">Complete NIN, BVN and face verification to fund your wallet and withdraw.</p>
            </div>
            <button onClick={() => navigate(KYC_ROUTE)} className="h-8 px-4 rounded-md bg-void text-white text-[12px] font-semibold hover:opacity-90">Verify now</button>
          </div>
        )}

        <AnimatePresence>
          {verifying && (
            <motion.div className={`${CARD} p-4 flex items-center gap-3`}
              initial={{ opacity:0, y:-8 }} animate={{ opacity:1, y:0 }} exit={{ opacity:0, y:-8 }}>
              <div className="w-5 h-5 rounded-full border-2 border-brand border-t-transparent animate-spin flex-shrink-0"/>
              <p className="text-[13px] font-medium text-ink">Verifying your payment…</p>
            </motion.div>
          )}
        </AnimatePresence>

        {!hasPin && (
          <div className="bg-amber-50 border border-amber-200 rounded-lg px-4 py-3 flex items-center justify-between gap-3 flex-wrap">
            <div>
              <p className="text-[13px] font-semibold text-amber-800">Set your transaction PIN</p>
              <p className="text-[12px] text-amber-600 mt-0.5">Required for contributions and withdrawals.</p>
            </div>
            <button onClick={() => setSetPinOpen(true)} className="h-8 px-4 rounded-md bg-void text-white text-[12px] font-semibold hover:opacity-90">Set PIN</button>
          </div>
        )}

        {/* Balance panel */}
        {walletLoading ? <Skeleton className="h-44 w-full rounded-xl"/> : (
          <motion.div {...rise(0)}>
            <RibbonPanel className="px-6 sm:px-8 py-7 sm:py-8">
              <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-6">
                <div className="min-w-0">
                  <p className="text-[10px] font-semibold tracking-[0.14em] uppercase text-white/40">Total wallet balance</p>
                  <div className="flex items-center gap-2 mt-2">
                    <p className="text-[30px] sm:text-[48px] leading-none font-semibold tracking-tight text-white tabular-nums">
                      {balanceHidden
                        ? '••••••'
                        : <><span className="text-white/45 font-normal mr-1">₦</span>{naira(balance)}</>}
                    </p>
                    <button onClick={toggleBalance} aria-label={balanceHidden ? 'Show balance' : 'Hide balance'}
                      className="w-8 h-8 rounded-full flex items-center justify-center text-white/50 hover:text-white hover:bg-white/10 transition-colors">
                      <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        {balanceHidden
                          ? <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M13.875 18.825A10.05 10.05 0 0112 19c-4.478 0-8.268-2.943-9.543-7a9.97 9.97 0 011.563-3.029m5.858.908a3 3 0 114.243 4.243M9.878 9.878l4.242 4.242M3 3l3.59 3.59m0 0A9.953 9.953 0 0112 5c4.478 0 8.268 2.943 9.543 7a10.025 10.025 0 01-4.132 5.411m0 0L21 21"/>
                          : <><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"/><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z"/></>}
                      </svg>
                    </button>
                  </div>
                </div>
                <div className="flex items-center gap-2 flex-wrap">
                  <button onClick={openFund} className={`${BTN_LIME} !h-10 !px-5`}>Fund wallet</button>
                  <button onClick={openWithdraw} className={`${BTN_ON_DARK} !h-10 !px-5`}>Withdraw</button>
                </div>
              </div>
            </RibbonPanel>
          </motion.div>
        )}

        {/* Balance breakdown */}
        {!walletLoading && (
          <motion.section {...rise(1)} className={`${CARD} grid grid-cols-3 divide-x divide-black/[0.06]`}>
            {[
              { label: 'Available',    val: mask(`₦${Math.max(balance - locked, 0).toLocaleString()}`), sub: 'Ready to use' },
              { label: 'Pending lock', val: mask(`₦${locked.toLocaleString()}`), sub: 'Held for group cycles' },
              { label: 'Total funded', val: mask(`₦${totalFunded.toLocaleString()}`), sub: 'Deposited to date' },
            ].map(m => (
              <div key={m.label} className="p-3 sm:p-5 min-w-0">
                <p className={LABEL}>{m.label}</p>
                <p className="text-[14px] sm:text-[22px] font-semibold tracking-tight text-ink tabular-nums mt-2 leading-none break-words">{m.val}</p>
                <p className="text-[11px] text-mist mt-2 hidden sm:block">{m.sub}</p>
              </div>
            ))}
          </motion.section>
        )}
      {!walletLoading && !kycBlocked && <DedicatedAccountCard />}
        {/* Quick operations */}
        <motion.div {...rise(2)}>
          <p className={`${LABEL} mb-2.5`}>Quick operations</p>
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <OpCard title="Fund via Paystack" sub="Instant deposits via bank or card" onClick={openFund}
              icon={ico('M3 10h18M7 15h1m4 0h1m-7 4h12a3 3 0 003-3V8a3 3 0 00-3-3H6a3 3 0 00-3 3v8a3 3 0 003 3z')}/>
            <OpCard title="Withdraw to bank" sub="Send money to your saved bank account" onClick={openWithdraw}
              icon={ico('M12 19l9 2-9-18-9 18 9-2zm0 0v-8')}/>
            <OpCard title="Circle escrow" sub="Check pending locks and releases" onClick={() => navigate('/groups')}
              icon={ico('M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z')}/>
            <OpCard title="Transaction PIN" sub={hasPin ? 'Change your secure verification PIN' : 'Set up your secure verification PIN'}
              onClick={() => hasPin ? setChangePinOpen(true) : setSetPinOpen(true)}
              icon={ico('M15 7a2 2 0 012 2m4 0a6 6 0 01-7.743 5.743L11 17H9v2H7v2H4a1 1 0 01-1-1v-2.586a1 1 0 01.293-.707l5.964-5.964A6 6 0 1121 9z')}/>
          </div>
        </motion.div>

        {/* Ledger */}
        <motion.section {...rise(3)} className={`${CARD} overflow-hidden`}>
          <div className="px-5 py-4 flex items-center justify-between flex-wrap gap-3 border-b border-black/[0.06]">
            <p className="text-[14px] font-semibold text-ink">Transaction ledger</p>
            <div className="flex items-center gap-2">
              <button type="button" onClick={() => setStatementOpen(true)} disabled={walletLoading}
                className="h-8 px-3 rounded-lg bg-void text-white text-[12px] font-semibold whitespace-nowrap hover:opacity-90 disabled:opacity-40">Statement</button>
              <select value={txType} onChange={e => { setTxType(e.target.value); setPage(1); setShowAll(false) }}
                className="h-8 rounded-lg border border-black/[0.1] bg-white px-2 text-[12px] font-medium text-dim outline-none focus:border-brand cursor-pointer">
                {Object.entries(TX_TYPE_LABELS).map(([val, label]) => <option key={val} value={val}>{label}</option>)}
              </select>
            </div>
          </div>

          {txLoading ? (
            <div className="space-y-3 p-4">{[...Array(5)].map((_,i) => <Skeleton key={i} className="h-10 w-full rounded-md"/>)}</div>
          ) : transactions.length === 0 ? (
            <div className="py-14 text-center">
              <p className="text-[13px] text-dim">No transactions yet</p>
              <p className="text-[11.5px] text-mist mt-1">Fund your wallet to get started.</p>
            </div>
          ) : (
            <>
            {/* phones: one card per transaction */}
            <div className="sm:hidden divide-y divide-black/[0.05]">
              {transactions.map(tx => {
                const credit = TX_CREDIT.has(tx.type)
                return (
                  <button key={tx.id} type="button" onClick={() => setReceiptTx(tx)}
                    className="w-full text-left px-4 py-3 flex items-center justify-between gap-3 hover:bg-warm/50 transition-colors">
                    <div className="min-w-0">
                      <p className="text-[13px] font-medium text-ink truncate">{describe(tx)}</p>
                      <p className="text-[11px] text-mist mt-0.5">{dayjs(tx.createdAt).format('MMM D, YYYY · h:mm A')}</p>
                    </div>
                    <div className="text-right flex-shrink-0">
                      <p className={`text-[13px] font-semibold tabular-nums ${credit ? 'text-emerald-700' : 'text-ink'}`}>{credit ? '+' : '-'}₦{tx.amount.toLocaleString()}</p>
                      <div className="mt-1"><StatusPill status={tx.status}/></div>
                    </div>
                  </button>
                )
              })}
            </div>

            {/* tablet and desktop: the table */}
            <div className="hidden sm:block">
            <div className="overflow-x-auto">
              <table className="w-full min-w-[640px]">
                <thead className="bg-warm/60">
                  <tr>{['Type', 'Description', 'Date', 'Status', 'Amount'].map((h, i) => (
                    <th key={h} className={`px-5 py-2.5 ${LABEL} ${i === 4 ? 'text-right' : 'text-left'}`}>{h}</th>
                  ))}</tr>
                </thead>
                <tbody>
                  {transactions.map(tx => {
                    const credit = TX_CREDIT.has(tx.type)
                    return (
                      <tr key={tx.id} onClick={() => setReceiptTx(tx)} className="border-t border-black/[0.05] hover:bg-warm/50 cursor-pointer transition-colors">
                        <td className="px-5 py-3 text-[12px] font-medium whitespace-nowrap">
                          <span className={`inline-flex items-center gap-1.5 ${credit ? 'text-emerald-700' : 'text-dim'}`}>
                            <span className={`w-1.5 h-1.5 rounded-full ${credit ? 'bg-emerald-500' : 'bg-stone'}`} />
                            {credit ? 'Credit' : 'Debit'}
                          </span>
                        </td>
                        <td className="px-5 py-3 text-[12.5px] text-ink">{describe(tx)}</td>
                        <td className="px-5 py-3 text-[11.5px] text-mist font-mono whitespace-nowrap">{dayjs(tx.createdAt).format('MMM D, YYYY · h:mm A')}</td>
                        <td className="px-5 py-3"><StatusPill status={tx.status}/></td>
                        <td className={`px-5 py-3 text-[13px] font-semibold text-right tabular-nums whitespace-nowrap ${credit ? 'text-emerald-700' : 'text-ink'}`}>
                          {credit ? '+' : '-'}₦{tx.amount.toLocaleString()}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
            </div>
            </>
          )}

          {!showAll && pagination && pagination.totalPages > 1 && (
            <div className="px-5 py-3 border-t border-black/[0.05] flex items-center justify-between flex-wrap gap-2">
              <p className="text-[11px] text-mist">Page {pagination.page} of {pagination.totalPages}</p>
              <div className="flex gap-2">
                <button disabled={page === 1} onClick={() => setPage(p => p-1)} className="h-8 px-3 rounded-lg border border-black/[0.1] text-[12px] font-medium text-dim hover:bg-warm disabled:opacity-40">Prev</button>
                <button disabled={page >= pagination.totalPages} onClick={() => setPage(p => p+1)} className="h-8 px-3 rounded-lg border border-black/[0.1] text-[12px] font-medium text-dim hover:bg-warm disabled:opacity-40">Next</button>
              </div>
            </div>
          )}

          {transactions.length > 0 && !txLoading && (
            <div className="px-5 py-3 border-t border-black/[0.05] text-center">
              {showAll
                ? <button onClick={() => { setShowAll(false); setPage(1) }} className="text-[12px] font-medium text-mist hover:text-ink">Show less</button>
                : <button onClick={() => setShowAll(true)} className="text-[12px] font-medium text-brand hover:underline">View all transactions</button>}
            </div>
          )}
        </motion.section>
      </div>

      <Modal open={fundOpen} onClose={() => setFundOpen(false)} title="Fund your wallet" size="sm"
        footer={<><Button variant="secondary" onClick={() => setFundOpen(false)}>Cancel</Button><Button onClick={handleSubmit(onFund)} loading={initPayment.isPending}>Continue to payment</Button></>}>
        <p className="text-[13px] text-dim mb-5">You'll be redirected to Paystack to complete payment. Funds reflect instantly.</p>
        <div className="space-y-4">
          <Input label="Amount (₦)" type="number" placeholder="10000" error={errors.amount?.message} {...register('amount')}/>
          <Select label="Payment provider" options={[{ value: 'paystack', label: 'Paystack — Cards, bank transfer, USSD' }]} error={errors.provider?.message} {...register('provider')}/>
        </div>
      </Modal>

      <WithdrawModal  open={withdrawOpen}  onClose={() => setWithdrawOpen(false)}  onSuccess={() => refetchWallet()}/>
      <SetPinModal    open={setPinOpen}    onClose={() => setSetPinOpen(false)}    onSuccess={() => refetchWallet()}/>
      <ChangePinModal open={changePinOpen} onClose={() => setChangePinOpen(false)}/>
      <ReceiptModal   tx={receiptTx}       onClose={() => setReceiptTx(null)}/>
      <StatementModal open={statementOpen} onClose={() => setStatementOpen(false)} load={loadStatement}/>
    </DashboardLayout>
  )
}