// ============================================================
// AUTH MODULE — Full production authentication
// ============================================================
// ADDED (earlier): verifyPassword() + POST /auth/verify-password.
// ADDED (earlier): OTP-for-PIN-change flow (send-pin-otp / change-pin).
// FIX (earlier): login() checks isEmailVerified.
// FIX (earlier): register() sends the verification email fire-and-forget.
// ADDED (earlier): register() accepts optional avatarUrl.
// FIX (earlier): phone OTP security (HMAC-hashed code, randomInt,
//   constant-time compare, 503 when SMS fails).
// ADDED (earlier): real two-factor authentication (email OTP).
//   - POST /auth/2fa/send-otp       — emails a code to enable/disable 2FA
//   - POST /auth/2fa/enable         — confirm code -> twoFactorEnabled = true
//   - POST /auth/2fa/disable        — password + code -> twoFactorEnabled = false
//   - login() returns { twoFactorRequired, twoFactorToken, maskedEmail }
//     when the user has 2FA on (no session is issued yet)
//   - POST /auth/2fa/login/verify   — token + code -> real session
//   - POST /auth/2fa/login/resend   — new login code
//   Codes live in verificationToken as HMAC hashes (type 2fa_enable /
//   2fa_disable / 2fa_login). The twoFactorToken is signed with a separate
//   secret and uses `uid` (not `sub`) so it can never pass as an access token.
//   MailService.send() returns false on failure instead of throwing, so
//   issueTwoFactorCode() checks the return value and fails loudly.
// ADDED (earlier): RESEND EMAIL VERIFICATION.
//   - POST /auth/resend-verification  { email } -> a fresh link is emailed (3 per minute per IP)
//   - login(): if the password is right but the email is not verified, a fresh link is sent
//     automatically (at most one per minute) instead of leaving the person stuck.
//   - A new link makes every older unused link stop working, so only the newest one counts.
//   - The answer never says whether an email address has an account.
// ADDED (earlier): AUTHENTICATOR APP (TOTP) AS A SECOND 2FA OPTION.
//   - Each user has twoFactorMethod = 'EMAIL' or 'AUTHENTICATOR'. Email 2FA is unchanged.
//   - GET  /auth/2fa/status                   -> { twoFactorEnabled, twoFactorMethod, backupCodesRemaining }
//   - POST /auth/2fa/totp/setup   { password } -> { qrDataUrl, manualKey } (secret kept as "pending")
//   - POST /auth/2fa/totp/enable  { code }     -> confirms the first code, turns it on, returns backup codes ONCE
//   - POST /auth/2fa/backup-codes/regenerate { password, code } -> 10 new backup codes
//   - login(): for AUTHENTICATOR users NO email is sent; response has twoFactorMethod = 'AUTHENTICATOR'.
//   - /auth/2fa/login/verify accepts the 6-digit app code OR a backup code (each backup code works once).
//   - A 6-digit app code cannot be used twice (its 30-second step is remembered).
//   - Secrets are encrypted (AES-256-GCM, TOTP_ENCRYPTION_KEY). Backup codes are stored as hashes only.
//   - After 5 wrong 2FA codes in 15 minutes the person must wait.
//   - Disabling AUTHENTICATOR 2FA needs password + app code (or a backup code). No email is sent.
//
// ADDED (this pass): CHANGE PASSWORD (while logged in).
//   - POST /auth/change-password { currentPassword, newPassword, code? }
//       * checks the current password (wrong -> 400, NOT 401, so the app does not think the login expired)
//       * if 2FA is on, also needs a code: app code / backup code (authenticator) or the emailed code (email)
//       * saves the new password, then logs out every OTHER device (this device's refresh token is kept)
//   - POST /auth/password/send-otp  -> emails the code for email-2FA users (type 2fa_password)
//   - Other devices' short-lived access tokens stop working when they expire; their refresh stops at once.
// ============================================================

import {
  Module, Controller, Post, Get, Body, Req, Res,
  UseGuards, HttpCode, HttpStatus, HttpException, UnauthorizedException,
  BadRequestException, ConflictException, ForbiddenException, Injectable,
  NotFoundException, ServiceUnavailableException,
} from '@nestjs/common';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { ConfigService } from '@nestjs/config';
import { Strategy as JwtStrategy, ExtractJwt } from 'passport-jwt';
import { PassportStrategy } from '@nestjs/passport';
import { Request, Response } from 'express';
import { IsEmail, IsString, MinLength, MaxLength, IsOptional, Matches, IsIn } from 'class-validator';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import * as argon2 from 'argon2';
import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { UsersService } from '../users/users.service';
import { NotificationsService } from '../notifications/notifications.service';
import { MailService } from '../mail/mail.service';
import { AuthGuard as PassportAuthGuard } from '@nestjs/passport';
import { nanoid } from 'nanoid';
import { UsersModule } from '../users/users.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { SmsModule } from '../sms/sms.module';
import { TermiiService } from '../sms/termii.service';
import { WhatsappVerifyController, WhatsappVerifyService } from './whatsapp';
import { TotpService } from './totp.service';

// ── DTOs ─────────────────────────────────────────────────────

export class RegisterDto {
  @IsEmail({}, { message: 'Please provide a valid email address' })
  email: string;

  @IsString()
  @MinLength(2) @MaxLength(50)
  firstName: string;

  @IsString()
  @MinLength(2) @MaxLength(50)
  lastName: string;

  @IsString()
  @MinLength(3) @MaxLength(30)
  @Matches(/^[a-zA-Z0-9_]+$/, { message: 'Username can only contain letters, numbers, and underscores' })
  username: string;

  @IsString()
  @MinLength(8, { message: 'Password must be at least 8 characters' })
  @Matches(
    /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)/,
    { message: 'Password must contain uppercase, lowercase, and a number' },
  )
  password: string;

  @IsString()
  @Matches(/^\+?\d{10,15}$/, { message: 'Enter a valid phone number' })
  phone: string;

  @IsString()
  phoneVerifiedToken: string;

  @IsOptional()
  @IsString()
  @MaxLength(200000)
  avatarUrl?: string;
}

export class SendPhoneOtpDto {
  @IsString()
  @Matches(/^\+?\d{10,15}$/, { message: 'Enter a valid phone number' })
  phone: string;
}

export class VerifyPhoneOtpDto {
  @IsString()
  otpToken: string;

  @IsString()
  @MinLength(6) @MaxLength(6)
  code: string;
}

export class LoginDto {
  @IsEmail()
  email: string;

  @IsString()
  @MinLength(1)
  password: string;
}

export class ForgotPasswordDto {
  @IsEmail()
  email: string;
}

export class ResetPasswordDto {
  @IsString()
  token: string;

  @IsString()
  @MinLength(8)
  @Matches(/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)/, { message: 'Password must contain uppercase, lowercase, and a number' })
  newPassword: string;
}

export class SetTransactionPinDto {
  @IsString()
  @Matches(/^\d{4}$/, { message: 'PIN must be exactly 4 digits' })
  pin: string;
}

export class AppPinDto {
  @IsString()
  @Matches(/^\d{6}$/, { message: 'App PIN must be exactly 6 digits' })
  pin: string;
}

export class ResetAppPinDto {
  @IsString()
  @MinLength(4, { message: 'Enter the code sent to your email' })
  otp: string;

  @IsString()
  @Matches(/^\d{6}$/, { message: 'App PIN must be exactly 6 digits' })
  newPin: string;
}

export class VerifyEmailDto {
  @IsString()
  token: string;
}

export class ResendVerificationDto {
  @IsEmail({}, { message: 'Please provide a valid email address' })
  email: string;
}

export class VerifyPasswordDto {
  @IsString()
  @MinLength(1)
  password: string;
}

export class ChangePinDto {
  @IsString()
  @MinLength(4, { message: 'Enter the code sent to your email' })
  otp: string;

  @IsString()
  @Matches(/^\d{4}$/, { message: 'PIN must be exactly 4 digits' })
  newPin: string;
}

// ── 2FA DTOs ─────────────────────────────────────────────────

