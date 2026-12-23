import {
  BadRequestException, Body, Controller, ForbiddenException, Get,
  Injectable, Post, Req, UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Throttle } from '@nestjs/throttler';
import { IsString, Matches } from 'class-validator';
import axios from 'axios';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { JwtAuthGuard } from '../auth/auth.module';

export class CreateDvaDto {
  @Matches(/^\d{11}$/, { message: 'BVN must be 11 digits' }) bvn: string;
  @Matches(/^\d{10}$/, { message: 'Account number must be 10 digits' }) accountNumber: string;
  @IsString() bankCode: string;
}

@Injectable()
export class DvaService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly notifications: NotificationsService,
  ) {}

  async get(userId: string) {
    const saved = await this.prisma.dedicatedAccount.findUnique({
      where: { userId },
      select: { accountNumber: true, accountName: true, bankName: true },
    });
    if (saved) return saved;

    // Nothing saved yet (e.g. the webhook never arrived), so ask Paystack
    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
    try {
      const { data } = await axios.get(
        `https://api.paystack.co/customer/${encodeURIComponent(user.email)}`,
        { headers: { Authorization: `Bearer ${this.config.get('paystack.secretKey')}` }, timeout: 15000 },
      );
      let a = data.data?.dedicated_account;

      // Second place to look: Paystack's list of dedicated accounts
      if (!a?.account_number && data.data?.id) {
        const list = await axios.get(
          `https://api.paystack.co/dedicated_account?active=true&customer=${data.data.id}`,
          { headers: { Authorization: `Bearer ${this.config.get('paystack.secretKey')}` }, timeout: 15000 },
        );
        a = list.data.data?.[0];
      }
      if (!a?.account_number) {
        console.warn('[DvaService] Paystack returned no account for this customer');
        return null;
      }

      const details = {
        accountNumber: a.account_number,
        accountName: a.account_name,
        bankName: a.bank.name,
      };
      await this.prisma.dedicatedAccount.upsert({
        where: { userId },
        create: { userId, ...details },
        update: details,
      });
      return details;
    } catch (err) {
      console.warn('[DvaService] Could not fetch account:', err.response?.data?.message || err.message);
      return null;
    }
  }

  async create(userId: string, dto: CreateDvaDto) {
    const kyc = await this.prisma.identityRecord.findUnique({ where: { userId } });
    if (kyc?.status !== 'VERIFIED' || !kyc.ninVerified || !kyc.bvnVerified || !kyc.faceScannedAt)
      throw new ForbiddenException('KYC_REQUIRED: Complete identity verification first.');

    if (await this.get(userId)) throw new BadRequestException('You already have an account');

    const user = await this.prisma.user.findUnique({ where: { id: userId } });

    // use the phone on the account, or the one from identity verification
    const phone = user.phone || kyc.phone;
    if (!phone) throw new BadRequestException('Add your phone number first');

    try {
      await axios.post(
        'https://api.paystack.co/dedicated_account/assign',
        {
          email: user.email,
          first_name: user.firstName,
          last_name: user.lastName,
          phone,
          preferred_bank: process.env.PAYSTACK_DVA_BANK || 'test-bank',
          country: 'NG',
          bvn: dto.bvn, // sent to Paystack, not stored here
          account_number: dto.accountNumber,
          bank_code: dto.bankCode,
        },
        { headers: { Authorization: `Bearer ${this.config.get('paystack.secretKey')}` } },
      );
    } catch (err) {
      throw new BadRequestException(err.response?.data?.message || 'Could not create account');
    }
    return { message: 'Your account is being created' };
  }

  async handleEvent(event: string, data: any) {
    const email = data.customer?.email || data.email;
    if (!email) return;
    const user = await this.prisma.user.findUnique({ where: { email } });
    if (!user) return;

    if (event === 'dedicatedaccount.assign.success') {
      const a = data.dedicated_account;
      const details = {
        accountNumber: a.account_number,
        accountName: a.account_name,
        bankName: a.bank.name,
      };
      await this.prisma.dedicatedAccount.upsert({
        where: { userId: user.id },
        create: { userId: user.id, ...details },
        update: details,
      });
    }

    const ok = event === 'dedicatedaccount.assign.success';
    await this.notifications.create({
      userId: user.id,
      type: 'SYSTEM',
      title: ok ? 'Your account number is ready' : 'Account setup failed',
      body: ok
        ? 'Open your wallet to see your dedicated account.'
        : 'We could not verify your details. Check your BVN and bank account, then try again.',
      data: {},
    });
  }
}

@Controller('payments/dva')
export class DvaController {
  constructor(private readonly dva: DvaService) {}

  @Get() @UseGuards(JwtAuthGuard)
  get(@Req() req: any) { return this.dva.get(req.user.id); }

  @Post() @UseGuards(JwtAuthGuard)
  @Throttle({ long: { limit: 3, ttl: 60_000 } })
  create(@Req() req: any, @Body() dto: CreateDvaDto) {
    return this.dva.create(req.user.id, dto);
  }
}