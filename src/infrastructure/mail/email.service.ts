import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as nodemailer from 'nodemailer';
import type { Transporter } from 'nodemailer';

export type OtpEmailPortal = 'B2B' | 'ADMIN';

export interface SendOtpEmailParams {
  to: string;
  otp: string;
  portal: OtpEmailPortal;
  recipientName?: string | null;
  contextLabel?: string | null;
  expiresInSeconds: number;
}

export interface EmailDispatchResult {
  status: 'ACCEPTED' | 'SKIPPED' | 'FAILED';
  provider: 'SMTP';
  messageId?: string;
  error?: string;
}

/** Masks an email address safely for logs and UI feedback (e.g. "in••@mubryx.com"). */
export function maskEmail(email: string | null | undefined): string | null {
  const trimmed = String(email ?? '').trim();
  const atIndex = trimmed.indexOf('@');
  if (atIndex <= 0) return null;

  const local = trimmed.slice(0, atIndex);
  const domain = trimmed.slice(atIndex + 1);
  if (!domain) return null;

  if (local.length === 1) {
    return `${local[0]}•••@${domain}`;
  }
  if (local.length === 2) {
    return `${local[0]}••@${domain}`;
  }
  if (local.length <= 4) {
    return `${local.slice(0, 2)}${'•'.repeat(local.length - 2)}@${domain}`;
  }
  return `${local.slice(0, 2)}${'•'.repeat(Math.min(5, local.length - 3))}${local.slice(-1)}@${domain}`;
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

interface SmtpSettings {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  pass: string;
  fromEmail: string;
  fromName: string;
}

@Injectable()
export class EmailService implements OnModuleDestroy {
  private readonly logger = new Logger(EmailService.name);
  private transporter: Transporter | null = null;
  private transporterFingerprint = '';

  constructor(private readonly config: ConfigService) {}

  onModuleDestroy(): void {
    try {
      this.transporter?.close?.();
    } catch {
      // Ignore shutdown close errors
    }
    this.transporter = null;
    this.transporterFingerprint = '';
  }

  private resolveSettings(): SmtpSettings | null {
    const host = (
      this.config.get<string>('mail.host') ??
      this.config.get<string>('SMTP_HOST') ??
      ''
    ).trim();
    const user = (
      this.config.get<string>('mail.user') ??
      this.config.get<string>('SMTP_USER') ??
      ''
    ).trim();
    const rawPass = (
      this.config.get<string>('mail.pass') ??
      this.config.get<string>('SMTP_PASS') ??
      ''
    ).trim();
    const isGmailHost = /(^|\.)(gmail\.com|googlemail\.com)$/i.test(host);
    // Google Workspace / Gmail App Passwords are often pasted in 4-char space-separated groups.
    const pass = isGmailHost ? rawPass.replace(/\s+/g, '') : rawPass;
    const fromRaw = (
      this.config.get<string>('mail.from') ??
      this.config.get<string>('SMTP_FROM') ??
      ''
    ).trim();
    const fromName =
      (
        this.config.get<string>('mail.fromName') ??
        this.config.get<string>('SMTP_FROM_NAME') ??
        ''
      ).trim() || 'Mubryx';

    if (!host) {
      return null;
    }
    // Reject partial auth configuration (username without password or vice versa).
    if ((user && !pass) || (!user && pass)) {
      this.logger.warn(
        '[EmailService] Incomplete SMTP credentials (SMTP_USER / SMTP_PASS mismatch); skipping email dispatch.',
      );
      return null;
    }

    const rawSecure = this.config.get<boolean | undefined>('mail.secure');
    const envSecureRaw = (this.config.get<string>('SMTP_SECURE') ?? '')
      .trim()
      .toLowerCase();
    const rawPort = this.config.get<number | undefined>('mail.port');
    const envPortRaw = Number(this.config.get<string>('SMTP_PORT') ?? '');

    const configuredPort =
      typeof rawPort === 'number' && Number.isFinite(rawPort) && rawPort > 0
        ? rawPort
        : Number.isFinite(envPortRaw) && envPortRaw > 0
          ? envPortRaw
          : undefined;

    const explicitSecure =
      typeof rawSecure === 'boolean'
        ? rawSecure
        : envSecureRaw === 'true'
          ? true
          : envSecureRaw === 'false'
            ? false
            : undefined;

    const port = configuredPort ?? (explicitSecure === true ? 465 : 587);
    const secure = explicitSecure ?? port === 465;
    const fromEmail = fromRaw || user;

    if (!fromEmail) {
      this.logger.warn(
        '[EmailService] SMTP_FROM (or SMTP_USER) is blank; skipping email dispatch.',
      );
      return null;
    }

    return {
      host,
      port,
      secure,
      user,
      pass,
      fromEmail,
      fromName,
    };
  }

  isConfigured(): boolean {
    return this.resolveSettings() !== null;
  }

  private getOrCreateTransporter(settings: SmtpSettings): Transporter {
    const fingerprint = `${settings.host}:${settings.port}:${settings.secure}:${settings.user}:${settings.pass}`;
    if (this.transporter && this.transporterFingerprint === fingerprint) {
      return this.transporter;
    }

    try {
      this.transporter?.close?.();
    } catch {
      // Ignore old pool close errors
    }

    this.transporter = nodemailer.createTransport({
      host: settings.host,
      port: settings.port,
      secure: settings.secure,
      auth:
        settings.user && settings.pass
          ? {
              user: settings.user,
              pass: settings.pass,
            }
          : undefined,
      pool: true,
      maxConnections: 5,
      maxMessages: 100,
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 15_000,
    });
    this.transporterFingerprint = fingerprint;
    return this.transporter;
  }

  async sendOtpEmail(params: SendOtpEmailParams): Promise<EmailDispatchResult> {
    const to = String(params.to ?? '').trim();
    if (!to || !to.includes('@')) {
      return {
        status: 'SKIPPED',
        provider: 'SMTP',
        error: 'INVALID_RECIPIENT_EMAIL',
      };
    }

    const settings = this.resolveSettings();
    if (!settings) {
      this.logger.warn(
        `[EmailService] SMTP not configured; skipped ${params.portal} OTP email to ${maskEmail(to)}`,
      );
      return {
        status: 'SKIPPED',
        provider: 'SMTP',
        error: 'SMTP_NOT_CONFIGURED',
      };
    }

    const expiresMinutes = Math.max(1, Math.round(params.expiresInSeconds / 60));
    const portalTitle =
      params.portal === 'ADMIN'
        ? 'Mubryx Admin Operations'
        : 'Mubryx Business Portal';
    const recipientName = (params.recipientName || 'Team Member').trim();
    const contextLabel = (
      params.contextLabel ||
      (params.portal === 'ADMIN'
        ? 'Super Admin & Operations Console'
        : 'Authorized Business Workspace')
    ).trim();

    const safeName = escapeHtml(recipientName);
    const safeContext = escapeHtml(contextLabel);
    const safeOtp = escapeHtml(params.otp);
    const safePortal = escapeHtml(portalTitle);

    const subject = `${params.otp} is your ${portalTitle} verification code`;

    const text = [
      `Hello ${recipientName},`,
      '',
      `Your verification code for ${portalTitle} (${contextLabel}) is: ${params.otp}`,
      '',
      `This one-time code expires in ${expiresMinutes} minute${expiresMinutes === 1 ? '' : 's'}.`,
      'If you did not initiate this sign-in request, please ignore this email and contact your administrator.',
      '',
      '— Mubryx Security Team',
    ].join('\n');

    const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${safePortal} OTP</title>
</head>
<body style="margin:0;padding:0;background-color:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#111827;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="padding:32px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:520px;background-color:#ffffff;border:1px solid #e4e4e7;border-radius:16px;overflow:hidden;">
          <tr>
            <td style="background-color:#111827;padding:22px 28px;color:#ffffff;">
              <div style="font-size:12px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:#a3e635;">
                ${safePortal}
              </div>
              <div style="margin-top:4px;font-size:18px;font-weight:700;color:#ffffff;">
                Sign-In Verification Code
              </div>
            </td>
          </tr>
          <tr>
            <td style="padding:28px;">
              <p style="margin:0 0 12px;font-size:15px;line-height:1.5;color:#18181b;">
                Hello <strong>${safeName}</strong>,
              </p>
              <p style="margin:0 0 20px;font-size:14px;line-height:1.6;color:#52525b;">
                Use the 6-digit verification code below to complete your sign-in to <strong>${safeContext}</strong>.
              </p>
              <div style="margin:0 0 22px;padding:18px 20px;background-color:#f9fafb;border:1px solid #e4e4e7;border-radius:12px;text-align:center;">
                <div style="font-size:32px;font-weight:800;letter-spacing:0.28em;color:#111827;font-variant-numeric:tabular-nums;">
                  ${safeOtp}
                </div>
                <div style="margin-top:8px;font-size:12px;color:#71717a;">
                  Valid for ${expiresMinutes} minute${expiresMinutes === 1 ? '' : 's'} &middot; Single use only
                </div>
              </div>
              <p style="margin:0;font-size:12px;line-height:1.6;color:#71717a;">
                For security reasons, never share this verification code with anyone, including Mubryx support. If you didn&rsquo;t request this sign-in, please secure your account immediately.
              </p>
            </td>
          </tr>
          <tr>
            <td style="padding:16px 28px;background-color:#fafafa;border-top:1px solid #f4f4f5;font-size:11px;color:#71717a;">
              Mubryx Technologies &middot; Automated Security Notification
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

    try {
      const transporter = this.getOrCreateTransporter(settings);
      const info = await transporter.sendMail({
        from: `"${settings.fromName.replace(/"/g, '')}" <${settings.fromEmail}>`,
        to,
        subject,
        text,
        html,
      });

      this.logger.log(
        `[EmailService] Dispatched ${params.portal} OTP email to ${maskEmail(to)} (messageId: ${info.messageId || 'n/a'})`,
      );

      return {
        status: 'ACCEPTED',
        provider: 'SMTP',
        messageId: info.messageId,
      };
    } catch (err: any) {
      const msg = err?.message || 'SMTP dispatch failed';
      this.logger.error(
        `[EmailService] Failed ${params.portal} OTP email to ${maskEmail(to)}: ${msg}`,
      );
      return {
        status: 'FAILED',
        provider: 'SMTP',
        error: msg,
      };
    }
  }
}

