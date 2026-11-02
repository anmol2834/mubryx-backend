import { Test, TestingModule } from '@nestjs/testing';
import { DlrController } from './dlr.controller';
import { OtpTrackingService } from '../services/otp-tracking.service';
import { ConfigService } from '@nestjs/config';
import { OtpDeliveryStatus } from '../../../generated/prisma/enums';
import { UnauthorizedException } from '@nestjs/common';

describe('DlrController & OtpTrackingService (Test G — Callbacks & Idempotency)', () => {
  let controller: DlrController;
  let trackingService: any;
  let configService: any;

  beforeEach(async () => {
    trackingService = {
      processDlrCallback: jest.fn().mockResolvedValue({ updated: true, message: 'DLR status updated successfully' }),
      getDeliveryDiagnostics: jest.fn().mockResolvedValue([]),
    };

    configService = {
      get: jest.fn((key: string) => {
        if (key === 'TWOFACTOR_WEBHOOK_SECRET') return 'test-webhook-secret';
        if (key === 'NODE_ENV') return 'test';
        return undefined;
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [DlrController],
      providers: [
        { provide: OtpTrackingService, useValue: trackingService },
        { provide: ConfigService, useValue: configService },
      ],
    }).compile();

    controller = module.get<DlrController>(DlrController);
  });

  it('should accept valid 2Factor DLR callback with secret header', async () => {
    const payload = {
      SessionId: 'session-12345',
      SmsTo: '9999999999',
      SmsStatus: 'DELIVERED',
      StatusId: '5',
      StatusDescription: 'Message delivered to handset',
    };

    const result = await controller.handle2FactorDlr(
      payload,
      {},
      'test-webhook-secret',
    );

    expect(result.success).toBe(true);
    expect(trackingService.processDlrCallback).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: 'TWOFACTOR',
        providerRef: 'session-12345',
        deliveryStatus: OtpDeliveryStatus.DELIVERED,
      }),
    );
  });

  it('should reject 2Factor callback if secret is incorrect', async () => {
    const payload = {
      SessionId: 'session-12345',
      SmsStatus: 'DELIVERED',
    };

    await expect(
      controller.handle2FactorDlr(payload, {}, 'wrong-secret'),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('should process ShreeSMS DLR callback via GET/POST query', async () => {
    const query = {
      msgid: '297392517',
      status: 'DELIVRD',
      mobile: '9999999999',
    };

    const result = await controller.handleShreeSmsDlrGet(query);

    expect(result.success).toBe(true);
    expect(trackingService.processDlrCallback).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: 'SHREESMS',
        providerRef: '297392517',
        deliveryStatus: OtpDeliveryStatus.DELIVERED,
      }),
    );
  });
});

