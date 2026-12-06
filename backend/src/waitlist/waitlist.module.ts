import {
  Module, Controller, Get, Post, Query, Body, Res, UseGuards, Injectable,
  BadRequestException, Logger,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Response } from 'express';
import { ApiTags, ApiBearerAuth } from '@nestjs/swagger';
import { IsString, IsEmail, IsOptional, IsInt, Min, Max, MaxLength, IsArray, ArrayMaxSize, Matches } from 'class-validator';
import { JwtAuthGuard } from '../auth/auth.module';
import { SuperAdminGuard } from '../admin/admin.module';
import { MailService } from '../mail/mail.service';   // adjust path
import { MailModule } from '../mail/mail.module';     // adjust path

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class SendWaitlistDto {
  @IsString() @MaxLength(150) subject: string;
  @IsString() @MaxLength(5000) message: string;
  @IsOptional() @IsInt() @Min(1) @Max(1000) limit?: number;
}
export class TestWaitlistDto {
  @IsEmail() to: string;
  @IsString() @MaxLength(150) subject: string;
  @IsString() @MaxLength(5000) message: string;
}

export class JoinWaitlistDto {
  @IsString() @MaxLength(100) name: string;
  @IsOptional() @IsEmail() @MaxLength(150) email?: string;
  @IsOptional() @Matches(/^\+?[0-9]{7,15}$/, { message: 'Enter a valid phone number' }) phone?: string;
  @IsOptional() @IsString() @MaxLength(200) company?: string;   // honeypot
  @IsOptional() @IsString() @MaxLength(200) source?: string;
  @IsOptional() @IsArray() @ArrayMaxSize(5) @IsString({ each: true }) @MaxLength(50, { each: true }) interests?: string[];
}

@Injectable()
export class WaitlistService {
  private readonly logger = new Logger(WaitlistService.name);
  private readonly url: string;
  private readonly key: string;
  private readonly unsubBase: string;

  constructor(private readonly config: ConfigService, private readonly mail: MailService) {
    this.url = this.config.get<string>('SUPABASE_URL', '').replace(/\/$/, '');
    this.key = this.config.get<string>('SUPABASE_SERVICE_KEY', '');
    this.unsubBase = this.config.get<string>('WAITLIST_UNSUBSCRIBE_BASE', '');
  }

  private async rest(path: string, init: any = {}) {
    if (!this.url || !this.key) throw new BadRequestException('Waitlist database is not configured (SUPABASE_URL / SUPABASE_SERVICE_KEY)');
    const res = await fetch(`${this.url}/rest/v1/${path}`, {
      ...init,
      headers: { apikey: this.key, Authorization: `Bearer ${this.key}`, 'Content-Type': 'application/json', ...(init.headers || {}) },
    });
    if (!res.ok) {
      this.logger.error(`Supabase ${res.status}: ${await res.text().catch(() => '')}`);
      throw new BadRequestException('Waitlist database request failed');
    }
    return res;
  }

  private async count(filter = ''): Promise<number> {
    const res = await this.rest(`waitlist?select=id&limit=1${filter ? '&' + filter : ''}`, { headers: { Prefer: 'count=exact' } });
    return Number((res.headers.get('content-range') || '').split('/')[1] || 0);
  }

  async stats() {
    const [total, withEmail, notified, unsubscribed, pending] = await Promise.all([
      this.count(),
      this.count('email=not.is.null'),
      this.count('notified_at=not.is.null'),
      this.count('unsubscribed=eq.true'),
      this.count('email=not.is.null&notified_at=is.null&unsubscribed=eq.false'),
    ]);
    return { total, withEmail, phoneOnly: total - withEmail, notified, unsubscribed, pending };
  }

