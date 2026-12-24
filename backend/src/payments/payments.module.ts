// ============================================================
// PAYMENTS MODULE — Paystack only
// ============================================================
// - GroupsService (_executePayoutUnderLock, in groups.module.ts) is
//   the only owner of payout processing.
// - Platform fee is read live from PlatformSetting (1% if missing).
// - Withdrawals require the 4-digit transaction PIN and only go to a
//   bank account the user saved in BankAccountsService.
// - A user is only refunded when Paystack CLEARLY rejected a transfer.
//   Unknown outcomes stay PENDING for the webhook or cron to settle.
// - Platform fee is credited only after the transfer SUCCEEDS.
// - A payment can only be verified by the user who made it.
// - Dedicated account numbers live in ./dva.ts
// ============================================================

import {
  Module, Controller, Post, Get, Body, Req,
  UseGuards, HttpCode, HttpStatus, Injectable,
  BadRequestException, ForbiddenException, Logger, RawBodyRequest,
  Headers,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { IsNumber, Min, IsString, IsEnum, IsOptional, Matches } from 'class-validator';
import { Request } from 'express';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Throttle } from '@nestjs/throttler';
import axios from 'axios';
import * as crypto from 'crypto';
import * as bcrypt from 'bcrypt';              // use the same package your auth service imports ('bcrypt' or 'bcryptjs')
import { NotificationsModule } from '../notifications/notifications.module';
import { PrismaService } from '../prisma/prisma.service';
import { WalletModule, WalletService } from '../wallet/wallet.module';
import { JwtAuthGuard } from '../auth/auth.module';
import { NotificationsService } from '../notifications/notifications.service';
import { BankAccountsModule } from '../bank-accounts/bank-accounts.module';
import { BankAccountsService } from '../bank-accounts/bank-accounts.service';
import { DvaService, DvaController } from './dva';

// ── Constants ─────────────────────────────────────────────────
const DEFAULT_PLATFORM_FEE_PERCENT = 1
const MIN_WITHDRAWAL_NAIRA  = 500
const MAX_WITHDRAWAL_NAIRA  = 5_000_000

// ── Fee helpers ───────────────────────────────────────────────
// Paystack transfer fee: ₦10 up to ₦5k, ₦25 up to ₦50k, ₦50 above,
// plus ₦50 stamp duty on transfers of ₦10,000 or more.
// `net` is the amount left after the platform fee.
function calcPaystackTransferFee(net: number): number {
  const fee = net - 10 <= 5_000 ? 10 : net - 25 <= 50_000 ? 25 : 50
  const stampDuty = net - fee >= 10_000 ? 50 : 0
  return fee + stampDuty
}

function calcPlatformFee(amountNaira: number, platformFeePercent: number): number {
  return Math.ceil(amountNaira * (platformFeePercent / 100))
}

function calcWithdrawalFees(amountNaira: number, platformFeePercent: number) {
  const platformFee     = calcPlatformFee(amountNaira, platformFeePercent)
  const paystackFee     = calcPaystackTransferFee(amountNaira - platformFee)
  const totalFees       = platformFee + paystackFee
  const amountAfterFees = amountNaira - totalFees
  return { platformFee, paystackFee, totalFees, amountAfterFees }
}

// ── DTOs ─────────────────────────────────────────────────────

export class InitiatePaymentDto {
  @IsNumber() @Min(100)
  amount: number

  @IsString() @IsEnum(['paystack'])
  provider: string

  @IsString()
  purpose: string

  @IsOptional() @IsString()
  groupId?: string
}

export class VerifyPaymentDto {
  @IsString() reference: string
  @IsString() @IsEnum(['paystack']) provider: string
}

export class WithdrawDto {
  @IsNumber() @Min(MIN_WITHDRAWAL_NAIRA)
  amount: number

  // Which saved bank account to pay out to. If omitted, the user's
  // default saved account is used.
  @IsOptional() @IsString()
  accountId?: string

  // Required: the user's 4-digit transaction PIN.
  @IsString()
  @Matches(/^\d{4}$/, { message: 'Enter your 4-digit transaction PIN' })
  transactionPin: string
}

