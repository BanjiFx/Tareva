import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Button, Input, Skeleton } from '@/components/ui'
import { CARD, LABEL, FIELD } from '@/lib/ui'
import api from '@/lib/api'
import { useUIStore } from '@/stores/uiStore'

interface Account { accountNumber: string; accountName: string; bankName: string }
interface Bank { name: string; code: string }

// works whether or not the backend wraps replies in { data: ... }
const unwrap = (body: any) => (body?.data !== undefined ? body.data : body)

export default function DedicatedAccountCard() {
  const { showToast } = useUIStore()
  const [open, setOpen]       = useState(false)
  const [pending, setPending] = useState(false)
  const [saving, setSaving]   = useState(false)
  const [bvn, setBvn]         = useState('')
  const [bankCode, setBankCode]           = useState('')
  const [accountNumber, setAccountNumber] = useState('')

  const { data: account, isLoading, isError } = useQuery({
    queryKey: ['dedicated-account'],
    queryFn: async (): Promise<Account | null> => {
      const d = unwrap((await api.get('/payments/dva')).data)
      return d?.accountNumber ? d : null
    },
    // keep checking while Paystack is creating the account
    refetchInterval: pending ? 5000 : false,
  })

  const { data: banks = [] } = useQuery({
    queryKey: ['paystack-banks'],
    queryFn: async (): Promise<Bank[]> => unwrap((await api.get('/payments/banks')).data) || [],
    enabled: open,
  })

  const create = async () => {
    if (!/^\d{11}$/.test(bvn)) return showToast('BVN must be 11 digits', 'error')
    if (!bankCode) return showToast('Choose your bank', 'error')
    if (!/^\d{10}$/.test(accountNumber)) return showToast('Account number must be 10 digits', 'error')
    setSaving(true)
    try {
      await api.post('/payments/dva', { bvn, bankCode, accountNumber }, { timeout: 60000 })
      setPending(true)
      setOpen(false)
      setBvn('')
    } catch (err: any) {
      const msg = err?.response?.data?.message || 'Could not create account'
      showToast(Array.isArray(msg) ? msg[0] : msg, 'error')
    } finally {
      setSaving(false)
    }
  }

  const copy = async (text: string) => {
    try { await navigator.clipboard.writeText(text); showToast('Account number copied', 'success') }
    catch { showToast('Could not copy. Please copy it by hand.', 'error') }
  }

  if (isLoading) return <Skeleton className="h-24 w-full rounded-xl" />
  if (isError) return null

  return (
    <section className={`${CARD} p-5`}>
      <p className={LABEL}>Add money by bank transfer</p>

      {account ? (
        <div className="mt-3 flex items-center justify-between gap-3 flex-wrap">
          <div>
            <p className="text-[24px] font-semibold text-ink tabular-nums">{account.accountNumber}</p>
            <p className="text-[13px] text-dim">{account.bankName} · {account.accountName}</p>
          </div>
          <Button variant="secondary" onClick={() => copy(account.accountNumber)}>Copy</Button>
        </div>
      ) : pending ? (
        <div className="mt-3 space-y-2">
          <p className="text-[13px] text-dim">Your account number is being created. If it takes more than a few minutes, check your notifications.</p>
          <Button variant="secondary" onClick={() => { setPending(false); setOpen(true) }}>Try again</Button>
        </div>
      ) : !open ? (
        <div className="mt-3 flex items-center justify-between gap-3 flex-wrap">
          <p className="text-[13px] text-dim">Get your own account number for funding your wallet.</p>
          <Button onClick={() => setOpen(true)}>Get account number</Button>
        </div>
      ) : (
        <div className="mt-3 space-y-3 max-w-sm">
          <Input label="BVN" inputMode="numeric" maxLength={11} value={bvn}
            onChange={e => setBvn(e.target.value.replace(/\D/g, ''))} />
          <div>
            <label className="text-[12px] font-semibold text-dim">Your bank</label>
            <select value={bankCode} onChange={e => setBankCode(e.target.value)} className={FIELD}>
              <option value="">Choose a bank</option>
              {banks.map(b => <option key={`${b.code}-${b.name}`} value={b.code}>{b.name}</option>)}
            </select>
          </div>
          <Input label="Your account number" inputMode="numeric" maxLength={10} value={accountNumber}
            onChange={e => setAccountNumber(e.target.value.replace(/\D/g, ''))} />
          <p className="text-[11px] text-mist">Paystack uses these to confirm your identity.</p>
          <div className="flex gap-2">
            <Button variant="secondary" onClick={() => setOpen(false)}>Cancel</Button>
            <Button onClick={create} loading={saving}>Create account</Button>
          </div>
        </div>
      )}
    </section>
  )
}