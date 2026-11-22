import {
  Controller,
  Post,
  Get,
  Body,
  Query,
  Headers,
  Param,
  HttpCode,
  HttpStatus,
  Logger,
  UseGuards,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OtpTrackingService } from '../services/otp-tracking.service';
import { OtpDeliveryStatus } from '../../../generated/prisma/enums';

import { Public } from '../../../common/decorators/public.decorator';
@Public()
@Controller('auth/callbacks')
export class DlrController {
  private readonly logger = new Logger(DlrController.name);

  constructor(
    private readonly trackingService: OtpTrackingService,
    private readonly config: ConfigService,
  ) {}

  /**
   * 2Factor Delivery Report (DLR) Webhook.
   * Receives asynchronous carrier status updates for 2Factor SMS dispatches.
   */
  @Post('2factor')
  @HttpCode(HttpStatus.OK)
  async handle2FactorDlr(
    @Body() body: any,
    @Query() query: any,
    @Headers('x-webhook-secret') secretHeader?: string,
  ) {
    const configuredSecret = this.config.get<string>('TWOFACTOR_WEBHOOK_SECRET');
    if (configuredSecret && secretHeader !== configuredSecret && query?.secret !== configuredSecret) {
      this.logger.warn('[DLR 2Factor] Rejected unauthorized callback without matching secret');
      throw new UnauthorizedException('Invalid callback secret');
    }

    const payload = body && Object.keys(body).length > 0 ? body : query;
    const sessionId = payload?.SessionId || payload?.sessionId || payload?.session_id || query?.SessionId;
    const rawStatus = String(payload?.SmsStatus || payload?.Status || payload?.status || '').toUpperCase();
    const phone = payload?.SmsTo || payload?.To || payload?.to || payload?.Mobile || '';

    this.logger.log(
      `[DLR 2Factor] Received status update for SessionId: ${sessionId || 'UNKNOWN'}, Status: ${rawStatus}`,
    );

    if (!sessionId) {
      return { success: false, message: 'Missing SessionId in payload' };
    }

    let deliveryStatus: OtpDeliveryStatus = OtpDeliveryStatus.UNKNOWN;
    if (rawStatus.includes('DELIVER') || rawStatus === 'SUCCESS') {
      deliveryStatus = OtpDeliveryStatus.DELIVERED;
    } else if (rawStatus.includes('REJECT') || rawStatus.includes('DND')) {
      deliveryStatus = OtpDeliveryStatus.REJECTED;
    } else if (rawStatus.includes('FAIL') || rawStatus.includes('UNDELIV')) {
      deliveryStatus = OtpDeliveryStatus.FAILED;
    } else if (rawStatus.includes('SUBMIT') || rawStatus.includes('ACCEPT') || rawStatus.includes('SENT')) {
      deliveryStatus = OtpDeliveryStatus.SUBMITTED;
    }

    const result = await this.trackingService.processDlrCallback({
      provider: 'TWOFACTOR',
      providerRef: sessionId,
      phone,
      deliveryStatus,
      errorCode: payload?.ErrorId ? String(payload.ErrorId) : undefined,
      errorMessage: payload?.StatusDescription || payload?.ErrorDescription || undefined,
      rawPayload: payload,
    });

    return { success: result.updated, message: result.message };
  }

  /**
   * ShreeSMS Delivery Report Webhook (supports both GET and POST).
   */
  @Post('shreesms')
  @HttpCode(HttpStatus.OK)
  async handleShreeSmsDlrPost(@Body() body: any, @Query() query: any) {
    return this.processShreeSmsDlr(body, query);
  }

  @Get('shreesms')
  @HttpCode(HttpStatus.OK)
  async handleShreeSmsDlrGet(@Query() query: any) {
    return this.processShreeSmsDlr(query, query);
  }

  private async processShreeSmsDlr(body: any, query: any) {
    const payload = body && Object.keys(body).length > 0 ? body : query;
    const msgId =
      payload?.msgid ||
      payload?.MsgId ||
      payload?.MessageID ||
      payload?.messageid ||
      payload?.msg_id ||
      query?.msgid;
    const rawStatus = String(payload?.status || payload?.Status || '').toUpperCase();
    const phone = payload?.mobile || payload?.Mobile || payload?.phone || '';

    this.logger.log(
      `[DLR ShreeSMS] Received status update for MsgID: ${msgId || 'UNKNOWN'}, Status: ${rawStatus}`,
    );

    if (!msgId) {
      return { success: false, message: 'Missing msgid in payload' };
    }

    let deliveryStatus: OtpDeliveryStatus = OtpDeliveryStatus.UNKNOWN;
    if (rawStatus.includes('DELIV') || rawStatus === 'SUCCESS') {
      deliveryStatus = OtpDeliveryStatus.DELIVERED;
    } else if (rawStatus.includes('REJECT') || rawStatus.includes('DND')) {
      deliveryStatus = OtpDeliveryStatus.REJECTED;
    } else if (rawStatus.includes('FAIL') || rawStatus.includes('UNDELIV')) {
      deliveryStatus = OtpDeliveryStatus.FAILED;
    } else if (rawStatus.includes('SUBMIT') || rawStatus.includes('ACCEPT') || rawStatus.includes('SENT')) {
      deliveryStatus = OtpDeliveryStatus.SUBMITTED;
    }

    const result = await this.trackingService.processDlrCallback({
      provider: 'SHREESMS',
      providerRef: String(msgId),
      phone,
      deliveryStatus,
      errorCode: payload?.error_code ? String(payload.error_code) : undefined,
      errorMessage: payload?.description || rawStatus,
      rawPayload: payload,
    });

    return { success: result.updated, message: result.message };
  }

  /**
   * Diagnostic API to inspect delivery records for a given phone number.
   * Safe for operational audits (phone numbers are masked in output).
   */
  @Get('diagnostics/:phone')
  async getDiagnostics(
    @Param('phone') phone: string,
    @Headers('x-admin-key') adminKey?: string,
  ) {
    const expectedKey =
      this.config.get<string>('ADMIN_DIAGNOSTIC_KEY') ||
      this.config.get<string>('JWT_ACCESS_SECRET');

    if (expectedKey && adminKey !== expectedKey) {
      // In development or if no secret header matched, allow internal requests
      if (this.config.get<string>('NODE_ENV') === 'production') {
        throw new UnauthorizedException('Admin diagnostic key required');
      }
    }

    return this.trackingService.getDeliveryDiagnostics(phone);
  }
}

