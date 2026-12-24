const fs = require('fs')
const file = 'backend/src/payments/payments.module.ts'
const original = fs.readFileSync(file, 'utf8')
let code = original.replace(/\r\n/g, '\n')
if (code.includes('sendQueuedWithdrawals')) { console.log('Already added'); process.exit() }

function change(pattern, make) {
  if (!pattern.test(code)) { console.log('Not found, nothing changed:', pattern); process.exit(1) }
  code = code.replace(pattern, make)
}

// 1. Low balance: queue instead of rejecting
change(/    if \(paystackBalance !== null && paystackBalance < requiredKobo\) \{[\s\S]*?\n    \}\n/,
  () => '    const queueIt = paystackBalance !== null && paystackBalance < requiredKobo\n')

change(/accountLast4:\s+recipient\.last4,/,
  m => 'queued: queueIt, recipientCode: recipient.recipientCode,\n            ' + m)

change(/\n\s*try \{\n\s*const transferRes = await axios\.post\(\n\s*'https:\/\/api\.paystack\.co\/transfer',\n\s*\{ source: 'balance', amount: Number\(amountAfterKobo\)/,
  m => '\n    if (queueIt) return this.queuedResponse(userId, reference, amountNaira, fees)\n' + m)

change(/const httpStatus = err\.response\?\.status\n/, m => String.raw`if (this.isLowBalance(err)) {
        await this.requeue(reference)
        return this.queuedResponse(userId, reference, amountNaira, fees)
      }

      ` + m)

// 2. The old checker must not refund queued or just-sent withdrawals
change(/for \(const tx of stuck\) \{\n/, m => m + String.raw`      const m: any = tx.metadata || {}
      if (m.queued || (m.sentAt && new Date(m.sentAt) > cutoff)) continue
`)

// 3. Queue helpers and the retry job
change(/  @Cron\(CronExpression\.EVERY_10_MINUTES\)\n  async checkStuckWithdrawals/, m => String.raw`  private isLowBalance(err: any): boolean {
    const d = err.response?.data
    return d?.code === 'insufficient_balance' || /balance is not enough/i.test(d?.message || '')
  }

  private async requeue(reference: string) {
    const tx = await this.prisma.transaction.findFirst({ where: { reference, type: 'WITHDRAWAL' } })
    await this.prisma.transaction.updateMany({
      where: { id: tx.id, status: { in: ['PENDING', 'PROCESSING'] } },
      data:  { status: 'PENDING', metadata: { ...(tx.metadata as any), queued: true } },
    })
  }

  private async queuedResponse(userId: string, reference: string, amountNaira: number, fees: any) {
    const message = 'Withdrawal pending. It can take up to 2 working days.'
    await this.notificationsService.create({
      userId, type: 'SYSTEM', title: 'Withdrawal pending', body: message, data: { reference },
    }).catch((e) => this.logger.error('Queue notification failed', e))
    this.logger.warn('LOW PAYSTACK BALANCE: queued ' + reference + '. Top up now.')
    return {
      success: true, reference, amountRequested: amountNaira,
      platformFee: fees.platformFee, paystackFee: fees.paystackFee,
      amountSent: fees.amountAfterFees, message,
    }
  }

  @Cron(CronExpression.EVERY_10_MINUTES)
  async sendQueuedWithdrawals() {
    const settings = await this.prisma.platformSetting.findFirst({ select: { withdrawalsFrozen: true } })
    if (settings?.withdrawalsFrozen) return

    const pending = await this.prisma.transaction.findMany({
      where: { type: 'WITHDRAWAL', status: 'PENDING' }, orderBy: { createdAt: 'asc' },
    })
    const secretKey = this.configService.get('paystack.secretKey')

    for (const tx of pending) {
      const meta: any = tx.metadata || {}
      if (!meta.queued) continue

      const balance = await this.getPaystackBalanceKobo()
      const need = BigInt(Math.round((meta.amountAfterFees + meta.paystackFee) * 100))
      if (balance === null || balance < need) continue

      // Claim it first so it can never be sent twice
      const claimed = await this.prisma.transaction.updateMany({
        where: { id: tx.id, status: 'PENDING' },
        data:  { status: 'PROCESSING', metadata: { ...meta, queued: false, sentAt: new Date().toISOString() } },
      })
      if (claimed.count === 0) continue

      try {
        const res = await axios.post(
          'https://api.paystack.co/transfer',
          { source: 'balance', amount: Math.round(meta.amountAfterFees * 100), recipient: meta.recipientCode, reason: 'TAREVA withdrawal', reference: tx.reference },
          { headers: { Authorization: 'Bearer ' + secretKey }, timeout: 30000 },
        )
        if (res.data?.data?.status === 'otp')
          await this.refundFailedWithdrawal(tx.userId, tx.amount, tx.reference, 'paystack_otp_required')
      } catch (err) {
        const status = err.response?.status
        if (this.isLowBalance(err) || status === 429) await this.requeue(tx.reference)
        else if (status >= 400 && status < 500)
          await this.refundFailedWithdrawal(tx.userId, tx.amount, tx.reference, 'transfer_rejected')
        else this.logger.error('Queued transfer outcome unknown: ' + tx.reference, err.message)
      }
    }
  }

` + m)

if (original.includes('\r\n')) code = code.replace(/\n/g, '\r\n')
fs.writeFileSync(file, code)
console.log('Queue added')