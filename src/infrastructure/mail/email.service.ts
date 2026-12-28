import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as nodemailer from 'nodemailer';
import type { Transporter } from 'nodemailer';

export type OtpEmailPortal = 'B2B' | 'ADMIN' | 'TECHNICIAN' | 'CUSTOMER';

export interface SendOtpEmailParams {
  to: string;
  otp: string;
  portal: OtpEmailPortal;
  recipientName?: string | null;
  contextLabel?: string | null;
  expiresInSeconds: number;
}

export interface SendB2bWelcomeEmailParams {
  to: string;
  ownerName: string;
  ownerPhone?: string | null;
  organizationName: string;
  businessType?: string | null;
  loginId: string;
  internalCode: string;
  password: string;
  portalUrl: string;
  requireActivation?: boolean;
  activationToken?: string | null;
  branch: {
    name: string;
    code?: string | null;
    addressLine: string;
    city: string;
    state: string;
    pinCode: string;
    buildings?: string[];
  };
}

export interface SendB2bPasswordChangeOtpEmailParams {
  to: string;
  otp: string;
  recipientName?: string | null;
  organizationName?: string | null;
  expiresInSeconds: number;
}

export interface SendB2bPasswordChangedAlertEmailParams {
  to: string;
  recipientName?: string | null;
  organizationName?: string | null;
  method: 'OLD_PASSWORD' | 'EMAIL_OTP';
  sessionsRevoked: number;
  changedAt: Date;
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
        : params.portal === 'TECHNICIAN'
          ? 'Mubryx Technician Partner'
          : params.portal === 'CUSTOMER'
            ? 'Mubryx'
            : 'Mubryx Business Portal';
    const recipientName = (
      params.recipientName ||
      (params.portal === 'TECHNICIAN'
        ? 'Partner'
        : params.portal === 'CUSTOMER'
          ? 'Customer'
          : 'Team Member')
    ).trim();
    const contextLabel = (
      params.contextLabel ||
      (params.portal === 'ADMIN'
        ? 'Super Admin & Operations Console'
        : params.portal === 'TECHNICIAN'
          ? 'Mubryx Technician App'
          : params.portal === 'CUSTOMER'
            ? 'Mubryx Website & App'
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

  /**
   * Sends the welcome onboarding email to the newly created B2B organization owner
   * with login ID, internal code, initial password (and activation code if enabled),
   * primary branch details, and step-by-step login instructions.
   * Passwords and activation tokens are NEVER written to logs.
   */
  async sendB2bOrganizationWelcomeEmail(
    params: SendB2bWelcomeEmailParams,
  ): Promise<EmailDispatchResult> {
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
        `[EmailService] SMTP not configured; skipped B2B welcome email to ${maskEmail(to)}`,
      );
      return {
        status: 'SKIPPED',
        provider: 'SMTP',
        error: 'SMTP_NOT_CONFIGURED',
      };
    }

    const rawPortalUrl = String(params.portalUrl ?? '').trim().replace(/\/+$/, '');
    const portalUrl = /^https?:\/\//i.test(rawPortalUrl)
      ? rawPortalUrl
      : 'https://business.mubryx.com';

    const ownerName = (params.ownerName || 'Business Owner').trim();
    const orgName = (params.organizationName || 'Your Organization').trim();
    const businessType = (params.businessType || 'BUSINESS').replace(/_/g, ' ');
    const branchAddress = [
      params.branch.addressLine,
      params.branch.city,
      params.branch.state,
      params.branch.pinCode,
    ]
      .filter(Boolean)
      .join(', ');
    const buildingsText =
      params.branch.buildings && params.branch.buildings.length > 0
        ? params.branch.buildings.join(', ')
        : '';
    const phoneDigits = String(params.ownerPhone ?? '').replace(/\D/g, '');
    const formattedPhone =
      phoneDigits.length >= 10
        ? `+91 ${phoneDigits.slice(-10)}`
        : String(params.ownerPhone ?? '').trim();

    const safeOwnerName = escapeHtml(ownerName);
    const safeOrgName = escapeHtml(orgName);
    const safeBusinessType = escapeHtml(businessType);
    const safeLoginId = escapeHtml(params.loginId);
    const safeInternalCode = escapeHtml(params.internalCode);
    const safePassword = escapeHtml(params.password);
    const safePortalUrl = escapeHtml(portalUrl);
    const safeActivation = params.activationToken
      ? escapeHtml(params.activationToken)
      : null;
    const safeBranchName = escapeHtml(params.branch.name);
    const safeBranchCode = params.branch.code
      ? escapeHtml(params.branch.code)
      : null;
    const safeBranchAddress = escapeHtml(branchAddress);
    const safeBuildings = buildingsText ? escapeHtml(buildingsText) : null;
    const safeOwnerEmail = escapeHtml(to);
    const safeOwnerPhone = formattedPhone ? escapeHtml(formattedPhone) : null;

    const subject = `Welcome to Mubryx Business — Login Credentials for ${orgName}`;

    const textLines = [
      `Hello ${ownerName},`,
      '',
      `Your organization "${orgName}" has been successfully onboarded to Mubryx Business.`,
      '',
      '=== ORGANIZATION SIGN-IN CREDENTIALS ===',
      `Portal URL: ${portalUrl}`,
      `Organization / Login ID: ${params.loginId}`,
      `Internal Code: ${params.internalCode}`,
      `Initial Password: ${params.password}`,
      ...(params.requireActivation && params.activationToken
        ? [
            `Activation Code: ${params.activationToken}`,
            'Note: Complete activation at ' +
              `${portalUrl}/activate using this code and your initial password before signing in.`,
          ]
        : []),
      '',
      '=== REGISTERED OWNER & PRIMARY BRANCH ===',
      `Owner Name: ${ownerName}`,
      `Owner Email: ${to}`,
      ...(formattedPhone ? [`Registered Mobile (OTP): ${formattedPhone}`] : []),
      `Business Type: ${businessType}`,
      `Primary Branch: ${params.branch.name}${params.branch.code ? ` (${params.branch.code})` : ''}`,
      `Address: ${branchAddress}`,
      ...(buildingsText ? [`Buildings: ${buildingsText}`] : []),
      '',
      '=== HOW TO SIGN IN ===',
      `1. Open ${portalUrl}`,
      `2. Enter your Organization / Login ID (${params.loginId}) and password.`,
      '3. Select your member profile.',
      '4. Enter the 6-digit OTP sent to your registered mobile number and email address.',
      '',
      'Security Tip: After your first sign-in, we recommend changing your password from Settings -> Password & Security (using your current password or email OTP verification).',
      '',
      'If you need any assistance, reply to this email or contact your Mubryx account manager.',
      '',
      '— Mubryx Business Team',
    ];

    const activationBlock =
      params.requireActivation && safeActivation
        ? `<div style="margin:0 0 20px;padding:16px 18px;background-color:#fefce8;border:1px solid #fde047;border-radius:12px;">
            <div style="font-size:11px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:#854d0e;">Activation Required</div>
            <div style="margin-top:6px;font-size:13px;line-height:1.5;color:#713f12;">
              Before your first sign-in, activate your organization at <a href="${safePortalUrl}/activate" style="color:#713f12;font-weight:700;">${safePortalUrl}/activate</a> using this one-time activation code and your initial password:
            </div>
            <div style="margin-top:10px;padding:10px 12px;background:#ffffff;border:1px dashed #eab308;border-radius:8px;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:14px;font-weight:700;color:#111827;word-break:break-all;">
              ${safeActivation}
            </div>
          </div>`
        : '';

    const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Welcome to Mubryx Business</title>
</head>
<body style="margin:0;padding:0;background-color:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#111827;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="padding:32px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;background-color:#ffffff;border:1px solid #e4e4e7;border-radius:16px;overflow:hidden;">
          <tr>
            <td style="background-color:#141517;padding:24px 28px;color:#ffffff;">
              <div style="font-size:12px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:#a3e635;">
                Mubryx Business
              </div>
              <div style="margin-top:6px;font-size:21px;font-weight:800;color:#ffffff;line-height:1.25;">
                Welcome aboard, ${safeOwnerName}
              </div>
              <div style="margin-top:4px;font-size:13px;color:#d4d4d8;">
                ${safeOrgName} is ready on Mubryx Business.
              </div>
            </td>
          </tr>
          <tr>
            <td style="padding:28px;">
              <p style="margin:0 0 18px;font-size:14px;line-height:1.6;color:#3f3f46;">
                Your business workspace has been created. Below are your organization sign-in credentials and registered account details. Please keep this email in a secure place.
              </p>

              <div style="margin:0 0 20px;padding:18px 20px;background-color:#f9fafb;border:1px solid #e4e4e7;border-radius:12px;">
                <div style="font-size:11px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:#52525b;margin-bottom:12px;">
                  Organization Sign-In Credentials
                </div>
                <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;">
                  <tr>
                    <td style="padding:6px 0;font-size:13px;color:#71717a;width:40%;">Organization ID</td>
                    <td style="padding:6px 0;font-size:14px;font-weight:700;color:#111827;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;">${safeLoginId}</td>
                  </tr>
                  <tr>
                    <td style="padding:6px 0;font-size:13px;color:#71717a;border-top:1px solid #f4f4f5;">Internal Code</td>
                    <td style="padding:6px 0;font-size:13px;font-weight:600;color:#111827;border-top:1px solid #f4f4f5;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;">${safeInternalCode}</td>
                  </tr>
                  <tr>
                    <td style="padding:6px 0;font-size:13px;color:#71717a;border-top:1px solid #f4f4f5;">Initial Password</td>
                    <td style="padding:6px 0;font-size:14px;font-weight:700;color:#111827;border-top:1px solid #f4f4f5;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;word-break:break-all;">${safePassword}</td>
                  </tr>
                  <tr>
                    <td style="padding:6px 0;font-size:13px;color:#71717a;border-top:1px solid #f4f4f5;">Portal URL</td>
                    <td style="padding:6px 0;font-size:13px;font-weight:600;color:#111827;border-top:1px solid #f4f4f5;">
                      <a href="${safePortalUrl}" style="color:#111827;text-decoration:underline;">${safePortalUrl}</a>
                    </td>
                  </tr>
                </table>
                <div style="margin-top:16px;">
                  <a href="${safePortalUrl}/sign-in" style="display:inline-block;padding:11px 22px;background-color:#a3e635;color:#141517;font-size:13px;font-weight:800;text-decoration:none;border-radius:10px;">
                    Open Mubryx Business Portal &rarr;
                  </a>
                </div>
              </div>

              ${activationBlock}

              <div style="margin:0 0 20px;padding:16px 20px;background-color:#ffffff;border:1px solid #e4e4e7;border-radius:12px;">
                <div style="font-size:11px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:#52525b;margin-bottom:10px;">
                  Organization &amp; Primary Branch Summary
                </div>
                <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;">
                  <tr>
                    <td style="padding:5px 0;font-size:13px;color:#71717a;width:40%;">Business Name</td>
                    <td style="padding:5px 0;font-size:13px;font-weight:600;color:#111827;">${safeOrgName}</td>
                  </tr>
                  <tr>
                    <td style="padding:5px 0;font-size:13px;color:#71717a;border-top:1px solid #f4f4f5;">Business Type</td>
                    <td style="padding:5px 0;font-size:13px;color:#111827;border-top:1px solid #f4f4f5;">${safeBusinessType}</td>
                  </tr>
                  <tr>
                    <td style="padding:5px 0;font-size:13px;color:#71717a;border-top:1px solid #f4f4f5;">Owner / Coordinator</td>
                    <td style="padding:5px 0;font-size:13px;color:#111827;border-top:1px solid #f4f4f5;">${safeOwnerName}</td>
                  </tr>
                  <tr>
                    <td style="padding:5px 0;font-size:13px;color:#71717a;border-top:1px solid #f4f4f5;">Owner Email</td>
                    <td style="padding:5px 0;font-size:13px;color:#111827;border-top:1px solid #f4f4f5;">${safeOwnerEmail}</td>
                  </tr>
                  ${safeOwnerPhone ? `<tr><td style="padding:5px 0;font-size:13px;color:#71717a;border-top:1px solid #f4f4f5;">Registered Mobile</td><td style="padding:5px 0;font-size:13px;color:#111827;border-top:1px solid #f4f4f5;">${safeOwnerPhone}</td></tr>` : ''}
                  <tr>
                    <td style="padding:5px 0;font-size:13px;color:#71717a;border-top:1px solid #f4f4f5;">Primary Branch</td>
                    <td style="padding:5px 0;font-size:13px;font-weight:600;color:#111827;border-top:1px solid #f4f4f5;">${safeBranchName}${safeBranchCode ? ` <span style="color:#71717a;font-weight:400;">(${safeBranchCode})</span>` : ''}</td>
                  </tr>
                  <tr>
                    <td style="padding:5px 0;font-size:13px;color:#71717a;border-top:1px solid #f4f4f5;vertical-align:top;">Address</td>
                    <td style="padding:5px 0;font-size:13px;color:#111827;border-top:1px solid #f4f4f5;line-height:1.45;">${safeBranchAddress}</td>
                  </tr>
                  ${safeBuildings ? `<tr><td style="padding:5px 0;font-size:13px;color:#71717a;border-top:1px solid #f4f4f5;">Buildings</td><td style="padding:5px 0;font-size:13px;color:#111827;border-top:1px solid #f4f4f5;">${safeBuildings}</td></tr>` : ''}
                </table>
              </div>

              <div style="margin:0 0 18px;padding:16px 20px;background-color:#f9fafb;border:1px solid #e4e4e7;border-radius:12px;">
                <div style="font-size:11px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:#52525b;margin-bottom:8px;">
                  How to Sign In (3 Quick Steps)
                </div>
                <ol style="margin:0;padding-left:18px;font-size:13px;line-height:1.7;color:#3f3f46;">
                  <li>Visit the portal and enter your Organization ID (<strong>${safeLoginId}</strong>) and password.</li>
                  <li>Choose your member profile from your organization list.</li>
                  <li>Enter the 6-digit OTP sent to your registered mobile number and email address.</li>
                </ol>
              </div>

              <p style="margin:0;font-size:12px;line-height:1.6;color:#71717a;">
                <strong>Security Recommendation:</strong> As the organization owner, you can update your password anytime from <strong>Settings &rarr; Password &amp; Security</strong> using either your current password or email OTP verification. Never share your password or OTP with anyone.
              </p>
            </td>
          </tr>
          <tr>
            <td style="padding:16px 28px;background-color:#fafafa;border-top:1px solid #f4f4f5;font-size:11px;color:#71717a;">
              Mubryx Technologies &middot; Automated Onboarding Email &middot; Do not forward this email publicly.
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
        text: textLines.join('\n'),
        html,
      });

      this.logger.log(
        `[EmailService] Dispatched B2B welcome email to ${maskEmail(to)} (org=${params.internalCode}, messageId: ${info.messageId || 'n/a'})`,
      );

      return {
        status: 'ACCEPTED',
        provider: 'SMTP',
        messageId: info.messageId,
      };
    } catch (err: any) {
      const msg = err?.message || 'SMTP dispatch failed';
      this.logger.error(
        `[EmailService] Failed B2B welcome email to ${maskEmail(to)}: ${msg}`,
      );
      return {
        status: 'FAILED',
        provider: 'SMTP',
        error: msg,
      };
    }
  }

  /**
   * Sends a 6-digit OTP strictly for changing the B2B organization password
   * from the Settings page.
   */
  async sendB2bPasswordChangeOtpEmail(
    params: SendB2bPasswordChangeOtpEmailParams,
  ): Promise<EmailDispatchResult> {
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
        `[EmailService] SMTP not configured; skipped B2B password change OTP email to ${maskEmail(to)}`,
      );
      return {
        status: 'SKIPPED',
        provider: 'SMTP',
        error: 'SMTP_NOT_CONFIGURED',
      };
    }

    const expiresMinutes = Math.max(1, Math.round(params.expiresInSeconds / 60));
    const recipientName = (params.recipientName || 'Organization Owner').trim();
    const orgName = (params.organizationName || 'your Mubryx Business account').trim();

    const safeName = escapeHtml(recipientName);
    const safeOrg = escapeHtml(orgName);
    const safeOtp = escapeHtml(params.otp);

    const subject = `${params.otp} is your Mubryx Business password change code`;
    const text = [
      `Hello ${recipientName},`,
      '',
      `Use the 6-digit verification code below to change the organization password for ${orgName}: ${params.otp}`,
      '',
      `This code expires in ${expiresMinutes} minute${expiresMinutes === 1 ? '' : 's'} and can be used once.`,
      'If you did not request a password change, ignore this email — your password will remain unchanged.',
      '',
      '— Mubryx Security Team',
    ].join('\n');

    const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Password Change Verification Code</title>