// ── Payment Service ───────────────────────────────────────────

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name)

  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
    private readonly walletService: WalletService,
    private readonly notificationsService: NotificationsService,
    private readonly bankAccounts: BankAccountsService,
    private readonly dva: DvaService,
  ) {}

  // ── KYC gate ──────────────────────────────────────────────
  private async assertKycVerified(userId: string) {
    const rec = await this.prisma.identityRecord.findUnique({
      where:  { userId },
      select: { status: true, ninVerified: true, bvnVerified: true, faceScannedAt: true },
    })
    const approved =
      rec?.status === 'VERIFIED' &&
      rec?.ninVerified && rec?.bvnVerified && !!rec?.faceScannedAt
    if (!approved) {
      throw new ForbiddenException('KYC_REQUIRED: Complete identity verification before using your wallet.')
    }
  }

  // ── Transaction PIN check ─────────────────────────────────
  private async assertTransactionPin(userId: string, pin: string) {
    const user = await this.prisma.user.findUnique({
      where:  { id: userId },
      select: { transactionPinHash: true },
    })
    if (!user?.transactionPinHash)
      throw new BadRequestException('Set your transaction PIN before withdrawing')

    const ok = await bcrypt.compare(pin || '', user.transactionPinHash)
    if (!ok) {
      this.logger.warn(`Wrong transaction PIN on withdrawal attempt (user ${userId})`)
      throw new ForbiddenException('Incorrect transaction PIN')
    }
  }

  // ── Live platform fee lookup ──────────────────────────────
  private async getPlatformFeePercent(): Promise<number> {
    const setting = await this.prisma.platformSetting.findFirst({
      select: { platformFeePercent: true },
    })
    if (!setting) {
      this.logger.warn('No PlatformSetting row found — falling back to default platform fee')
      return DEFAULT_PLATFORM_FEE_PERCENT
    }
    return Number(setting.platformFeePercent)
  }

  // ── Paystack balance lookup ───────────────────────────────
  // Returns null if the lookup itself fails, so a hiccup on /balance
  // doesn't block withdrawals; the transfer call decides in that case.
  private async getPaystackBalanceKobo(): Promise<bigint | null> {
    const secretKey = this.configService.get('paystack.secretKey')
    try {
      const { data } = await axios.get('https://api.paystack.co/balance', {
        headers: { Authorization: `Bearer ${secretKey}` },
      })
      const ngn = data.data?.find((b: any) => b.currency === 'NGN')
      return ngn ? BigInt(ngn.balance) : 0n
    } catch (err) {
      this.logger.error('Could not fetch Paystack balance', err.response?.data || err.message)
      return null
    }
  }

  // ── Idempotent refund ─────────────────────────────────────
  // The updateMany is the guard: it only flips PENDING/PROCESSING -> FAILED.
  private async refundFailedWithdrawal(
    userId: string,
    amountKobo: bigint,
    reference: string,
    reason: string,
  ): Promise<boolean> {
    const refunded = await this.prisma.executeTransaction(async (tx) => {
      const claimed = await tx.transaction.updateMany({
        where: { reference, type: 'WITHDRAWAL', status: { in: ['PENDING', 'PROCESSING'] } },
        data:  { status: 'FAILED' },
      })
      if (claimed.count === 0) return false

      const w = await tx.wallet.findUnique({ where: { userId } })
      await tx.wallet.update({ where: { userId }, data: { balance: { increment: amountKobo } } })
      await tx.transaction.create({
        data: {
          userId, walletId: w.id, type: 'REFUND', status: 'COMPLETED',
          amount: amountKobo, balanceBefore: w.balance, balanceAfter: w.balance + amountKobo,
          reference: `REFUND-${reference}`, description: 'Withdrawal failed — funds refunded',
          metadata: { originalReference: reference, reason },
        },
      })
      return true
    })

    if (refunded) {
      await this.notificationsService.create({
        userId, type: 'SYSTEM', title: '❌ Withdrawal failed',
        body: 'Your withdrawal could not be processed. Funds have been returned to your wallet.',
        data: { reference },
      }).catch((e) => this.logger.error('Refund notification failed', e))
    }
    return refunded
  }

  // ── Platform fee -> SYSTEM wallet (idempotent) ────────────
  // Does NOT include the Paystack transfer fee.
  private async creditPlatformFee(
    fromUserId: string,
    reference: string,
    platformFeeNaira: number,
    platformFeePercent: number,
  ) {
    if (!platformFeeNaira || platformFeeNaira <= 0) return
    const feeRef = `PLATFORMFEE-${reference}`
    try {
      const already = await this.prisma.transaction.findFirst({ where: { reference: feeRef } })
      if (already) return

      const platformFeeKobo = BigInt(Math.round(platformFeeNaira * 100))
      const systemWallet = await this.prisma.wallet.findUnique({ where: { userId: 'SYSTEM' } })
      if (!systemWallet) {
        this.logger.error(`No SYSTEM wallet — platform fee for ${reference} was not recorded`)
        return
      }

      await this.prisma.executeTransaction(async (tx) => {
        await tx.wallet.update({ where: { userId: 'SYSTEM' }, data: { balance: { increment: platformFeeKobo } } })
        await tx.transaction.create({
          data: {
            userId: 'SYSTEM', walletId: systemWallet.id, type: 'WALLET_FUNDING', status: 'COMPLETED',
            amount: platformFeeKobo, balanceBefore: systemWallet.balance, balanceAfter: systemWallet.balance + platformFeeKobo,
            reference: feeRef,
            description: `Platform fee (${platformFeePercent}%) from withdrawal by user ${fromUserId}`,
            metadata: { source: 'withdrawal_platform_fee', fromUserId, originalReference: reference, platformFeePercent },
          },
        })
      })
    } catch (e) {
      this.logger.error('Failed to credit platform fee to SYSTEM wallet', e)
    }
  }

  // ── Fee preview (call before showing withdrawal form) ─────
  async getWithdrawalFeePreview(amountNaira: number) {
    if (amountNaira < MIN_WITHDRAWAL_NAIRA)
      throw new BadRequestException(`Minimum withdrawal is ₦${MIN_WITHDRAWAL_NAIRA}`)

    const platformFeePercent = await this.getPlatformFeePercent()
    const fees = calcWithdrawalFees(amountNaira, platformFeePercent)
    return {
      requestedAmount: amountNaira,
      platformFee:     fees.platformFee,
      paystackFee:     fees.paystackFee,
      totalFees:       fees.totalFees,
      youWillReceive:  fees.amountAfterFees,
      breakdown: [
        { label: 'Withdrawal amount',                     amount:  amountNaira        },
        { label: `Platform fee (${platformFeePercent}%)`, amount: -fees.platformFee    },
        { label: 'Transfer fee',                          amount: -fees.paystackFee    },
        { label: 'You will receive',                      amount:  fees.amountAfterFees },
      ],
    }
  }

  // ── Initiate wallet funding ───────────────────────────────
  async initiatePayment(userId: string, dto: InitiatePaymentDto) {
    await this.assertKycVerified(userId)
    const user = await this.prisma.user.findUnique({
      where:  { id: userId },
      select: { email: true, firstName: true, lastName: true },
    })
    const amountKobo = Math.round(dto.amount * 100)
    const reference  = `PP-${Date.now()}-${Math.random().toString(36).slice(2, 8).toUpperCase()}`

    return this.initiatePaystack(user, amountKobo, reference, dto)
  }

  private async initiatePaystack(user: any, amountKobo: number, reference: string, dto: InitiatePaymentDto) {
    const secretKey = this.configService.get('paystack.secretKey')
    try {
      const { data } = await axios.post(
        'https://api.paystack.co/transaction/initialize',
        {
          email: user.email, amount: amountKobo, reference,
          metadata:     { purpose: dto.purpose, groupId: dto.groupId },
          callback_url: `${this.configService.get('app.frontendUrl')}/payment/verify`,
        },
        { headers: { Authorization: `Bearer ${secretKey}` } },
      )
      return { provider: 'paystack', reference, authorizationUrl: data.data.authorization_url, accessCode: data.data.access_code }
    } catch (err) {
      this.logger.error('Paystack init failed', err.response?.data)
      throw new BadRequestException('Payment initialization failed')
    }
  }

  // ── Verify payment after redirect ────────────────────────
  async verifyPayment(userId: string, dto: VerifyPaymentDto) {
    const existing = await this.prisma.paymentRecord.findFirst({ where: { providerRef: dto.reference } })
    if (existing?.verifiedAt) return { status: 'already_processed', message: 'Payment already verified' }

    return this.verifyPaystack(userId, dto.reference)
  }

  private async verifyPaystack(userId: string, reference: string) {
    const secretKey = this.configService.get('paystack.secretKey')
    try {
      const { data } = await axios.get(
        `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
        { headers: { Authorization: `Bearer ${secretKey}` } },
      )
      if (data.data.status !== 'success')
        throw new BadRequestException(`Payment failed: ${data.data.gateway_response}`)

      const owner = await this.prisma.user.findUnique({ where: { id: userId }, select: { email: true } })
      if (data.data.customer.email.toLowerCase() !== owner.email.toLowerCase())
        throw new BadRequestException('This payment does not belong to you')

      return await this.creditUserWallet(userId, BigInt(data.data.amount), reference, 'paystack', data.data.metadata || undefined, data.data)
    } catch (err) {
      if (err instanceof BadRequestException) throw err
      this.logger.error(`Payment verification failed for ${reference}`, err.response?.data || err.message)
      throw new BadRequestException('Payment verification failed')
    }
  }

  // ── Credit wallet (deposits — NO platform fee) ────────────
  private async creditUserWallet(
    userId: string, amountKobo: bigint, reference: string,
    provider: string, metadata: any, rawPayload: any,
  ) {
    return this.prisma.executeTransaction(async (tx) => {
      const already = await tx.transaction.findFirst({ where: { reference } })
      if (already) return { success: true, amount: Number(amountKobo) / 100, reference, message: 'Wallet funded successfully' }

      const wallet = await tx.wallet.findUnique({ where: { userId } })

      const transaction = await tx.transaction.create({
        data: {
          userId, walletId: wallet.id, type: 'WALLET_FUNDING', status: 'COMPLETED',
          amount: amountKobo, balanceBefore: wallet.balance, balanceAfter: wallet.balance + amountKobo,
          reference, externalRef: reference, provider: provider.toUpperCase() as any,
          description: 'Wallet funding', metadata,
        },
      })

      await tx.wallet.update({ where: { userId }, data: { balance: { increment: amountKobo } } })

      await tx.paymentRecord.create({
        data: {
          transactionId: transaction.id, provider: provider.toUpperCase() as any,
          providerRef: reference, amount: amountKobo, status: 'success',
          webhookPayload: rawPayload, verifiedAt: new Date(),
        },
      })

      // NOTE: no totalContributed increment — wallet funding ≠ ajo contribution

      await this.notificationsService.create({
        userId, type: 'WALLET_FUNDED', title: 'Wallet Funded',
        body: `₦${Number(amountKobo) / 100} has been added to your wallet`,
        data: { amount: Number(amountKobo) / 100, reference },
      })

      return { success: true, amount: Number(amountKobo) / 100, reference, message: 'Wallet funded successfully' }
    })
  }

  // ── WITHDRAWAL: wallet → SAVED bank account ──────────────
  // User requests ₦X and receives ₦X minus platform and Paystack fees.
  async initiateWithdrawal(userId: string, dto: WithdrawDto) {

    // Admin "Freeze withdrawals" switch
    const settings = await this.prisma.platformSetting.findFirst({ select: { withdrawalsFrozen: true } })
    if (settings?.withdrawalsFrozen)
      throw new ForbiddenException('Withdrawals are temporarily paused')

    await this.assertKycVerified(userId)

    // ── Security gate #1: PIN ──
    await this.assertTransactionPin(userId, dto.transactionPin)

    const amountNaira = dto.amount
    const amountKobo  = BigInt(Math.round(amountNaira * 100))

    if (amountNaira < MIN_WITHDRAWAL_NAIRA)
      throw new BadRequestException(`Minimum withdrawal is ₦${MIN_WITHDRAWAL_NAIRA}`)
    if (amountNaira > MAX_WITHDRAWAL_NAIRA)
      throw new BadRequestException(`Maximum withdrawal is ₦${MAX_WITHDRAWAL_NAIRA.toLocaleString()} per transaction`)

    // ── Security gate #2: saved account only (throws if none / still on hold) ──
    const recipient = await this.bankAccounts.getWithdrawableRecipient(userId, dto.accountId)
    const savedRow  = await this.prisma.bankAccount.findFirst({
      where:  { userId, recipientCode: recipient.recipientCode },
      select: { bankName: true, bankCode: true },
    })

    const platformFeePercent = await this.getPlatformFeePercent()
    const fees            = calcWithdrawalFees(amountNaira, platformFeePercent)
    const totalFeesKobo   = BigInt(Math.round(fees.totalFees * 100))
    const amountAfterKobo = BigInt(Math.round(fees.amountAfterFees * 100))

    if (fees.amountAfterFees <= 0)
      throw new BadRequestException('Amount too small after fees')

    // Check user's wallet balance
    const wallet = await this.prisma.wallet.findUnique({ where: { userId } })
    if (!wallet) throw new BadRequestException('Wallet not found')

    const available = wallet.balance - wallet.lockedBalance
    if (available < amountKobo)
      throw new BadRequestException(`Insufficient balance. Available: ₦${(Number(available) / 100).toLocaleString()}`)

    // ── Paystack balance pre-check (before touching the user's wallet) ──
    const paystackBalance = await this.getPaystackBalanceKobo()
    const requiredKobo = amountAfterKobo + BigInt(fees.paystackFee * 100)
    const queueIt = paystackBalance !== null && paystackBalance < requiredKobo

    const secretKey = this.configService.get('paystack.secretKey')
    const reference = `WD-${Date.now()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`

    // Deduct from wallet atomically
    await this.prisma.executeTransaction(async (tx) => {
      const fresh      = await tx.wallet.findUnique({ where: { userId } })
      const freshAvail = fresh.balance - fresh.lockedBalance
      if (freshAvail < amountKobo) throw new BadRequestException('Insufficient balance')

      // Only debit if the wallet hasn't changed since we read it, so two
      // requests sent together can't both spend the same money.
      const debited = await tx.wallet.updateMany({
        where: { userId, balance: fresh.balance, lockedBalance: fresh.lockedBalance },
        data:  { balance: { decrement: amountKobo } },
      })
      if (debited.count === 0)
        throw new BadRequestException('Your wallet just changed. Please try again.')

      await tx.transaction.create({
        data: {
          userId, walletId: fresh.id, type: 'WITHDRAWAL', status: 'PENDING',
          amount: amountKobo, fee: totalFeesKobo,
          balanceBefore: fresh.balance, balanceAfter: fresh.balance - amountKobo,
          reference, description: `Withdrawal to ${recipient.accountName} (••••${recipient.last4})`,
          metadata: {
            queued: queueIt, recipientCode: recipient.recipientCode,
            accountLast4:    recipient.last4,
            bankCode:        savedRow?.bankCode,
            bankName:        savedRow?.bankName,
            accountName:     recipient.accountName,
            platformFee:     fees.platformFee,
            platformFeePercent, paystackFee: fees.paystackFee,
            amountAfterFees: fees.amountAfterFees,
          },
        },
      })
    })

    // ── Send the transfer to the saved Paystack recipient ──────
    // Only refund when Paystack CLEARLY rejected it (4xx). A timeout,
    // network error or 5xx means the money may have gone out.
    if (queueIt) return this.queuedResponse(userId, reference, amountNaira, fees)

    try {
      const transferRes = await axios.post(
        'https://api.paystack.co/transfer',
        { source: 'balance', amount: Number(amountAfterKobo), recipient: recipient.recipientCode, reason: 'TAREVA withdrawal', reference },
        { headers: { Authorization: `Bearer ${secretKey}` }, timeout: 30000 },
      )

      // With OTP confirmation ON, Paystack returns 200 with status 'otp'
      // and the money does NOT move. Turn OTP off in Paystack settings.
      if (transferRes.data?.data?.status === 'otp') {
        this.logger.error(`Transfer ${reference} is waiting for OTP. Disable OTP confirmation in Paystack settings.`)
        await this.refundFailedWithdrawal(userId, amountKobo, reference, 'paystack_otp_required')
        throw new BadRequestException('Withdrawal failed. Your funds have been returned to your wallet.')
      }
    } catch (err) {
      if (err instanceof BadRequestException) throw err

      if (this.isLowBalance(err)) {
        await this.requeue(reference)
        return this.queuedResponse(userId, reference, amountNaira, fees)
      }

      const httpStatus = err.response?.status
      const definitelyRejected = httpStatus >= 400 && httpStatus < 500

      if (definitelyRejected) {
        this.logger.error('Paystack transfer rejected — refunding', err.response?.data)
        await this.refundFailedWithdrawal(userId, amountKobo, reference, err.response?.data?.code || 'transfer_rejected')
        throw new BadRequestException('Withdrawal failed. Your funds have been returned to your wallet.')
      }

      // Unknown outcome: keep the withdrawal PENDING, do NOT refund.
      this.logger.error(`Transfer outcome UNKNOWN for ${reference} — not refunding`, err.message)
      throw new BadRequestException(
        'Your withdrawal is being processed. Check your transaction history shortly.',
      )
    }

    // ── Post-processing ────────────────────────────────────────
    // Paystack accepted the transfer. Nothing below may EVER trigger a
    // refund. The platform fee is credited later, on success.
    try {
      await this.prisma.transaction.updateMany({
        where: { reference, status: 'PENDING' },
        data:  { status: 'PROCESSING' },
      })
    } catch (e) { this.logger.error(`Could not mark ${reference} PROCESSING`, e) }

    await this.notificationsService.create({
      userId, type: 'SYSTEM', title: 'Withdrawal in progress',
      body: `₦${fees.amountAfterFees.toLocaleString()} is being sent to your bank. It can take up to 2 working days.`,
      data: { amount: fees.amountAfterFees, reference },
    }).catch((e) => this.logger.error('Withdrawal notification failed', e))

    this.logger.log(`Withdrawal: ₦${amountNaira} → ₦${fees.amountAfterFees} sent to ••••${recipient.last4} (${reference}) [platform fee ${platformFeePercent}%]`)

    return {
      success: true, reference,
      amountRequested: amountNaira,
      platformFee:     fees.platformFee,
      paystackFee:     fees.paystackFee,
      amountSent:      fees.amountAfterFees,
      message: `₦${fees.amountAfterFees.toLocaleString()} is being sent to your bank account`,
    }
  }

  // ── Reusable: send money out via Paystack Transfer ────────
  async sendBankTransfer(
    amountNaira: number,
    accountNumber: string,
    bankCode: string,
    accountName: string,
    reference: string,
    reason: string,
  ) {
    const secretKey = this.configService.get('paystack.secretKey')
    const amountKobo = Math.round(amountNaira * 100)

    const recipientRes = await axios.post(
      'https://api.paystack.co/transferrecipient',
      { type: 'nuban', name: accountName, account_number: accountNumber, bank_code: bankCode, currency: 'NGN' },
      { headers: { Authorization: `Bearer ${secretKey}` } },
    )

    const transferRes = await axios.post(
      'https://api.paystack.co/transfer',
      { source: 'balance', amount: amountKobo, recipient: recipientRes.data.data.recipient_code, reason, reference },
      { headers: { Authorization: `Bearer ${secretKey}` } },
    )

    return { transferCode: transferRes.data.data.transfer_code, status: transferRes.data.data.status }
  }

  // ── Bank helpers ──────────────────────────────────────────
  async getBanks() {
    const secretKey = this.configService.get('paystack.secretKey')
    try {
      const { data } = await axios.get(
        'https://api.paystack.co/bank?country=nigeria&perPage=100',
        { headers: { Authorization: `Bearer ${secretKey}` } },
      )
      return data.data.map((b: any) => ({ name: b.name, code: b.code }))
    } catch { throw new BadRequestException('Could not fetch bank list') }
  }

  async verifyBankAccount(accountNumber: string, bankCode: string) {
    const secretKey = this.configService.get('paystack.secretKey')
    try {
      const { data } = await axios.get(
        `https://api.paystack.co/bank/resolve?account_number=${accountNumber}&bank_code=${bankCode}`,
        { headers: { Authorization: `Bearer ${secretKey}` } },
      )
      if (!data.status) throw new Error('Paystack returned status: false')
      return { accountName: data.data.account_name, accountNumber: data.data.account_number }
    } catch (err) {
      this.logger.error(
        `Paystack account resolve failed (accountNumber=${accountNumber}, bankCode=${bankCode})`,
        err.response?.data || err.message,
      )
      throw new BadRequestException(
        err.response?.data?.message || 'Could not verify account. Check account number and bank.',
      )
    }
  }

  // ── Cron: reconcile stuck withdrawals with Paystack ───────
  private isLowBalance(err: any): boolean {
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

  @Cron(CronExpression.EVERY_10_MINUTES)
  async checkStuckWithdrawals() {
    const cutoff = new Date(Date.now() - 30 * 60 * 1000) // older than 30 min
    const stuck  = await this.prisma.transaction.findMany({
      where: { type: 'WITHDRAWAL', status: { in: ['PENDING', 'PROCESSING'] }, createdAt: { lt: cutoff } },
    })
    const secretKey = this.configService.get('paystack.secretKey')

    for (const tx of stuck) {
      const m: any = tx.metadata || {}
      if (m.queued || (m.sentAt && new Date(m.sentAt) > cutoff)) continue
      try {
        const { data } = await axios.get(
          `https://api.paystack.co/transfer/verify/${tx.reference}`,
          { headers: { Authorization: `Bearer ${secretKey}` } },
        )
        const status = data.data?.status

        if (status === 'success') {
          await this.prisma.transaction.updateMany({
            where: { id: tx.id, status: { in: ['PENDING', 'PROCESSING'] } },
            data:  { status: 'COMPLETED' },
          })
          const meta: any = tx.metadata || {}
          await this.creditPlatformFee(tx.userId, tx.reference, Number(meta.platformFee || 0), Number(meta.platformFeePercent || 0))
        } else if (status === 'failed' || status === 'reversed') {
          await this.refundFailedWithdrawal(tx.userId, tx.amount, tx.reference, `paystack_${status}`)
        }
        // pending / processing / queued / otp: leave it and check again next run
      } catch (err) {
        if (err.response?.status === 404) {
          // Paystack has no record of this transfer, so no money left. Safe to refund.
          this.logger.warn(`Withdrawal ${tx.reference} not found at Paystack — refunding`)
          await this.refundFailedWithdrawal(tx.userId, tx.amount, tx.reference, 'transfer_not_found')
        } else {
          this.logger.error(`Could not verify stuck withdrawal ${tx.reference}`, err.response?.data || err.message)
        }
      }
    }
  }

  // ── Paystack Webhook ──────────────────────────────────────
  async handlePaystackWebhook(payload: Buffer, signature: string) {
    const secret      = this.configService.get('paystack.webhookSecret')
    const expectedSig = crypto.createHmac('sha512', secret).update(payload).digest('hex')
    if (expectedSig !== signature) { this.logger.warn('Invalid Paystack webhook signature'); return }

    const event = JSON.parse(payload.toString())
    this.logger.log(`Paystack webhook: ${event.event}`)

    switch (event.event) {
      case 'charge.success':      await this.handlePaystackChargeSuccess(event.data); break
      case 'transfer.success':    await this.handlePaystackTransferSuccess(event.data); break
      case 'transfer.failed':
      case 'transfer.reversed':   await this.handlePaystackTransferFailed(event.data); break
      case 'dedicatedaccount.assign.success':
      case 'dedicatedaccount.assign.failed':
      case 'customeridentification.failed':
        await this.dva.handleEvent(event.event, event.data); break
    }
  }

  private async handlePaystackChargeSuccess(data: any) {
    const existing = await this.prisma.paymentRecord.findFirst({ where: { providerRef: data.reference } })
    if (existing) return
    const user = await this.prisma.user.findUnique({ where: { email: data.customer.email } })
    if (!user) return
    await this.creditUserWallet(user.id, BigInt(data.amount), data.reference, 'paystack', data.metadata || undefined, data)
  }

  private async handlePaystackTransferSuccess(data: any) {
    const tx = await this.prisma.transaction.findFirst({
      where: { reference: data.reference, type: 'WITHDRAWAL' },
    })
    if (!tx || tx.status === 'COMPLETED') return

    await this.prisma.transaction.updateMany({
      where: { id: tx.id },
      data:  { status: 'COMPLETED' },
    })

    const meta: any = tx.metadata || {}
    await this.creditPlatformFee(tx.userId, tx.reference, Number(meta.platformFee || 0), Number(meta.platformFeePercent || 0))

    await this.notificationsService.create({
      userId: tx.userId, type: 'SYSTEM', title: '✅ Withdrawal successful',
      body: `₦${(Number(tx.amount) / 100 - Number(tx.fee ?? 0n) / 100).toLocaleString()} has been sent to your bank account.`,
      data: { reference: data.reference },
    })
  }

  // Only refunds if the withdrawal is still PENDING/PROCESSING, so
  // duplicate or late webhooks can't refund twice.
  private async handlePaystackTransferFailed(data: any) {
    const tx = await this.prisma.transaction.findFirst({
      where: { reference: data.reference, type: 'WITHDRAWAL' },
    })
    if (!tx) return
    await this.refundFailedWithdrawal(tx.userId, tx.amount, tx.reference, data.reason || 'transfer_failed')
  }
}

// ── Payments Controller ───────────────────────────────────────

@ApiTags('Payments')
@Controller('payments')
export class PaymentsController {
  constructor(private readonly paymentsService: PaymentsService) {}

  @Post('initiate')
  @UseGuards(JwtAuthGuard) @ApiBearerAuth()
  @ApiOperation({ summary: 'Initiate wallet funding' })
  initiatePayment(@Req() req: any, @Body() dto: InitiatePaymentDto) {
    return this.paymentsService.initiatePayment(req.user.id, dto)
  }

  @Post('verify')
  @UseGuards(JwtAuthGuard) @ApiBearerAuth()
  @ApiOperation({ summary: 'Verify payment after redirect' })
  verifyPayment(@Req() req: any, @Body() dto: VerifyPaymentDto) {
    return this.paymentsService.verifyPayment(req.user.id, dto)
  }

  // Throttled: slows down anyone trying to guess the 4-digit PIN.
  @Post('withdraw')
  @UseGuards(JwtAuthGuard) @ApiBearerAuth()
  @Throttle({ long: { limit: 5, ttl: 60_000 } })
  @ApiOperation({ summary: 'Withdraw wallet balance to a saved bank account (PIN required)' })
  withdraw(@Req() req: any, @Body() dto: WithdrawDto) {
    return this.paymentsService.initiateWithdrawal(req.user.id, dto)
  }

  @Get('withdraw/fees')
  @UseGuards(JwtAuthGuard) @ApiBearerAuth()
  @ApiOperation({ summary: 'Preview withdrawal fees before confirming' })
  getWithdrawalFees(@Req() req: any) {
    const amount = Number(req.query.amount)
    if (!amount || isNaN(amount)) throw new BadRequestException('Pass ?amount=XXXX')
    return this.paymentsService.getWithdrawalFeePreview(amount)
  }

  @Get('banks')
  @UseGuards(JwtAuthGuard) @ApiBearerAuth()
  @ApiOperation({ summary: 'Get list of Nigerian banks for withdrawal form' })
  getBanks() { return this.paymentsService.getBanks() }

  @Get('verify-account')
  @UseGuards(JwtAuthGuard) @ApiBearerAuth()
  @ApiOperation({ summary: 'Verify bank account number' })
  verifyAccount(@Req() req: any) {
    const { accountNumber, bankCode } = req.query
    if (!accountNumber || !bankCode) throw new BadRequestException('Pass ?accountNumber=&bankCode=')
    return this.paymentsService.verifyBankAccount(accountNumber, bankCode)
  }

  @Post('webhook/paystack')
  @HttpCode(HttpStatus.OK)
  paystackWebhook(@Req() req: RawBodyRequest<Request>, @Headers('x-paystack-signature') sig: string) {
    return this.paymentsService.handlePaystackWebhook(req.rawBody, sig)
  }
}

@Module({
  imports:     [WalletModule, NotificationsModule, BankAccountsModule],
  controllers: [PaymentsController, DvaController],
  providers:   [PaymentsService, DvaService],
  exports:     [PaymentsService],
})
export class PaymentsModule {}