  async list(page = 1, limit = 30, search?: string) {
    const q = String(search || '').replace(/[^\w@.+\- ]/g, '').trim();
    const filter = q ? `&or=${encodeURIComponent(`(name.ilike.*${q}*,email.ilike.*${q}*,phone.ilike.*${q}*)`)}` : '';
    const res = await this.rest(
      `waitlist?select=id,created_at,name,email,phone,interests,notified_at,unsubscribed&order=created_at.desc&limit=${limit}&offset=${(page - 1) * limit}${filter}`,
      { headers: { Prefer: 'count=exact' } },
    );
    const total = Number((res.headers.get('content-range') || '').split('/')[1] || 0);
    return { rows: await res.json(), pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) } };
  }

  async sendTest(dto: TestWaitlistDto) {
    const ok = await this.mail.sendWaitlistLaunch(dto.to, 'there', dto.subject, dto.message, '#');
    return { sent: ok };
  }

  // Emails people who have NOT been emailed yet. Each success is marked, so pressing again never double-sends.
  async sendLaunch(dto: SendWaitlistDto) {
    const limit = dto.limit || 100;
    const res = await this.rest(
      `waitlist?select=id,name,email,unsubscribe_token&email=not.is.null&notified_at=is.null&unsubscribed=eq.false&order=created_at.asc&limit=${limit}`,
    );
    const rows: any[] = await res.json();
    let sent = 0, failed = 0;
    for (let i = 0; i < rows.length; i += 5) {
      await Promise.all(rows.slice(i, i + 5).map(async (r) => {
        const first = String(r.name || '').trim().split(' ')[0];
        const ok = await this.mail.sendWaitlistLaunch(r.email, first, dto.subject, dto.message, `${this.unsubBase}?token=${r.unsubscribe_token}`);
        if (ok) {
          sent++;
          await this.rest(`waitlist?id=eq.${r.id}`, { method: 'PATCH', body: JSON.stringify({ notified_at: new Date().toISOString() }) }).catch(() => {});
        } else failed++;
      }));
    }
    return { attempted: rows.length, sent, failed, remaining: (await this.stats()).pending };
  }

  // Public signup. A repeat email/phone gets the same reply, so nobody can check who has joined.
  async join(dto: JoinWaitlistDto) {
    if (dto.company) return { message: "You're on the list" }; // bot filled the hidden field: pretend it worked
    const name = dto.name.trim();
    const email = dto.email?.trim().toLowerCase() || null;
    const phone = dto.phone || null;
    if (!name) throw new BadRequestException('Enter your name');
    if (!email && !phone) throw new BadRequestException('Enter an email or phone number');
    if (!this.url || !this.key) throw new BadRequestException('Waitlist is not available right now');
    const res = await fetch(`${this.url}/rest/v1/waitlist`, {
      method: 'POST',
      headers: { apikey: this.key, Authorization: `Bearer ${this.key}`, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
      body: JSON.stringify({ name, email, phone, interests: dto.interests || [] }),
    });
    if (res.status === 409) return { message: "You're already on the list", duplicate: true };
    if (!res.ok) {
      this.logger.error(`Supabase join ${res.status}: ${await res.text().catch(() => '')}`);
      throw new BadRequestException('Could not join right now. Please try again.');
    }
    return { message: "You're on the list" };
  }

  async unsubscribe(token: string): Promise<boolean> {
    if (!UUID_RE.test(token)) return false;
    await this.rest(`waitlist?unsubscribe_token=eq.${token}`, { method: 'PATCH', body: JSON.stringify({ unsubscribed: true }) });
    return true;
  }
}

@ApiTags('Waitlist (admin)')
@Controller('admin/waitlist')
@UseGuards(JwtAuthGuard, SuperAdminGuard)
@ApiBearerAuth()
export class WaitlistAdminController {
  constructor(private readonly svc: WaitlistService) {}
  @Get('stats') stats() { return this.svc.stats(); }
  @Get() list(@Query('page') page = 1, @Query('limit') limit = 30, @Query('search') search?: string) { return this.svc.list(+page, Math.min(+limit, 100), search); }
  @Post('test') test(@Body() dto: TestWaitlistDto) { return this.svc.sendTest(dto); }
  @Post('send') send(@Body() dto: SendWaitlistDto) { return this.svc.sendLaunch(dto); }
}

@ApiTags('Waitlist (public)')
@Controller('waitlist')
export class WaitlistPublicController {
  constructor(private readonly svc: WaitlistService) {}
  @Post() join(@Body() dto: JoinWaitlistDto) { return this.svc.join(dto); }

  @Get('unsubscribe')
  async unsubscribe(@Query('token') token: string, @Res() res: Response) {
    const ok = await this.svc.unsubscribe(String(token || '')).catch(() => false);
    res.type('html').send(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><body style="font-family:system-ui;max-width:420px;margin:15vh auto;text-align:center;padding:0 20px"><h2>${ok ? "You're unsubscribed" : 'Link not valid'}</h2><p style="color:#666">${ok ? "We won't email you about the TAREVA launch again." : 'This unsubscribe link is invalid or expired.'}</p></body>`);
  }
}

@Module({
  imports: [MailModule],
  controllers: [WaitlistAdminController, WaitlistPublicController],
  providers: [WaitlistService],
})
export class WaitlistModule {}