</head>
<body style="margin:0;padding:0;background-color:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#111827;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="padding:32px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:520px;background-color:#ffffff;border:1px solid #e4e4e7;border-radius:16px;overflow:hidden;">
          <tr>
            <td style="background-color:#141517;padding:22px 28px;color:#ffffff;">
              <div style="font-size:12px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:#a3e635;">
                Mubryx Business Security
              </div>
              <div style="margin-top:4px;font-size:18px;font-weight:700;color:#ffffff;">
                Password Change Verification
              </div>
            </td>
          </tr>
          <tr>
            <td style="padding:28px;">
              <p style="margin:0 0 12px;font-size:15px;line-height:1.5;color:#18181b;">
                Hello <strong>${safeName}</strong>,
              </p>
              <p style="margin:0 0 20px;font-size:14px;line-height:1.6;color:#52525b;">
                A request was made from Settings to change the organization password for <strong>${safeOrg}</strong>. Enter the verification code below to confirm this change:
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
                Never share this code with anyone. If you did not request a password change, you can safely ignore this email — your existing password remains unchanged.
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
        `[EmailService] Dispatched B2B password change OTP email to ${maskEmail(to)} (messageId: ${info.messageId || 'n/a'})`,
      );
      return { status: 'ACCEPTED', provider: 'SMTP', messageId: info.messageId };
    } catch (err: any) {
      const msg = err?.message || 'SMTP dispatch failed';
      this.logger.error(
        `[EmailService] Failed B2B password change OTP email to ${maskEmail(to)}: ${msg}`,
      );
      return { status: 'FAILED', provider: 'SMTP', error: msg };
    }
  }

  /**
   * Non-blocking security confirmation sent after an organization owner
   * successfully changes the organization password.
   */
  async sendB2bPasswordChangedAlertEmail(
    params: SendB2bPasswordChangedAlertEmailParams,
  ): Promise<EmailDispatchResult> {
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
      return {
        status: 'SKIPPED',
        provider: 'SMTP',
        error: 'SMTP_NOT_CONFIGURED',
      };
    }

    const recipientName = (params.recipientName || 'Organization Owner').trim();
    const orgName = (params.organizationName || 'your organization').trim();
    const methodLabel =
      params.method === 'EMAIL_OTP'
        ? 'Owner Email OTP Verification'
        : 'Current Password Verification';
    const timeText = params.changedAt.toLocaleString('en-IN', {
      timeZone: 'Asia/Kolkata',
      dateStyle: 'medium',
      timeStyle: 'short',
    });

    const safeName = escapeHtml(recipientName);
    const safeOrg = escapeHtml(orgName);
    const safeMethod = escapeHtml(methodLabel);
    const safeTime = escapeHtml(`${timeText} IST`);

    const subject = `Security alert: Password changed for ${orgName}`;
    const text = [
      `Hello ${recipientName},`,
      '',
      `The organization login password for ${orgName} on Mubryx Business was changed.`,
      '',
      `Method: ${methodLabel}`,
      `Time: ${timeText} IST`,
      `Other active sessions signed out: ${params.sessionsRevoked}`,
      '',
      'Your current session remained signed in. If you did not authorize this change, please contact Mubryx Support immediately.',
      '',
      '— Mubryx Security Team',
    ].join('\n');

    const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Password Changed</title>