export class TwoFactorSendDto {
  @IsIn(['enable', 'disable'])
  purpose: 'enable' | 'disable';
}

// Exactly 6 digits (used to turn 2FA on)
export class TwoFactorCodeDto {
  @IsString()
  @Matches(/^\d{6}$/, { message: 'Enter the 6-digit code' })
  code: string;
}

// A 6-digit code OR a backup code like "a1b2c-3d4e5"
export class DisableTwoFactorDto {
  @IsString()
  @MinLength(1, { message: 'Enter your password' })
  password: string;

  @IsString()
  @Matches(/^[A-Za-z0-9\s-]{6,16}$/, { message: 'Enter the 6-digit code or a backup code' })
  code: string;
}

export class TwoFactorLoginDto {
  @IsString()
  twoFactorToken: string;

  @IsString()
  @Matches(/^[A-Za-z0-9\s-]{6,16}$/, { message: 'Enter the 6-digit code or a backup code' })
  code: string;
}

export class TwoFactorResendDto {
  @IsString()
  twoFactorToken: string;
}

export class TotpSetupDto {
  @IsString()
  @MinLength(1, { message: 'Enter your password' })
  password: string;
}

export class RegenerateBackupCodesDto {
  @IsString()
  @MinLength(1, { message: 'Enter your password' })
  password: string;

  @IsString()
  @Matches(/^[A-Za-z0-9\s-]{6,16}$/, { message: 'Enter the 6-digit code or a backup code' })
  code: string;
}

// Change password while logged in. `code` is only needed when 2FA is on.
export class ChangePasswordDto {
  @IsString()
  @MinLength(1, { message: 'Enter your current password' })
  currentPassword: string;

  @IsString()
  @MinLength(8, { message: 'Password must be at least 8 characters' })
  @Matches(/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)/, { message: 'Password must contain uppercase, lowercase, and a number' })
  newPassword: string;

  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z0-9\s-]{6,16}$/, { message: 'Enter the 6-digit code or a backup code' })
  code?: string;
}

type TwoFactorType = '2fa_enable' | '2fa_disable' | '2fa_login' | '2fa_password';

// A new verification email can be sent at most once per this many milliseconds, per person
const VERIFY_EMAIL_COOLDOWN_MS = 60 * 1000;

// After this many wrong 2FA codes inside the window, login 2FA is paused for that person
const TFA_MAX_FAILS = 5;
const TFA_FAIL_WINDOW_MS = 15 * 60 * 1000;

const BACKUP_CODE_COUNT = 10;

// ── JWT Strategies ────────────────────────────────────────────

@Injectable()
export class JwtAccessStrategy extends PassportStrategy(JwtStrategy, 'jwt') {
  constructor(
    private readonly configService: ConfigService,
    private readonly prisma: PrismaService,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: configService.get<string>('jwt.secret'),
    });
  }

  async validate(payload: any) {
    const user = await this.prisma.user.findUnique({
      where: { id: payload.sub },
      select: {
        id: true, email: true, username: true, firstName: true, lastName: true,
        role: true, status: true, isEmailVerified: true, deletedAt: true,
      },
    });
    if (!user) throw new UnauthorizedException('User not found');
    if (user.deletedAt) throw new UnauthorizedException('Account no longer exists');
    if (user.status === 'SUSPENDED') throw new UnauthorizedException('Account suspended');
    if (user.status === 'BANNED') throw new UnauthorizedException('Account banned');
    return user;
  }
}

@Injectable()
export class JwtRefreshStrategy extends PassportStrategy(JwtStrategy, 'jwt-refresh') {
  constructor(private readonly configService: ConfigService) {
    super({
      jwtFromRequest: ExtractJwt.fromExtractors([
        (req: Request) => req?.cookies?.refresh_token,
      ]),
      ignoreExpiration: false,
      secretOrKey: configService.get<string>('jwt.refreshSecret'),
      passReqToCallback: true,
    });
  }

  async validate(req: Request, payload: any) {
    const refreshToken = req?.cookies?.refresh_token;
    return { ...payload, refreshToken };
  }
}

// ── Guards ────────────────────────────────────────────────────

@Injectable()
export class JwtAuthGuard extends PassportAuthGuard('jwt') {}

@Injectable()
export class JwtRefreshGuard extends PassportAuthGuard('jwt-refresh') {}

