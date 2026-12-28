import { Logger } from '@nestjs/common';
import type { PrismaService } from '../../prisma/prisma.service';
import type { RealtimeService } from '../../realtime/services/realtime.service';
import type { RedisService } from '../../infrastructure/redis/redis.service';
import { bumpNearbyVersion } from './nearby-cache.util';

const logger = new Logger('OfferWithdrawal');

/** Minimal push surface (NotificationsService) so this util stays dependency-light. */
export interface OfferWithdrawalNotifier {
  sendBookingUpdate(
    targetUserId: string,
    title: string,
    body: string,
    payload: any,
    targetAppType?: 'CUSTOMER' | 'TECHNICIAN',
  ): Promise<unknown>;
}

/**
 * Withdraws a booking's open dispatch offers from every technician who
 * received them: closes the incoming-request modal / stops the alarm
 * (`booking:no-longer-available`), drops it from Nearby Leads
 * (`booking:removed`) and deletes the persisted "new request" notification
 * (`notification:removed`).
 *
 * Call AFTER the transaction that changed the booking has committed.
 * Safe to call more than once.
 */
export async function withdrawDispatchOffers(
  prisma: PrismaService,
  realtime: RealtimeService,
  params: {
    bookingId: string;
    bookingItemId?: string;
    exceptTechnicianProfileId?: string;
    reason: 'ASSIGNED_TO_OTHER' | 'BOOKING_CANCELLED';
  },
  /**
   * When given, each technician also gets a silent push that replaces the
   * offer's alarm notification — stops the ringing on phones where the app
   * is closed and the socket event can't arrive.
   */
  notifier?: OfferWithdrawalNotifier,
  redis?: RedisService,
): Promise<void> {
  const { bookingId, bookingItemId, exceptTechnicianProfileId, reason } = params;
  try {
    const dispatches = await prisma.bookingDispatch.findMany({
      where: {
        bookingId,
        ...(bookingItemId ? { bookingItemId } : {}),
        ...(exceptTechnicianProfileId
          ? { technicianId: { not: exceptTechnicianProfileId } }
          : {}),
      },
      select: {
        bookingItemId: true,
        technicianId: true,
        technician: { select: { userId: true } },
      },
    });

    const notified = new Set<string>();
    for (const d of dispatches) {
      const userId = d.technician?.userId;
      if (!userId) continue;
      const key = `${userId}:${d.bookingItemId}`;
      if (notified.has(key)) continue;
      notified.add(key);

      const payload = { bookingId, bookingItemId: d.bookingItemId, reason };
      // One emit to both rooms → Socket.IO delivers once per socket.
      const rooms = [`technician:${userId}`, `technician:${d.technicianId}`];
      realtime.emitToRooms(rooms, 'booking:no-longer-available', payload);
      realtime.emitToRooms(rooms, 'booking:removed', payload);
      if (redis) {
        void bumpNearbyVersion(redis, d.technicianId);
      }

      if (notifier) {
        void notifier
          .sendBookingUpdate(
            userId,
            reason === 'BOOKING_CANCELLED' ? 'Request cancelled' : 'Request taken',
            reason === 'BOOKING_CANCELLED'
              ? 'The customer cancelled this service request.'
              : 'This service request was accepted by another technician.',
            { type: 'booking:no-longer-available', ...payload },
            'TECHNICIAN',
          )
          .catch(() => null);
      }
    }

    const incoming = await prisma.notification.findMany({
      where: { bookingId, type: 'booking:incoming' },
      select: { id: true, recipientId: true, metadata: true },
    });
    const exceptUserId = exceptTechnicianProfileId
      ? (
          await prisma.technicianProfile.findUnique({
            where: { id: exceptTechnicianProfileId },
            select: { userId: true },
          })
        )?.userId
      : undefined;

    for (const n of incoming) {
      const meta = (n.metadata || {}) as any;
      if (bookingItemId && meta?.bookingItemId && meta.bookingItemId !== bookingItemId) continue;
      if (exceptUserId && n.recipientId === exceptUserId) continue;
      await prisma.notification.delete({ where: { id: n.id } }).catch(() => null);
      realtime.emitToRooms([`technician:${n.recipientId}`], 'notification:removed', {
        notificationId: n.id,
        bookingId,
        bookingItemId: meta?.bookingItemId,
      });
    }
  } catch (err: any) {
    logger.error(`Failed to withdraw offers for booking ${bookingId}: ${err?.message}`);
  }
}