</head>
<body style="margin:0;padding:0;background-color:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#111827;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="padding:32px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:520px;background-color:#ffffff;border:1px solid #e4e4e7;border-radius:16px;overflow:hidden;">
          <tr>
            <td style="background-color:#141517;padding:22px 28px;color:#ffffff;">
              <div style="font-size:12px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:#a3e635;">
                Mubryx Business Security
              </div>
              <div style="margin-top:4px;font-size:18px;font-weight:700;color:#ffffff;">
                Organization Password Updated
              </div>
            </td>
          </tr>
          <tr>
            <td style="padding:28px;">
              <p style="margin:0 0 14px;font-size:14px;line-height:1.6;color:#3f3f46;">
                Hello <strong>${safeName}</strong>, the organization password for <strong>${safeOrg}</strong> has been updated successfully.
              </p>
              <div style="margin:0 0 20px;padding:14px 18px;background-color:#f9fafb;border:1px solid #e4e4e7;border-radius:12px;font-size:13px;line-height:1.7;color:#18181b;">
                <div><span style="color:#71717a;">Method:</span> <strong>${safeMethod}</strong></div>
                <div><span style="color:#71717a;">Time:</span> <strong>${safeTime}</strong></div>
                <div><span style="color:#71717a;">Other sessions signed out:</span> <strong>${params.sessionsRevoked}</strong></div>
              </div>
              <p style="margin:0;font-size:12px;line-height:1.6;color:#71717a;">
                If you made this change, no further action is needed. If you did not authorize it, please contact Mubryx Support immediately to secure your organization.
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
        `[EmailService] Dispatched B2B password changed alert to ${maskEmail(to)} (messageId: ${info.messageId || 'n/a'})`,
      );
      return { status: 'ACCEPTED', provider: 'SMTP', messageId: info.messageId };
    } catch (err: any) {
      const msg = err?.message || 'SMTP dispatch failed';
      this.logger.warn(
        `[EmailService] Failed B2B password changed alert to ${maskEmail(to)}: ${msg}`,
      );
      return { status: 'FAILED', provider: 'SMTP', error: msg };
    }
  }
}