// ── Auth Service ─────────────────────────────────────────────

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    private readonly usersService: UsersService,
    private readonly notificationsService: NotificationsService,
    private readonly mailService: MailService,
    private readonly termii: TermiiService,
    private readonly totp: TotpService,
  ) {}

  async register(dto: RegisterDto, ipAddress: string) {
    let phonePayload: any;
    try {
      phonePayload = this.jwtService.verify(dto.phoneVerifiedToken, { secret: this.configService.get('jwt.secret') });
    } catch {
      throw new BadRequestException('Phone verification expired. Please verify your phone number again.');
    }
    if (!phonePayload?.verified || phonePayload.phone !== dto.phone) {
      throw new BadRequestException('Phone verification does not match. Please verify your phone number again.');
    }

    const existingPhone = await this.prisma.user.findFirst({ where: { phone: dto.phone } });
    if (existingPhone) throw new ConflictException('Phone number already registered');

    const existingEmail = await this.prisma.user.findUnique({ where: { email: dto.email.toLowerCase() } });
    if (existingEmail) throw new ConflictException('Email already registered');

    const existingUsername = await this.prisma.user.findUnique({ where: { username: dto.username.toLowerCase() } });
    if (existingUsername) throw new ConflictException('Username already taken');

    const passwordHash = await argon2.hash(dto.password, { type: argon2.argon2id, memoryCost: 65536, timeCost: 3 });

    const user = await this.prisma.executeTransaction(async (tx) => {
      const newUser = await tx.user.create({
        data: {
          email: dto.email.toLowerCase(),
          username: dto.username.toLowerCase(),
          firstName: dto.firstName,
          lastName: dto.lastName,
          passwordHash,
          phone: dto.phone,
          isPhoneVerified: true,
          status: 'PENDING_VERIFICATION',
        },
      });
      await tx.wallet.create({ data: { userId: newUser.id } });
      return newUser;
    });

    if (dto.avatarUrl) {
      await this.usersService.uploadAvatarFromDataUrl(user.id, dto.avatarUrl);
    }

    this.sendVerificationEmail(user.id, user.email, user.firstName).catch((err) => {
      console.error(`[register] sendVerificationEmail failed for ${user.email}:`, err);
    });

    await this.prisma.auditLog.create({
      data: { actorId: user.id, action: 'USER_REGISTERED', entityType: 'User', entityId: user.id, ipAddress },
    }).catch((err) => {
      console.error(`[register] auditLog failed for ${user.id}:`, err);
    });

    return { message: 'Registration successful. Please check your email to verify your account.' };
  }

  async login(dto: LoginDto, ipAddress: string, userAgent: string, res: Response) {
    const user = await this.prisma.user.findUnique({
      where: { email: dto.email.toLowerCase() },
      select: {
        id: true, email: true, passwordHash: true, status: true, firstName: true,
        role: true, isEmailVerified: true, deletedAt: true,
        twoFactorEnabled: true, twoFactorMethod: true,
      },
    });

    const logAttempt = async (success: boolean, reason?: string) => {
      await this.prisma.loginAttempt.create({
        data: { userId: user?.id, email: dto.email.toLowerCase(), ipAddress, userAgent, success, reason },
      });
    };

    if (!user || !user.passwordHash) {
      await logAttempt(false, 'USER_NOT_FOUND');
      throw new UnauthorizedException('Invalid email or password');
    }

    const activeLock = await this.getActiveAccountPinLock(user.id);
    if (activeLock) {
      await logAttempt(false, 'ACCOUNT_PIN_LOCKED');
      throw new ForbiddenException(this.formatLockMessage(activeLock));
    }

    const passwordValid = await argon2.verify(user.passwordHash, dto.password);
    if (!passwordValid) {
      await logAttempt(false, 'WRONG_PASSWORD');
      throw new UnauthorizedException('Invalid email or password');
    }

    if (!user.isEmailVerified) {
      await logAttempt(false, 'EMAIL_NOT_VERIFIED');
      // The password was right, so instead of leaving the person stuck we send a fresh link
      // (at most one per minute). The sign-in page also shows a "Resend verification email" button.
      let result: 'sent' | 'cooldown' | 'blocked' | 'failed' = 'failed';
      try { result = await this.issueVerificationEmail(user); } catch { result = 'failed'; }
      const note =
        result === 'sent'     ? ' We just sent you a new verification link.' :
        result === 'cooldown' ? ' A verification link was sent a moment ago. Check your inbox and spam folder.' :
                                ' Use "Resend verification email" below.';
      throw new UnauthorizedException(`Please verify your email before logging in.${note}`);
    }

    if (user.deletedAt)              { await logAttempt(false, 'ACCOUNT_DELETED');   throw new UnauthorizedException('This account no longer exists.'); }
    if (user.status === 'SUSPENDED') { await logAttempt(false, 'ACCOUNT_SUSPENDED'); throw new UnauthorizedException('Account suspended. Contact support.'); }
    if (user.status === 'BANNED')    { await logAttempt(false, 'ACCOUNT_BANNED');    throw new UnauthorizedException('Account banned.'); }

    // 2FA: password was right, but no session until the second step is confirmed.
    if (user.twoFactorEnabled) {
      const twoFactorToken = this.jwtService.sign(
        { uid: user.id, purpose: '2fa-login' },
        { secret: this.tfaSecret(), expiresIn: '10m' },
      );

      // Authenticator app: nothing to send, the person opens their app.
      if (user.twoFactorMethod === 'AUTHENTICATOR') {
        return { twoFactorRequired: true, twoFactorToken, twoFactorMethod: 'AUTHENTICATOR' };
      }

      // Email: same as before.
      const email = await this.issueTwoFactorCode(user.id, '2fa_login', 5 * 60 * 1000);
      return { twoFactorRequired: true, twoFactorToken, twoFactorMethod: 'EMAIL', maskedEmail: this.maskEmail(email) };
    }

    await logAttempt(true);
    return this.generateTokensAndLogin(user, ipAddress, userAgent, res);
  }

  async generateTokensAndLogin(user: any, ipAddress: string, userAgent: string, res: Response) {
    const payload = { sub: user.id, email: user.email, role: user.role };

    const accessToken = this.jwtService.sign(payload, {
      secret: this.configService.get('jwt.secret'),
      expiresIn: this.configService.get('jwt.expiresIn'),
    });

    const refreshToken = this.jwtService.sign(payload, {
      secret: this.configService.get('jwt.refreshSecret'),
      expiresIn: this.configService.get('jwt.refreshExpiresIn'),
    });

    const refreshExpiry = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

    await this.prisma.executeTransaction(async (tx) => {
      await tx.refreshToken.upsert({
        where:  { token: refreshToken },
        update: { isRevoked: false, expiresAt: refreshExpiry },
        create: { userId: user.id, token: refreshToken, isRevoked: false, expiresAt: refreshExpiry },
      });
      await tx.session.create({
        data: { userId: user.id, ipAddress, userAgent, deviceInfo: userAgent, expiresAt: refreshExpiry },
      });
    });

    res.cookie('refresh_token', refreshToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      maxAge: 7 * 24 * 60 * 60 * 1000,
      domain: process.env.COOKIE_DOMAIN || 'localhost',
    });

    const fullUser = await this.prisma.user.findUnique({
      where: { id: user.id },
      select: {
        id: true, email: true, username: true, firstName: true, lastName: true,
        avatarUrl: true, role: true, status: true, isEmailVerified: true,
        hasTransactionPin: true, reputationScore: true, createdAt: true,
      },
    });

    return { accessToken, user: fullUser };
  }

  async refreshTokens(userId: string, oldToken: string, res: Response) {
    const stored = await this.prisma.refreshToken.findFirst({
      where: { token: oldToken, userId, isRevoked: false },
      include: { user: { select: { id: true, email: true, role: true, status: true } } },
    });

    if (!stored || stored.expiresAt < new Date()) {
      throw new UnauthorizedException('Invalid or expired refresh token');
    }

    await this.prisma.refreshToken.update({ where: { id: stored.id }, data: { isRevoked: true } });
    return this.generateTokensAndLogin(stored.user, '', '', res);
  }

  async logout(userId: string, refreshToken: string, res: Response) {
    await this.prisma.refreshToken.updateMany({
      where: { userId, token: refreshToken },
      data: { isRevoked: true },
    });
    res.clearCookie('refresh_token');
    return { message: 'Logged out successfully' };
  }

  // ── Two-factor authentication (email OTP) ──────────────────

  private tfaSecret(): string {
    return `${this.configService.get<string>('jwt.secret')}:2fa`;
  }

  private tfaHash(userId: string, type: TwoFactorType, code: string): string {
    return createHmac('sha256', this.configService.get<string>('jwt.secret')!)
      .update(`2fa:${userId}:${type}:${code}`)
      .digest('hex');
  }

  private maskEmail(email: string): string {
    const [name, domain] = email.split('@');
    if (!domain) return email;
    return `${name.slice(0, 2)}${'*'.repeat(Math.max(name.length - 2, 1))}@${domain}`;
  }

  // Generates + emails a code. Older unused codes of the same type are
  // invalidated so only the newest one works. Returns the user's email.
  private async issueTwoFactorCode(userId: string, type: TwoFactorType, ttlMs: number): Promise<string> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { email: true, firstName: true },
    });
    if (!user) throw new NotFoundException('User not found');

    const code = randomInt(100000, 1000000).toString();

    await this.prisma.verificationToken.updateMany({
      where: { userId, type, usedAt: null },
      data: { usedAt: new Date() },
    });
    await this.prisma.verificationToken.create({
      data: { userId, token: this.tfaHash(userId, type, code), type, expiresAt: new Date(Date.now() + ttlMs) },
    });

    // MailService.send() returns false on failure instead of throwing.
    let sent = false;
    try {
      sent = await this.mailService.sendTwoFactorOtp(user.email, user.firstName, code, type as any);
    } catch (err) {
      console.error('[2fa] email send failed:', err);
    }
    if (!sent) {
      // mark the unusable code as used so it can't be guessed later
      await this.prisma.verificationToken.updateMany({
        where: { userId, type, usedAt: null },
        data: { usedAt: new Date() },
      }).catch(() => {});
      throw new ServiceUnavailableException('Could not send the code right now. Please try again shortly.');
    }
    return user.email;
  }

  // Single-use: updateMany with usedAt:null guards against two requests
  // consuming the same code at once.
  private async consumeTwoFactorCode(userId: string, type: TwoFactorType, code: string): Promise<void> {
    const record = await this.prisma.verificationToken.findFirst({
      where: {
        userId, type, token: this.tfaHash(userId, type, code.trim()),
        usedAt: null, expiresAt: { gt: new Date() },
      },
    });
    if (!record) throw new BadRequestException('Incorrect or expired code');

    const claimed = await this.prisma.verificationToken.updateMany({
      where: { id: record.id, usedAt: null },
      data: { usedAt: new Date() },
    });
    if (claimed.count !== 1) throw new BadRequestException('Incorrect or expired code');
  }

  async sendTwoFactorOtp(userId: string, purpose: 'enable' | 'disable') {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { twoFactorEnabled: true, twoFactorMethod: true },
    });
    if (!user) throw new NotFoundException('User not found');
    if (purpose === 'enable' && user.twoFactorEnabled) throw new BadRequestException('Two-factor authentication is already on');
    if (purpose === 'disable' && !user.twoFactorEnabled) throw new BadRequestException('Two-factor authentication is already off');
    if (purpose === 'disable' && user.twoFactorMethod === 'AUTHENTICATOR') {
      throw new BadRequestException('Use the 6-digit code from your authenticator app (or a backup code).');
    }

    const email = await this.issueTwoFactorCode(userId, purpose === 'enable' ? '2fa_enable' : '2fa_disable', 10 * 60 * 1000);
    return { message: 'Code sent to your email', maskedEmail: this.maskEmail(email) };
  }

  async enableTwoFactor(userId: string, code: string) {
    await this.consumeTwoFactorCode(userId, '2fa_enable', code);
    await this.prisma.user.update({
      where: { id: userId },
      data: {
        twoFactorEnabled: true,
        twoFactorMethod: 'EMAIL',
        totpSecretEncrypted: null,
        totpPendingEncrypted: null,
        totpLastStep: null,
        backupCodeHashes: { set: [] },
      },
    });
    await this.prisma.auditLog.create({
      data: { actorId: userId, action: 'TWO_FACTOR_ENABLED', entityType: 'User', entityId: userId, metadata: { method: 'EMAIL' } },
    }).catch(() => {});
    return { twoFactorEnabled: true, twoFactorMethod: 'EMAIL' };
  }

  async disableTwoFactor(userId: string, dto: DisableTwoFactorDto) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { twoFactorEnabled: true, twoFactorMethod: true },
    });
    if (!user) throw new NotFoundException('User not found');
    if (!user.twoFactorEnabled) throw new BadRequestException('Two-factor authentication is already off');

    const pwOk = await this.verifyPassword(userId, dto.password);
    if (!pwOk) throw new UnauthorizedException('Incorrect password');

    if (user.twoFactorMethod === 'AUTHENTICATOR') {
      await this.verifyTotpOrBackup(userId, dto.code);
    } else {
      await this.consumeTwoFactorCode(userId, '2fa_disable', dto.code);
    }

    await this.prisma.user.update({
      where: { id: userId },
      data: {
        twoFactorEnabled: false,
        twoFactorMethod: 'EMAIL',
        totpSecretEncrypted: null,
        totpPendingEncrypted: null,
        totpLastStep: null,
        backupCodeHashes: { set: [] },
      },
    });
    await this.prisma.auditLog.create({
      data: { actorId: userId, action: 'TWO_FACTOR_DISABLED', entityType: 'User', entityId: userId, metadata: { method: user.twoFactorMethod } },
    }).catch(() => {});
    return { twoFactorEnabled: false };
  }

  // ── Two-factor authentication (authenticator app / TOTP) ───

  private backupHash(userId: string, rawCode: string): string {
    return createHmac('sha256', this.configService.get<string>('jwt.secret')!)
      .update(`2fa-backup:${userId}:${rawCode}`)
      .digest('hex');
  }

  // Returns the codes to show the person ONCE ("a1b2c-3d4e5") and the hashes to store.
  private makeBackupCodes(userId: string): { plain: string[]; hashes: string[] } {
    const plain: string[] = [];
    const hashes: string[] = [];
    for (let i = 0; i < BACKUP_CODE_COUNT; i++) {
      const hex = randomBytes(5).toString('hex'); // 10 characters
      plain.push(`${hex.slice(0, 5)}-${hex.slice(5)}`);
      hashes.push(this.backupHash(userId, hex));
    }
    return { plain, hashes };
  }

  async getTwoFactorStatus(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { twoFactorEnabled: true, twoFactorMethod: true, backupCodeHashes: true },
    });
    if (!user) throw new NotFoundException('User not found');
    return {
      twoFactorEnabled: user.twoFactorEnabled,
      twoFactorMethod: user.twoFactorMethod,
      backupCodesRemaining: user.twoFactorMethod === 'AUTHENTICATOR' ? user.backupCodeHashes.length : 0,
    };
  }

  // Step 1: needs the password. Makes a secret and keeps it as "pending" until the first code is confirmed.
  async startTotpSetup(userId: string, password: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { email: true, twoFactorEnabled: true, twoFactorMethod: true },
    });
    if (!user) throw new NotFoundException('User not found');
    if (user.twoFactorEnabled && user.twoFactorMethod === 'AUTHENTICATOR') {
      throw new BadRequestException('Authenticator app is already on');
    }

    const pwOk = await this.verifyPassword(userId, password);
    if (!pwOk) throw new UnauthorizedException('Incorrect password');

    const secret = this.totp.generateSecret();
    await this.prisma.user.update({
      where: { id: userId },
      data: { totpPendingEncrypted: this.totp.encrypt(secret) },
    });

    const qrDataUrl = await this.totp.qrDataUrl(this.totp.keyUri(user.email, secret));
    return { qrDataUrl, manualKey: secret };
  }

  // Step 2: the person types the first code from their app. If it is right, turn it on.
  async enableTotp(userId: string, code: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { totpPendingEncrypted: true },
    });
    if (!user) throw new NotFoundException('User not found');
    if (!user.totpPendingEncrypted) {
      throw new BadRequestException('Start the setup again to get a new QR code.');
    }

    const secret = this.totp.decrypt(user.totpPendingEncrypted);
    const step = this.totp.checkStep(code.trim(), secret);
    if (step === null) throw new BadRequestException('Incorrect code. Check the code in your app and try again.');

    const backup = this.makeBackupCodes(userId);
    await this.prisma.user.update({
      where: { id: userId },
      data: {
        twoFactorEnabled: true,
        twoFactorMethod: 'AUTHENTICATOR',
        totpSecretEncrypted: this.totp.encrypt(secret),
        totpPendingEncrypted: null,
        totpLastStep: step,
        backupCodeHashes: { set: backup.hashes },
      },
    });
    await this.prisma.auditLog.create({
      data: { actorId: userId, action: 'TWO_FACTOR_ENABLED', entityType: 'User', entityId: userId, metadata: { method: 'AUTHENTICATOR' } },
    }).catch(() => {});

    return { twoFactorEnabled: true, twoFactorMethod: 'AUTHENTICATOR', backupCodes: backup.plain };
  }

  async regenerateBackupCodes(userId: string, dto: RegenerateBackupCodesDto) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { twoFactorEnabled: true, twoFactorMethod: true },
    });
    if (!user) throw new NotFoundException('User not found');
    if (!user.twoFactorEnabled || user.twoFactorMethod !== 'AUTHENTICATOR') {
      throw new BadRequestException('Backup codes are only used with the authenticator app.');
    }

    const pwOk = await this.verifyPassword(userId, dto.password);
    if (!pwOk) throw new UnauthorizedException('Incorrect password');
    await this.verifyTotpOrBackup(userId, dto.code);

    const backup = this.makeBackupCodes(userId);
    await this.prisma.user.update({
      where: { id: userId },
      data: { backupCodeHashes: { set: backup.hashes } },
    });
    await this.prisma.auditLog.create({
      data: { actorId: userId, action: 'TWO_FACTOR_BACKUP_CODES_REGENERATED', entityType: 'User', entityId: userId },
    }).catch(() => {});

    return { backupCodes: backup.plain };
  }

  // Accepts the 6-digit app code OR a backup code. Throws if wrong.
  // - an app code can only be used once (its 30-second step is saved)
  // - a backup code works once and is then removed
  private async verifyTotpOrBackup(userId: string, rawCode: string): Promise<void> {
    const bad = () => new BadRequestException('Incorrect or expired code');

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { totpSecretEncrypted: true, backupCodeHashes: true },
    });
    if (!user) throw bad();

    const clean = rawCode.trim().toLowerCase().replace(/[\s-]/g, '');

    // 6-digit app code
    if (/^\d{6}$/.test(clean)) {
      if (!user.totpSecretEncrypted) throw bad();
      const step = this.totp.checkStep(clean, this.totp.decrypt(user.totpSecretEncrypted));
      if (step === null) throw bad();

      const claimed = await this.prisma.user.updateMany({
        where: { id: userId, OR: [{ totpLastStep: null }, { totpLastStep: { lt: step } }] },
        data: { totpLastStep: step },
      });
      if (claimed.count !== 1) throw bad(); // this code was already used
      return;
    }

    // backup code (10 letters/numbers, dash and spaces ignored)
    if (/^[a-f0-9]{10}$/.test(clean)) {
      const hash = this.backupHash(userId, clean);
      if (!user.backupCodeHashes.includes(hash)) throw bad();

      const claimed = await this.prisma.user.updateMany({
        where: { id: userId, backupCodeHashes: { has: hash } },
        data: { backupCodeHashes: { set: user.backupCodeHashes.filter((h) => h !== hash) } },
      });
      if (claimed.count !== 1) throw bad();
      return;
    }

    throw bad();
  }

  private readTwoFactorToken(token: string): string {
    let payload: any;
    try {
      payload = this.jwtService.verify(token, { secret: this.tfaSecret() });
    } catch {
      throw new UnauthorizedException('Your sign-in session expired. Please log in again.');
    }
    if (payload?.purpose !== '2fa-login' || !payload?.uid) {
      throw new UnauthorizedException('Invalid sign-in session. Please log in again.');
    }
    return payload.uid as string;
  }

  async resendTwoFactorLogin(token: string) {
    const userId = this.readTwoFactorToken(token);

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { twoFactorMethod: true },
    });
    if (user?.twoFactorMethod === 'AUTHENTICATOR') {
      throw new BadRequestException('Your code comes from your authenticator app. Nothing is sent by email.');
    }

    const email = await this.issueTwoFactorCode(userId, '2fa_login', 5 * 60 * 1000);
    return { message: 'A new code has been sent', maskedEmail: this.maskEmail(email) };
  }

  async verifyTwoFactorLogin(dto: TwoFactorLoginDto, ipAddress: string, userAgent: string, res: Response) {
    const userId = this.readTwoFactorToken(dto.twoFactorToken);

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true, email: true, status: true, role: true, deletedAt: true,
        twoFactorEnabled: true, twoFactorMethod: true,
      },
    });
    if (!user || user.deletedAt || user.status === 'SUSPENDED' || user.status === 'BANNED') {
      throw new UnauthorizedException('Unable to sign in. Contact support.');
    }

    // Too many wrong codes recently: stop guessing (6-digit codes can otherwise be brute-forced)
    const recentFails = await this.prisma.loginAttempt.count({
      where: {
        userId: user.id, success: false, reason: 'TWO_FACTOR_FAILED',
        createdAt: { gt: new Date(Date.now() - TFA_FAIL_WINDOW_MS) },
      },
    });
    if (recentFails >= TFA_MAX_FAILS) {
      throw new HttpException(
        'Too many incorrect codes. Please wait 15 minutes and log in again.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const logAttempt = (success: boolean, reason?: string) =>
      this.prisma.loginAttempt.create({
        data: { userId: user.id, email: user.email, ipAddress, userAgent, success, reason },
      }).catch(() => {});

    try {
      if (user.twoFactorMethod === 'AUTHENTICATOR') {
        await this.verifyTotpOrBackup(user.id, dto.code);
      } else {
        await this.consumeTwoFactorCode(user.id, '2fa_login', dto.code);
      }
    } catch (err) {
      await logAttempt(false, 'TWO_FACTOR_FAILED');
      throw err;
    }

    await logAttempt(true);
    return this.generateTokensAndLogin(user, ipAddress, userAgent, res);
  }

  // ── Phone OTP (pre-registration) ───────────────────────────

  private otpHash(phone: string, code: string): string {
    return createHmac('sha256', this.configService.get<string>('jwt.secret')!)
      .update(`phone-otp:${phone}:${code}`)
      .digest('hex');
  }

  async sendPhoneOtp(phone: string) {
    const digits = phone.replace(/\D/g, '');
    const existing = await this.prisma.user.findFirst({ where: { phone: { contains: digits.slice(-10) } } });
    if (existing) throw new ConflictException('This phone number is already registered.');

    const code = randomInt(100000, 1000000).toString();

    const otpToken = this.jwtService.sign(
      { phone, h: this.otpHash(phone, code) },
      { secret: this.configService.get('jwt.secret'), expiresIn: '10m' },
    );

    // sendOtp() returns false on failure instead of throwing, so check the result.
    let sent = false;
    try {
      sent = await this.termii.sendOtp(phone, code);
    } catch (err) {
      console.error('[sendPhoneOtp] SMS send failed:', err);
    }
    if (!sent) throw new ServiceUnavailableException('Could not send SMS right now. Please try again shortly.');

    return { message: 'Code sent to your phone', otpToken };
  }

  async verifyPhoneOtp(dto: VerifyPhoneOtpDto) {
    let payload: any;
    try {
      payload = this.jwtService.verify(dto.otpToken, { secret: this.configService.get('jwt.secret') });
    } catch {
      throw new BadRequestException('Code expired or invalid. Please request a new one.');
    }

    const expected = Buffer.from(String(payload.h || ''));
    const got = Buffer.from(this.otpHash(payload.phone, dto.code.trim()));
    if (expected.length !== got.length || !timingSafeEqual(expected, got)) {
      throw new BadRequestException('Incorrect code');
    }

    const phoneVerifiedToken = this.jwtService.sign(
      { phone: payload.phone, verified: true },
      { secret: this.configService.get('jwt.secret'), expiresIn: '15m' },
    );

    return { message: 'Phone verified', phoneVerifiedToken };
  }

  // ── Email verification ─────────────────────────────────────

  // Creates a new 24-hour link and emails it. Every older UNUSED link is cancelled first,
  // so only the newest one works. Returns true when the email was handed to the mail service.
  async sendVerificationEmail(userId: string, email: string, firstName: string): Promise<boolean> {
    await this.prisma.verificationToken.updateMany({
      where: { userId, type: 'email_verification', usedAt: null },
      data: { usedAt: new Date() },
    });

    const token = nanoid(64);
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const record = await this.prisma.verificationToken.create({
      data: { userId, token, type: 'email_verification', expiresAt },
    });

    const sent = await this.mailService.sendEmailVerification(email, firstName, token);
    if (!sent) {
      // the email never left: cancel this link so it cannot count as "sent a moment ago" and the person can retry at once
      await this.prisma.verificationToken.update({ where: { id: record.id }, data: { usedAt: new Date() } }).catch(() => {});
    }
    return sent;
  }

  // Sends a fresh link unless one was already sent in the last minute.
  //   'sent'     a new email went out
  //   'cooldown' one went out less than a minute ago (nothing sent)
  //   'blocked'  the account is deleted, suspended or banned (nothing sent)
  //   'failed'   the mail service could not send it
  async issueVerificationEmail(user: {
    id: string; email: string; firstName: string; status?: string | null; deletedAt?: Date | null;
  }): Promise<'sent' | 'cooldown' | 'blocked' | 'failed'> {
    if (user.deletedAt || user.status === 'BANNED' || user.status === 'SUSPENDED') return 'blocked';

    const recent = await this.prisma.verificationToken.findFirst({
      where: {
        userId: user.id, type: 'email_verification', usedAt: null,
        createdAt: { gt: new Date(Date.now() - VERIFY_EMAIL_COOLDOWN_MS) },
      },
      select: { id: true },
    });
    if (recent) return 'cooldown';

    const sent = await this.sendVerificationEmail(user.id, user.email, user.firstName);
    return sent ? 'sent' : 'failed';
  }

  // Used by the "Resend verification email" button. The answer is the same whether or not the
  // email has an account, so nobody can use it to find out who is registered.
  async resendVerification(email: string) {
    const generic = { message: 'If that email is waiting to be verified, a new link has been sent. Check your inbox and spam folder.' };

    const user = await this.prisma.user.findUnique({
      where: { email: email.toLowerCase() },
      select: { id: true, email: true, firstName: true, status: true, deletedAt: true, isEmailVerified: true },
    });
    if (!user || user.isEmailVerified) return generic;

    const result = await this.issueVerificationEmail(user);
    if (result === 'failed') {
      throw new ServiceUnavailableException('Could not send the email right now. Please try again shortly.');
    }
    return generic;
  }

  async verifyEmail(dto: VerifyEmailDto) {
    const record = await this.prisma.verificationToken.findUnique({ where: { token: dto.token } });
    if (!record) throw new BadRequestException('Invalid verification token');
    if (record.expiresAt < new Date()) throw new BadRequestException('Verification token expired. Please request a new verification email from the sign-in page.');
    if (record.usedAt) throw new BadRequestException('This link was already used or was replaced by a newer email. If you still cannot sign in, request a new verification email from the sign-in page.');

    await this.prisma.executeTransaction(async (tx) => {
      await tx.user.update({ where: { id: record.userId }, data: { isEmailVerified: true, status: 'ACTIVE' } });
      await tx.verificationToken.update({ where: { id: record.id }, data: { usedAt: new Date() } });
    });

    return { message: 'Email verified successfully' };
  }

  async forgotPassword(dto: ForgotPasswordDto) {
    const user = await this.prisma.user.findUnique({ where: { email: dto.email.toLowerCase() } });
    if (!user) return { message: 'If that email exists, a reset link has been sent.' };

    const token = nanoid(64);
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000);

    await this.prisma.passwordReset.create({ data: { userId: user.id, token, expiresAt } });

    await this.mailService.sendPasswordReset(user.email, user.firstName, token);

    return { message: 'If that email exists, a reset link has been sent.' };
  }

  async resetPassword(dto: ResetPasswordDto) {
    const record = await this.prisma.passwordReset.findUnique({ where: { token: dto.token } });
    if (!record) throw new BadRequestException('Invalid reset token');
    if (record.expiresAt < new Date()) throw new BadRequestException('Reset token expired');
    if (record.usedAt) throw new BadRequestException('Token already used');

    const passwordHash = await argon2.hash(dto.newPassword, { type: argon2.argon2id });

    await this.prisma.executeTransaction(async (tx) => {
      await tx.user.update({ where: { id: record.userId }, data: { passwordHash } });
      await tx.passwordReset.update({ where: { id: record.id }, data: { usedAt: new Date() } });
      await tx.refreshToken.updateMany({ where: { userId: record.userId }, data: { isRevoked: true } });
    });

    return { message: 'Password reset successfully. Please log in with your new password.' };
  }

  async verifyPassword(userId: string, password: string): Promise<boolean> {
    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { passwordHash: true } });
    if (!user?.passwordHash) return false;
    return argon2.verify(user.passwordHash, password);
  }

  // ── Change password (logged in) ────────────────────────────

  // Email-2FA users: emails the code needed to change the password.
  // Authenticator users: nothing is sent (they use their app or a backup code).
  async sendChangePasswordCode(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { twoFactorEnabled: true, twoFactorMethod: true },
    });
    if (!user) throw new NotFoundException('User not found');
    if (!user.twoFactorEnabled) return { required: false };
    if (user.twoFactorMethod === 'AUTHENTICATOR') {
      throw new BadRequestException('Use the 6-digit code from your authenticator app (or a backup code).');
    }

    const email = await this.issueTwoFactorCode(userId, '2fa_password', 10 * 60 * 1000);
    return { required: true, message: 'Code sent to your email', maskedEmail: this.maskEmail(email) };
  }

  // Every failure here is a 400 (not 401) on purpose: a 401 would make the web app think
  // the login expired and sign the person out.
  async changePassword(userId: string, dto: ChangePasswordDto, currentRefreshToken?: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { passwordHash: true, twoFactorEnabled: true, twoFactorMethod: true },
    });
    if (!user?.passwordHash) throw new NotFoundException('User not found');

    const currentOk = await argon2.verify(user.passwordHash, dto.currentPassword);
    if (!currentOk) throw new BadRequestException('Incorrect current password');

    if (await argon2.verify(user.passwordHash, dto.newPassword)) {
      throw new BadRequestException('Your new password must be different from the current one');
    }

    // 2FA on: a code is needed too, so someone holding an unlocked phone cannot change the password
    if (user.twoFactorEnabled) {
      if (!dto.code) throw new BadRequestException('Enter your 2FA code to change your password');
      if (user.twoFactorMethod === 'AUTHENTICATOR') {
        await this.verifyTotpOrBackup(userId, dto.code);
      } else {
        await this.consumeTwoFactorCode(userId, '2fa_password', dto.code);
      }
    }

    const passwordHash = await argon2.hash(dto.newPassword, { type: argon2.argon2id, memoryCost: 65536, timeCost: 3 });

    await this.prisma.executeTransaction(async (tx) => {
      await tx.user.update({ where: { id: userId }, data: { passwordHash } });
      // log out every OTHER device; this device keeps its session
      await tx.refreshToken.updateMany({
        where: {
          userId, isRevoked: false,
          ...(currentRefreshToken ? { token: { not: currentRefreshToken } } : {}),
        },
        data: { isRevoked: true },
      });
    });

    await this.prisma.auditLog.create({
      data: { actorId: userId, action: 'PASSWORD_CHANGED', entityType: 'User', entityId: userId },
    }).catch(() => {});

    return { message: 'Password changed. Other devices have been signed out.' };
  }

  async setTransactionPin(userId: string, dto: SetTransactionPinDto) {
    const bcrypt = await import('bcrypt');
    const pinHash = await bcrypt.hash(dto.pin, 10);
    await this.prisma.user.update({
      where: { id: userId },
      data: { transactionPinHash: pinHash, hasTransactionPin: true },
    });
    return { message: 'Transaction PIN set successfully' };
  }

  async verifyTransactionPin(userId: string, pin: string): Promise<boolean> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { transactionPinHash: true },
    });
    if (!user?.transactionPinHash) return false;
    const bcrypt = await import('bcrypt');
    return bcrypt.compare(pin, user.transactionPinHash);
  }

  async sendPinChangeOtp(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { email: true, firstName: true },
    });
    if (!user) throw new NotFoundException('User not found');

    const code = Math.floor(100000 + Math.random() * 900000).toString();
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

    await this.prisma.verificationToken.create({
      data: { userId, token: code, type: 'pin_change_otp', expiresAt },
    });

    await this.mailService.sendPinChangeOtp(user.email, user.firstName, code);

    return { message: 'Code sent to your email' };
  }

  async changePinWithOtp(userId: string, dto: ChangePinDto) {
    const record = await this.prisma.verificationToken.findFirst({
      where: { userId, type: 'pin_change_otp', token: dto.otp },
      orderBy: { createdAt: 'desc' },
    });
    if (!record) throw new BadRequestException('Invalid or incorrect code');
    if (record.usedAt) throw new BadRequestException('This code has already been used');
    if (record.expiresAt < new Date()) throw new BadRequestException('This code has expired — request a new one');

    const bcrypt = await import('bcrypt');
    const pinHash = await bcrypt.hash(dto.newPin, 10);

    await this.prisma.executeTransaction(async (tx) => {
      await tx.user.update({
        where: { id: userId },
        data: { transactionPinHash: pinHash, hasTransactionPin: true },
      });
      await tx.verificationToken.update({ where: { id: record.id }, data: { usedAt: new Date() } });
    });

    return { message: 'Transaction PIN changed successfully' };
  }

  // ── Database-backed 6-digit App Unlock PIN + 5-attempt / 5-hour Lockout ──
  private readonly MAX_PIN_ATTEMPTS = 5;
  private readonly PIN_LOCK_MS = 5 * 60 * 60 * 1000; // 5 hours

  private formatLockMessage(lockedUntil: Date): string {
    const msLeft = Math.max(0, lockedUntil.getTime() - Date.now());
    const minsTotal = Math.ceil(msLeft / 60000);
    const hrs = Math.floor(minsTotal / 60);
    const mins = minsTotal % 60;
    const label = hrs > 0 ? `${hrs}h ${mins}m` : `${mins}m`;
    return `Account locked for security after 5 incorrect PIN attempts. Try again in ${label}.`;
  }

  private async getActiveAccountPinLock(userId: string): Promise<Date | null> {
    const lock = await this.prisma.verificationToken.findFirst({
      where: {
        userId,
        type: 'account_pin_lock',
        usedAt: null,
        expiresAt: { gt: new Date() },
      },
      orderBy: { expiresAt: 'desc' },
    });
    return lock?.expiresAt ?? null;
  }

  private async assertAccountNotPinLocked(userId: string): Promise<void> {
    const lockedUntil = await this.getActiveAccountPinLock(userId);
    if (lockedUntil) {
      throw new ForbiddenException(this.formatLockMessage(lockedUntil));
    }
  }

  private async getAppPinFailCount(userId: string): Promise<number> {
    return this.prisma.verificationToken.count({
      where: {
        userId,
        type: 'app_pin_fail',
        usedAt: null,
        expiresAt: { gt: new Date() },
      },
    });
  }

  private async clearAppPinFailures(userId: string): Promise<void> {
    await this.prisma.verificationToken.updateMany({
      where: { userId, type: 'app_pin_fail', usedAt: null },
      data: { usedAt: new Date() },
    });
  }

  async getAppPinStatus(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { pinHash: true },
    });
    const lockedUntil = await this.getActiveAccountPinLock(userId);
    const fails = lockedUntil ? this.MAX_PIN_ATTEMPTS : await this.getAppPinFailCount(userId);
    return {
      hasAppPin: Boolean(user?.pinHash),
      lockedUntil: lockedUntil ? lockedUntil.toISOString() : null,
      remainingAttempts: Math.max(0, this.MAX_PIN_ATTEMPTS - fails),
    };
  }

  async setAppPin(userId: string, dto: AppPinDto) {
    await this.assertAccountNotPinLocked(userId);
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { pinHash: true },
    });
    if (!user) throw new NotFoundException('User not found');
    if (user.pinHash) {
      throw new BadRequestException('App PIN is already set. Use Forgot PIN to reset it.');
    }
    const bcrypt = await import('bcrypt');
    const hash = await bcrypt.hash(dto.pin, 10);
    await this.prisma.user.update({
      where: { id: userId },
      data: { pinHash: hash },
    });
    return { message: '6-digit app PIN saved', hasAppPin: true };
  }

  async verifyAppPin(userId: string, dto: AppPinDto) {
    await this.assertAccountNotPinLocked(userId);
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { pinHash: true },
    });
    if (!user?.pinHash) throw new BadRequestException('No app PIN set yet');
    const bcrypt = await import('bcrypt');
    const valid = await bcrypt.compare(dto.pin, user.pinHash);
    if (!valid) {
      await this.prisma.verificationToken.create({
        data: {
          userId,
          token: randomBytes(8).toString('hex'),
          type: 'app_pin_fail',
          expiresAt: new Date(Date.now() + this.PIN_LOCK_MS),
        },
      });
      const fails = await this.getAppPinFailCount(userId);
      if (fails >= this.MAX_PIN_ATTEMPTS) {
        const lockedUntil = new Date(Date.now() + this.PIN_LOCK_MS);
        await this.prisma.verificationToken.create({
          data: {
            userId,
            token: randomBytes(12).toString('hex'),
            type: 'account_pin_lock',
            expiresAt: lockedUntil,
          },
        });
        await this.clearAppPinFailures(userId);
        throw new ForbiddenException(this.formatLockMessage(lockedUntil));
      }
      const left = this.MAX_PIN_ATTEMPTS - fails;
      throw new UnauthorizedException(`Incorrect app PIN. ${left} attempt${left === 1 ? '' : 's'} left before 5-hour lock.`);
    }
    await this.clearAppPinFailures(userId);
    return { valid: true };
  }

  async sendAppPinResetOtp(userId: string) {
    await this.assertAccountNotPinLocked(userId);
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { email: true, firstName: true },
    });
    if (!user) throw new NotFoundException('User not found');

    const code = Math.floor(100000 + Math.random() * 900000).toString();
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

    await this.prisma.verificationToken.create({
      data: { userId, token: code, type: 'app_pin_reset_otp', expiresAt },
    });

    await this.mailService.sendPinChangeOtp(user.email, user.firstName, code);

    const [local, domain] = user.email.split('@');
    const maskedEmail = local.length <= 2
      ? `${local[0] || '*'}*@${domain}`
      : `${local.slice(0, 2)}${'*'.repeat(Math.min(5, local.length - 2))}@${domain}`;

    return { message: 'Reset code sent to your email', maskedEmail };
  }

  async resetAppPinWithOtp(userId: string, dto: ResetAppPinDto) {
    await this.assertAccountNotPinLocked(userId);
    const record = await this.prisma.verificationToken.findFirst({
      where: { userId, type: 'app_pin_reset_otp', token: dto.otp.trim() },
      orderBy: { createdAt: 'desc' },
    });
    if (!record) throw new BadRequestException('Invalid or incorrect code');
    if (record.usedAt) throw new BadRequestException('This code has already been used');
    if (record.expiresAt < new Date()) throw new BadRequestException('This code has expired — request a new one');

    const bcrypt = await import('bcrypt');
    const hash = await bcrypt.hash(dto.newPin, 10);

    await this.prisma.executeTransaction(async (tx) => {
      await tx.user.update({
        where: { id: userId },
        data: { pinHash: hash },
      });
      await tx.verificationToken.update({ where: { id: record.id }, data: { usedAt: new Date() } });
    });
    await this.clearAppPinFailures(userId);

    return { message: 'App PIN reset successfully', hasAppPin: true };
  }
}

