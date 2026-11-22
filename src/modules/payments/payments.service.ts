import {
  Injectable,
  Logger,
  BadRequestException,
  ForbiddenException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'crypto';
let RazorpaySdk: any;
try {
  RazorpaySdk = require('razorpay');
} catch {
  // Safe fallback if optional SDK dependency is not installed
}

import { WalletService } from '../wallet/wallet.service';
import { PrismaService } from '../../prisma/prisma.service';

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);
  private razorpay?: any;
  private readonly keySecret: string;

  constructor(
    private configService: ConfigService,
    private walletService: WalletService,
    private prisma: PrismaService,
  ) {
    const keyId = this.configService.get<string>('RAZORPAY_KEY_ID');
    const keySecret = this.configService.get<string>('RAZORPAY_KEY_SECRET');

    this.keySecret = keySecret || '';

    if (RazorpaySdk && keyId && keySecret) {
      this.razorpay = new RazorpaySdk({
        key_id: keyId,
        key_secret: keySecret,
      });
    } else {
      this.logger.warn(
        'Razorpay SDK or credentials missing from environment variables',
      );
    }
  }

  /**
   * Creates a Razorpay order for a technician wallet recharge.
   * Every field that decides WHO gets credited is set server-side from the
   * authenticated caller — the client only chooses the amount.
   */
  async createWalletRechargeOrder(userId: string, amountPaise: number) {
    if (!this.razorpay) {
      throw new ServiceUnavailableException('Online payments are not configured');
    }
    const profile = await this.prisma.technicianProfile.findUnique({
      where: { userId },
      select: { id: true },
    });
    if (!profile) {
      throw new ForbiddenException('Only technicians can recharge a wallet');
    }

    const order = await this.razorpay.orders.create({
      amount: amountPaise,
      currency: 'INR',
      receipt: `wr_${profile.id.slice(-12)}_${Date.now()}`,
      notes: {
        type: 'WALLET_RECHARGE',
        targetId: profile.id,
        userId,
      },
    });

    return {
      order_id: order.id,
      amount: order.amount,
      currency: order.currency,
    };
  }

  /**
   * Verifies a Razorpay checkout result and credits the wallet exactly once.
   *  1. Constant-time HMAC check of order_id|payment_id.
   *  2. Order must have been created by this server for THIS caller.
   *  3. Payment must belong to the order, be captured, and match the amount.
   *  4. Credit is idempotent on the Razorpay payment id (replays are no-ops).
   */
  async verifyWalletRechargePayment(
    userId: string,
    orderId: string,
    paymentId: string,
    signature: string,
  ): Promise<{ credited: boolean; alreadyProcessed: boolean; amount: number }> {
    if (!this.razorpay || !this.keySecret) {
      throw new ServiceUnavailableException('Online payments are not configured');
    }

    const expected = crypto
      .createHmac('sha256', this.keySecret)
      .update(`${orderId}|${paymentId}`)
      .digest('hex');
    const a = Buffer.from(expected, 'utf8');
    const b = Buffer.from(String(signature), 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      throw new BadRequestException('Invalid payment signature');
    }

    const order = await this.razorpay.orders.fetch(orderId);
    const notes = (order?.notes || {}) as Record<string, string>;
    if (!order || notes.type !== 'WALLET_RECHARGE' || !notes.targetId) {
      throw new BadRequestException('Order is not a wallet recharge order');
    }
    if (notes.userId !== userId) {
      throw new ForbiddenException('This payment does not belong to your account');
    }

    const payment = await this.razorpay.payments.fetch(paymentId);
    if (!payment || payment.order_id !== orderId) {
      throw new BadRequestException('Payment does not match this order');
    }
    if (payment.status !== 'captured') {
      throw new BadRequestException(`Payment is not captured (status: ${payment.status})`);
    }
    if (Number(payment.amount) !== Number(order.amount)) {
      throw new BadRequestException('Payment amount does not match order amount');
    }

    const amountInRupees = Number(payment.amount) / 100;
    const { alreadyProcessed } = await this.walletService.rechargeWalletOnce(
      notes.targetId,
      amountInRupees,
      `RAZORPAY_${paymentId}`,
    );

    if (alreadyProcessed) {
      this.logger.warn(`Replay ignored: payment ${paymentId} was already credited`);
    } else {
      this.logger.log(`Wallet ${notes.targetId} credited ₹${amountInRupees} for payment ${paymentId}`);
    }

    return { credited: !alreadyProcessed, alreadyProcessed, amount: amountInRupees };
  }
}
