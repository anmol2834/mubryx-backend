import { ConfigService } from '@nestjs/config';
import { EmailService } from './email.service';
import * as nodemailer from 'nodemailer';

jest.mock('nodemailer', () => ({
  createTransport: jest.fn(),
}));

describe('EmailService', () => {
  const sendMailMock = jest.fn();
  const closeMock = jest.fn();

  beforeEach(() => {
    jest.clearAllMocks();
    sendMailMock.mockResolvedValue({ messageId: '<ok@mubryx.com>' });
    (nodemailer.createTransport as jest.Mock).mockReturnValue({
      sendMail: sendMailMock,
      close: closeMock,
    });
  });

  function buildService(values: Record<string, any>) {
    const config = {
      get: jest.fn((key: string) => values[key]),
    } as unknown as ConfigService;
    return new EmailService(config);
  }

  it('returns SKIPPED when SMTP_HOST is blank', async () => {
    const service = buildService({ 'mail.host': '' });
    const res = await service.sendOtpEmail({
      to: 'admin@mubryx.com',
      otp: '123456',
      portal: 'ADMIN',
      expiresInSeconds: 300,
    });
    expect(res.status).toBe('SKIPPED');
    expect(res.error).toBe('SMTP_NOT_CONFIGURED');
    expect(nodemailer.createTransport).not.toHaveBeenCalled();
  });

  it('strips spaces in Gmail App Passwords and dispatches HTML+text OTP email', async () => {
    const service = buildService({
      'mail.host': 'smtp.gmail.com',
      'mail.port': 465,
      'mail.secure': true,
      'mail.user': 'info@mubryx.com',
      'mail.pass': 'quzp vggz jgiz chab',
      'mail.from': 'info@mubryx.com',
      'mail.fromName': 'Mubryx',
    });

    const res = await service.sendOtpEmail({
      to: 'anmolsinha4321@gmail.com',
      otp: '654321',
      portal: 'ADMIN',
      recipientName: 'Anmol Sinha',
      expiresInSeconds: 300,
    });

    expect(res.status).toBe('ACCEPTED');
    expect(res.messageId).toBe('<ok@mubryx.com>');
    expect(nodemailer.createTransport).toHaveBeenCalledWith(
      expect.objectContaining({
        host: 'smtp.gmail.com',
        port: 465,
        secure: true,
        auth: {
          user: 'info@mubryx.com',
          pass: 'quzpvggzjgizchab',
        },
      }),
    );
    expect(sendMailMock).toHaveBeenCalledWith(
      expect.objectContaining({
        from: '"Mubryx" <info@mubryx.com>',
        to: 'anmolsinha4321@gmail.com',
        subject: '654321 is your Mubryx Admin Operations verification code',
      }),
    );
  });
});