// ── Auth Controller ───────────────────────────────────────────

@ApiTags('Authentication')
@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  @Post('send-phone-otp')
  @HttpCode(HttpStatus.OK)
  @Throttle({ long: { ttl: 60000, limit: 5 } })
  @ApiOperation({ summary: 'Send OTP to a phone number before registration' })
  sendPhoneOtp(@Body() dto: SendPhoneOtpDto) {
    return this.authService.sendPhoneOtp(dto.phone);
  }

  @Post('verify-phone-otp')
  @HttpCode(HttpStatus.OK)
  @Throttle({ long: { ttl: 60000, limit: 10 } })
  @ApiOperation({ summary: 'Verify the phone OTP before completing registration' })
  verifyPhoneOtp(@Body() dto: VerifyPhoneOtpDto) {
    return this.authService.verifyPhoneOtp(dto);
  }

  @Post('register')
  @HttpCode(HttpStatus.CREATED)
  @Throttle({ long: { ttl: 60000, limit: 5 } })
  @ApiOperation({ summary: 'Register a new user' })
  register(@Body() dto: RegisterDto, @Req() req: Request) {
    return this.authService.register(dto, req.ip || '');
  }

  @Post('login')
  @HttpCode(HttpStatus.OK)
  @Throttle({ long: { ttl: 60000, limit: 10 } })
  @ApiOperation({ summary: 'Login with email and password (returns twoFactorRequired when 2FA is on)' })
  login(@Body() dto: LoginDto, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return this.authService.login(dto, req.ip || '', req.headers['user-agent'] || '', res);
  }

  @Post('2fa/login/verify')
  @HttpCode(HttpStatus.OK)
  @Throttle({ long: { ttl: 60000, limit: 10 } })
  @ApiOperation({ summary: 'Finish login by confirming the 2FA code (email code, app code or backup code)' })
  verifyTwoFactorLogin(@Body() dto: TwoFactorLoginDto, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return this.authService.verifyTwoFactorLogin(dto, req.ip || '', req.headers['user-agent'] || '', res);
  }

  @Post('2fa/login/resend')
  @HttpCode(HttpStatus.OK)
  @Throttle({ long: { ttl: 60000, limit: 3 } })
  @ApiOperation({ summary: 'Resend the login 2FA code (email method only)' })
  resendTwoFactorLogin(@Body() dto: TwoFactorResendDto) {
    return this.authService.resendTwoFactorLogin(dto.twoFactorToken);
  }

  @Get('2fa/status')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Is 2FA on, which method, and how many backup codes are left' })
  getTwoFactorStatus(@Req() req: any) {
    return this.authService.getTwoFactorStatus(req.user.id);
  }

  @Post('2fa/send-otp')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @Throttle({ long: { ttl: 60000, limit: 5 } })
  @ApiOperation({ summary: 'Email a code to enable or disable 2FA' })
  sendTwoFactorOtp(@Req() req: any, @Body() dto: TwoFactorSendDto) {
    return this.authService.sendTwoFactorOtp(req.user.id, dto.purpose);
  }

  @Post('2fa/enable')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @Throttle({ long: { ttl: 60000, limit: 10 } })
  @ApiOperation({ summary: 'Turn on email 2FA after confirming the emailed code' })
  enableTwoFactor(@Req() req: any, @Body() dto: TwoFactorCodeDto) {
    return this.authService.enableTwoFactor(req.user.id, dto.code);
  }

  @Post('2fa/disable')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @Throttle({ long: { ttl: 60000, limit: 10 } })
  @ApiOperation({ summary: 'Turn off 2FA with password + code (emailed code, app code or backup code)' })
  disableTwoFactor(@Req() req: any, @Body() dto: DisableTwoFactorDto) {
    return this.authService.disableTwoFactor(req.user.id, dto);
  }

  @Post('2fa/totp/setup')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @Throttle({ long: { ttl: 60000, limit: 5 } })
  @ApiOperation({ summary: 'Start authenticator-app setup: returns a QR code and manual key' })
  startTotpSetup(@Req() req: any, @Body() dto: TotpSetupDto) {
    return this.authService.startTotpSetup(req.user.id, dto.password);
  }

  @Post('2fa/totp/enable')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @Throttle({ long: { ttl: 60000, limit: 10 } })
  @ApiOperation({ summary: 'Finish authenticator-app setup with the first 6-digit code; returns backup codes once' })
  enableTotp(@Req() req: any, @Body() dto: TwoFactorCodeDto) {
    return this.authService.enableTotp(req.user.id, dto.code);
  }

  @Post('2fa/backup-codes/regenerate')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @Throttle({ long: { ttl: 60000, limit: 5 } })
  @ApiOperation({ summary: 'Make 10 new backup codes (old ones stop working)' })
  regenerateBackupCodes(@Req() req: any, @Body() dto: RegenerateBackupCodesDto) {
    return this.authService.regenerateBackupCodes(req.user.id, dto);
  }

  @Post('refresh')
  @UseGuards(JwtRefreshGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Refresh access token using refresh token cookie' })
  refresh(@Req() req: any, @Res({ passthrough: true }) res: Response) {
    return this.authService.refreshTokens(req.user.sub, req.user.refreshToken, res);
  }

  @Post('logout')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Logout and revoke tokens' })
  logout(@Req() req: any, @Res({ passthrough: true }) res: Response) {
    const refreshToken = req.cookies?.refresh_token;
    return this.authService.logout(req.user.id, refreshToken, res);
  }

  @Post('verify-email')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Verify email address' })
  verifyEmail(@Body() dto: VerifyEmailDto) {
    return this.authService.verifyEmail(dto);
  }

  @Post('resend-verification')
  @HttpCode(HttpStatus.OK)
  @Throttle({ long: { ttl: 60000, limit: 3 } })
  @ApiOperation({ summary: 'Email a new verification link (older links stop working)' })
  resendVerification(@Body() dto: ResendVerificationDto) {
    return this.authService.resendVerification(dto.email);
  }

  @Post('forgot-password')
  @HttpCode(HttpStatus.OK)
  @Throttle({ long: { ttl: 60000, limit: 3 } })
  @ApiOperation({ summary: 'Request password reset email' })
  forgotPassword(@Body() dto: ForgotPasswordDto) {
    return this.authService.forgotPassword(dto);
  }

  @Post('reset-password')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Reset password with token' })
  resetPassword(@Body() dto: ResetPasswordDto) {
    return this.authService.resetPassword(dto);
  }

  @Post('password/send-otp')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @Throttle({ long: { ttl: 60000, limit: 5 } })
  @ApiOperation({ summary: 'Email the 2FA code needed to change the password (email-2FA users)' })
  sendChangePasswordCode(@Req() req: any) {
    return this.authService.sendChangePasswordCode(req.user.id);
  }

  @Post('change-password')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @Throttle({ long: { ttl: 60000, limit: 5 } })
  @ApiOperation({ summary: 'Change password while logged in (needs the current password, and a 2FA code if 2FA is on)' })
  changePassword(@Req() req: any, @Body() dto: ChangePasswordDto) {
    return this.authService.changePassword(req.user.id, dto, req.cookies?.refresh_token);
  }

  @Post('verify-password')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @Throttle({ long: { ttl: 60000, limit: 10 } })
  @ApiOperation({ summary: 'Verify current password (used before sensitive actions like changing the transaction PIN)' })
  async verifyPasswordRoute(@Req() req: any, @Body() dto: VerifyPasswordDto) {
    const valid = await this.authService.verifyPassword(req.user.id, dto.password);
    if (!valid) throw new UnauthorizedException('Incorrect password');
    return { verified: true };
  }

  @Post('send-pin-otp')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @Throttle({ long: { ttl: 60000, limit: 5 } })
  @ApiOperation({ summary: 'Email a one-time code to confirm a transaction PIN change' })
  sendPinOtp(@Req() req: any) {
    return this.authService.sendPinChangeOtp(req.user.id);
  }

  @Post('change-pin')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @Throttle({ long: { ttl: 60000, limit: 10 } })
  @ApiOperation({ summary: 'Change transaction PIN using the emailed one-time code' })
  changePin(@Req() req: any, @Body() dto: ChangePinDto) {
    return this.authService.changePinWithOtp(req.user.id, dto);
  }

  @Post('transaction-pin')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Set or update transaction PIN' })
  setTransactionPin(@Req() req: any, @Body() dto: SetTransactionPinDto) {
    return this.authService.setTransactionPin(req.user.id, dto);
  }

  @Get('app-pin/status')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Check whether user has a 6-digit app unlock PIN set in DB' })
  getAppPinStatus(@Req() req: any) {
    return this.authService.getAppPinStatus(req.user.id);
  }

  @Post('app-pin/set')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @Throttle({ long: { ttl: 60000, limit: 10 } })
  @ApiOperation({ summary: 'Set initial 6-digit app unlock PIN in DB' })
  setAppPin(@Req() req: any, @Body() dto: AppPinDto) {
    return this.authService.setAppPin(req.user.id, dto);
  }

  @Post('app-pin/verify')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @Throttle({ long: { ttl: 60000, limit: 10 } })
  @ApiOperation({ summary: 'Verify 6-digit app unlock PIN against DB' })
  verifyAppPin(@Req() req: any, @Body() dto: AppPinDto) {
    return this.authService.verifyAppPin(req.user.id, dto);
  }

  @Post('app-pin/forgot-otp')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @Throttle({ long: { ttl: 60000, limit: 5 } })
  @ApiOperation({ summary: 'Send email OTP to reset forgotten 6-digit app unlock PIN' })
  sendAppPinResetOtp(@Req() req: any) {
    return this.authService.sendAppPinResetOtp(req.user.id);
  }

  @Post('app-pin/reset')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @Throttle({ long: { ttl: 60000, limit: 10 } })
  @ApiOperation({ summary: 'Reset 6-digit app unlock PIN using email OTP' })
  resetAppPin(@Req() req: any, @Body() dto: ResetAppPinDto) {
    return this.authService.resetAppPinWithOtp(req.user.id, dto);
  }

  @Get('me')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get current authenticated user' })
  getMe(@Req() req: any) {
    return { user: req.user };
  }
}

// ── Auth Module ───────────────────────────────────────────────

@Module({
  imports: [
    PassportModule,
    JwtModule.registerAsync({
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => ({
        secret: configService.get<string>('jwt.secret'),
        signOptions: { expiresIn: configService.get<string>('jwt.expiresIn') },
      }),
    }),
    UsersModule,
    NotificationsModule,
    SmsModule,
  ],
  controllers: [AuthController, WhatsappVerifyController],
  providers: [AuthService, TotpService, WhatsappVerifyService, JwtAccessStrategy, JwtRefreshStrategy, JwtAuthGuard, JwtRefreshGuard],
  exports: [AuthService, JwtAuthGuard, JwtRefreshGuard],
})
export class AuthModule {}