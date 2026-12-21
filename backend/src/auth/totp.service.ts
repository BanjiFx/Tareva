// ============================================================
// totp.service.ts — authenticator-app (TOTP) helpers
// ============================================================
// - generates the secret and the QR code
// - checks a 6-digit code (30-second steps, 1 step of clock drift allowed)
// - encrypts / decrypts the secret (AES-256-GCM) using TOTP_ENCRYPTION_KEY
// The secret is NEVER stored in plain text.

import { Injectable, InternalServerErrorException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { authenticator } from 'otplib';
import * as QRCode from 'qrcode';
import { createCipheriv, createDecipheriv, randomBytes } from 'crypto';

authenticator.options = { window: 1 };

const ISSUER = 'TAREVA';

@Injectable()
export class TotpService {
  constructor(private readonly configService: ConfigService) {}

  private key(): Buffer {
    const hex =
      this.configService.get<string>('TOTP_ENCRYPTION_KEY') ||
      process.env.TOTP_ENCRYPTION_KEY ||
      '';
    if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
      throw new InternalServerErrorException(
        'Authenticator app is not set up on the server (TOTP_ENCRYPTION_KEY is missing or wrong).',
      );
    }
    return Buffer.from(hex, 'hex');
  }

  generateSecret(): string {
    return authenticator.generateSecret();
  }

  keyUri(email: string, secret: string): string {
    return authenticator.keyuri(email, ISSUER, secret);
  }

  async qrDataUrl(uri: string): Promise<string> {
    return QRCode.toDataURL(uri, { margin: 1, width: 240 });
  }

  // Returns the 30-second step number the code belongs to, or null if the code is wrong.
  // The step number is used to stop the same code from being used twice.
  checkStep(token: string, secret: string): number | null {
    const delta = authenticator.checkDelta(token, secret);
    if (delta === null || delta === undefined) return null;
    return Math.floor(Date.now() / 1000 / 30) + delta;
  }

  encrypt(plain: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key(), iv);
    const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([iv, tag, enc]).toString('base64');
  }

  decrypt(payload: string): string {
    const raw = Buffer.from(payload, 'base64');
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(12, 28);
    const enc = raw.subarray(28);
    const decipher = createDecipheriv('aes-256-gcm', this.key(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
  }
}