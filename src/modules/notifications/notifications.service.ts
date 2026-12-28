import { Injectable, Logger, Optional } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { FirebaseAdminService } from '../../infrastructure/firebase/firebase-admin.service';
import { RedisService } from '../../infrastructure/redis/redis.service';
import { Expo, ExpoPushMessage } from 'expo-server-sdk';
import { RegisterDeviceDto } from './dto/register-device.dto';
import { DeactivateDeviceDto } from './dto/deactivate-device.dto';
import { TestNotificationDto } from './dto/test-notification.dto';

/** Android channel for booking offers: 30 s ringtone, max importance. */
export const BOOKING_ALARM_CHANNEL = 'booking_alarm_v1';
/** Silent channel used to replace (and stop) an offer alarm that was withdrawn. */
export const BOOKING_SILENT_CHANNEL = 'booking_silent_v1';

/** Redis capability flag key for native continuous insistent alarm support. */
const INSISTENT_ALARM_CAP = 'insistent_alarm_v1';
const capKey = (pushToken: string) => `fcm:cap:${INSISTENT_ALARM_CAP}:${pushToken}`;

export function offerNotificationTag(bookingId: unknown): string | undefined {
  const id = String(bookingId || '').trim();
  return id ? `offer-${id}` : undefined;
}

/** Tag for a B2B job alert: a later push with the same tag replaces (and silences) it. */
export function b2bJobNotificationTag(
  workOrderId: unknown,
): string | undefined {
  const id = String(workOrderId || '').trim();
  return id ? `b2bjob-${id}` : undefined;
}

/** Deliver an offer only while it can still be accepted (FCM drops it afterwards). */
export function offerTtlSeconds(expiresAt: unknown): number {
  const ms = expiresAt
    ? new Date(String(expiresAt)).getTime() - Date.now()
    : NaN;
  if (!Number.isFinite(ms)) return 15 * 60;
  return Math.max(30, Math.min(15 * 60, Math.round(ms / 1000)));
}

@Injectable()
export class NotificationsService {
  private expo: Expo;
  private readonly logger = new Logger(NotificationsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly firebaseAdmin: FirebaseAdminService,
    @Optional() private readonly redisService?: RedisService,
  ) {
    this.expo = new Expo({ accessToken: process.env['EXPO_ACCESS_TOKEN'] });
  }

  /**
   * Registers or updates a device push token for an authenticated user.
   * Fully idempotent: updates existing records or reassigns ownership cleanly.
   */
  async registerDevice(userId: string, data: RegisterDeviceDto) {
    if (
      !data?.pushToken ||
      typeof data.pushToken !== 'string' ||
      data.pushToken.trim().length < 10
    ) {
      this.logger.warn(
        `Invalid device push token received from user ${userId}: ${data?.pushToken}`,
      );
      return { success: false, message: 'Invalid token format' };
    }

    const pushToken = data.pushToken.trim();
    const rawAppType = data.appType?.toUpperCase();
    let appType = 'TECHNICIAN';
    if (rawAppType === 'CUSTOMER') {
      appType = 'CUSTOMER';
    } else if (rawAppType === 'D2C' || rawAppType === 'D2C_TECHNICIAN') {
      appType = 'D2C';
    } else if (rawAppType === 'TECHNICIAN' || rawAppType === 'PARTNER') {
      appType = 'TECHNICIAN';
    } else if (data.deviceId && data.deviceId.toLowerCase().includes('d2c')) {
      appType = 'D2C';
    } else {
      appType = 'TECHNICIAN';
    }
    const role =
      data.role ||
      (appType === 'CUSTOMER'
        ? 'CUSTOMER'
        : appType === 'D2C'
          ? 'D2C_TECHNICIAN'
          : 'TECHNICIAN');

    try {
      const hasInsistentCap =
        Array.isArray(data.capabilities) &&
        data.capabilities.includes(INSISTENT_ALARM_CAP);
      if (hasInsistentCap && this.redisService?.isReady()) {
        await this.redisService.set(capKey(pushToken), '1', 90 * 86400);
      }

      const existingToken = await this.prisma.devicePushToken.findUnique({
        where: { pushToken },
      });

      if (existingToken) {
        // Skip redundant database updates if token is already active for this user, appType, within the last 5 minutes
        const isRecent =
          existingToken.updatedAt &&
          Date.now() - existingToken.updatedAt.getTime() < 300000;
        if (
          existingToken.userId === userId &&
          existingToken.appType === appType &&
          existingToken.isActive &&
          isRecent
        ) {
          return {
            success: true,
            message: 'Device token already registered and active',
          };
        }

        await this.prisma.devicePushToken.update({
          where: { pushToken },
          data: {
            userId,
            deviceId: data.deviceId || existingToken.deviceId,
            platform: data.platform || existingToken.platform,
            appVersion: data.appVersion || existingToken.appVersion,
            appType,
            role,
            isActive: true,
            lastSeenAt: new Date(),
            updatedAt: new Date(),
          },
        });
        this.logger.log(
          `[NotificationsService] Reactivated/updated push token for user ${userId} (appType=${appType})`,
        );
      } else {
        await this.prisma.devicePushToken.create({
          data: {
            userId,
            pushToken,
            deviceId: data.deviceId,
            platform: data.platform || 'android',
            appVersion: data.appVersion,
            appType,
            role,
            isActive: true,
            lastSeenAt: new Date(),
          },
        });
        this.logger.log(
          `[NotificationsService] Created new device push token for user ${userId} (appType=${appType})`,
        );
      }

      return { success: true, message: 'Device registered successfully' };
    } catch (err: any) {
      this.logger.error(
        `[NotificationsService] Error registering device token for user ${userId}: ${err?.message}`,
        err?.stack,
      );
      return { success: false, message: 'Failed to persist device token' };
    }
  }

  /**
   * Deactivates a device token upon logout.
   */
  async deactivateDevice(userId: string, data: DeactivateDeviceDto) {
    try {
      if (data?.pushToken) {
        await this.prisma.devicePushToken.updateMany({
          where: {
            userId,
            pushToken: data.pushToken.trim(),
          },
          data: {
            isActive: false,
            updatedAt: new Date(),
          },
        });
        this.logger.log(
          `[NotificationsService] Deactivated push token for user ${userId}`,
        );
      } else if (data?.deviceId) {
        await this.prisma.devicePushToken.updateMany({
          where: {
            userId,
            deviceId: data.deviceId,
          },
          data: {
            isActive: false,
            updatedAt: new Date(),
          },
        });
        this.logger.log(
          `[NotificationsService] Deactivated devices with deviceId=${data.deviceId} for user ${userId}`,
        );
      }

      return { success: true, message: 'Device deactivated successfully' };
    } catch (err: any) {
      this.logger.error(
        `[NotificationsService] Error deactivating device for user ${userId}:`,
        err?.message,
      );
      return { success: false, message: 'Failed to deactivate device' };
    }
  }

  /**
   * Sends an isolated test notification to an authenticated technician's registered devices.
   * Completely independent of booking flow and Socket.IO events.
   */
  async sendTestNotification(userId: string, dto?: TestNotificationDto) {
    const title = dto?.title?.trim() || 'Mubryx Test';
    const body = dto?.body?.trim() || 'FCM push notification is working.';
    const customData = {
      type: 'test',
      sentAt: new Date().toISOString(),
      ...(dto?.data || {}),
    };

    try {
      const tokens = await this.prisma.devicePushToken.findMany({
        where: { userId, isActive: true },
      });

      if (!tokens.length) {
        this.logger.warn(
          `[NotificationsService] No active device tokens found for user ${userId}`,
        );
        return {
          success: false,
          message:
            'No active device push tokens found for this account. Please open the app and grant notification permissions.',
          tokensCount: 0,
          isMockMode: !this.firebaseAdmin.isReady(),
        };
      }

      const nativeFcmTokens: string[] = [];
      const expoTokens: string[] = [];

      const expoTokenRecords: typeof tokens = [];
      for (const tokenRecord of tokens) {
        if (Expo.isExpoPushToken(tokenRecord.pushToken)) {
          expoTokens.push(tokenRecord.pushToken);
          expoTokenRecords.push(tokenRecord);
        } else {
          nativeFcmTokens.push(tokenRecord.pushToken);
        }
      }

      let fcmSuccessCount = 0;
      let fcmFailureCount = 0;

      // 1. Dispatch to native FCM tokens
      if (nativeFcmTokens.length > 0) {
        const result = await this.firebaseAdmin.sendToMultipleDevices(
          nativeFcmTokens,
          {
            title,
            body,
            data: customData,
            channelId: 'booking_updates',
            priority: 'high',
          },
        );

        fcmSuccessCount = result.successCount;
        fcmFailureCount = result.failureCount;

        if (result.invalidTokens && result.invalidTokens.length > 0) {
          await this.prisma.devicePushToken.updateMany({
            where: { pushToken: { in: result.invalidTokens } },
            data: { isActive: false },
          });
        }
      }

      // 2. Dispatch to Expo tokens (if testing in Expo Go)
      let expoSuccessCount = 0;
      if (expoTokens.length > 0) {
        const messages: ExpoPushMessage[] = expoTokens.map((to) => ({
          to,
          sound: 'default',
          title,
          body,
          data: customData,
          channelId: 'booking_updates',
          priority: 'high',
        }));

        const chunks = this.expo.chunkPushNotifications(messages);
        const tickets: any[] = [];
        const sentRecords: typeof expoTokenRecords = [];
        let cursor = 0;

        for (const chunk of chunks) {
          const chunkRecords = expoTokenRecords.slice(cursor, cursor + chunk.length);
          cursor += chunk.length;
          try {
            const ticketChunk =
              await this.expo.sendPushNotificationsAsync(chunk);
            tickets.push(...ticketChunk);
            sentRecords.push(...chunkRecords);
            expoSuccessCount += ticketChunk.filter(
              (t) => t.status === 'ok',
            ).length;
          } catch (error) {
            this.logger.error(`Error sending Expo test push chunk:`, error);
          }
        }

        await this.processTickets(tickets, sentRecords);
      }

      const isMockMode = !this.firebaseAdmin.isReady();

      this.logger.log(
        `[NotificationsService] Test notification dispatched for user ${userId} (FCM: ${fcmSuccessCount}/${nativeFcmTokens.length}, Expo: ${expoSuccessCount}/${expoTokens.length}, Mock: ${isMockMode})`,
      );

      return {
        success: true,
        message: isMockMode
          ? 'Test notification processed in mock mode (Firebase credentials not configured).'
          : 'Test push notification dispatched successfully.',
        details: {
          recipientUserId: userId,
          title,
          body,
          nativeFcmTokensCount: nativeFcmTokens.length,
          fcmSuccessCount,
          fcmFailureCount,
          expoTokensCount: expoTokens.length,
          expoSuccessCount,
          isMockMode,
        },
      };
    } catch (err: any) {
      this.logger.error(
        `[NotificationsService] Error sending test notification:`,
        err?.message,
      );
      return {
        success: false,
        message: 'Failed to send test push notification',
        error: err?.message,
      };
    }
  }

  /**
   * Dispatches time-critical booking request push notifications to a technician.
   * Emits to native FCM tokens via Firebase Admin and Expo push tokens via Expo SDK.
   * FCM failures are non-fatal to ensure booking transactions remain intact.
   */
  async sendBookingRequest(technicianUserId: string, payload: any) {
    try {
      // Deduplicate push notification dispatch:
      //  - Initial / manual offers deduplicate within 30s.
      //  - 10s repeat alarm ticks include `repeatBucket` and deduplicate within 8s
      //    so every 10-second unaccepted alarm rings reliably without burst dupes.
      const dedupIdentifier =
        payload?.dispatchId ||
        payload?.bookingItemId ||
        payload?.bookingId ||
        payload?.bookingNumber;
      const isRepeatAlarm = Boolean(payload?.isRepeatAlarm && payload?.repeatBucket);
      if (dedupIdentifier && this.redisService?.isReady()) {
        const dedupKey = isRepeatAlarm
          ? `fcm:dedup:request:${technicianUserId}:${dedupIdentifier}:r${payload.repeatBucket}`
          : `fcm:dedup:request:${technicianUserId}:${dedupIdentifier}`;
        const ttlSec = isRepeatAlarm ? 8 : 30;
        try {
          const isNew = await this.redisService.setNx(dedupKey, '1', ttlSec);
          if (!isNew) {
            this.logger.log(
              `[NotificationsService] Duplicate booking request FCM push suppressed for technician ${technicianUserId} (target=${dedupIdentifier})`,
            );
            return;
          }
        } catch (redisErr) {
          this.logger.warn(
            `[NotificationsService] Redis dedup check failed for retail push (continuing): ${(redisErr as Error)?.message}`,
          );
        }
      }

      const tokens = await this.prisma.devicePushToken.findMany({
        where: {
          userId: technicianUserId,
          appType: 'TECHNICIAN',
          isActive: true,
        },
      });

      if (!tokens.length) {
        this.logger.debug(
          `No active push tokens found for user ${technicianUserId}`,
        );
        return;
      }

      const distanceText = payload.distanceKm
        ? `${payload.distanceKm} km away`
        : 'Nearby';
      const cityText =
        payload.customerArea || payload.serviceLocation?.city || 'Nearby';
      const amountText = payload.totalAmount
        ? `₹${payload.totalAmount}`
        : 'New Request';
      const serviceTitle =
        payload.serviceSummary || payload.categoryName || 'Service Request';
      const title = payload.isOutsideCoverage
        ? `⚠️ Out-of-Area Request: ${serviceTitle}`
        : payload.isReminder
          ? `⏰ Still waiting: ${serviceTitle}`
          : '🚨 NEW SERVICE REQUEST';
      const body = `${serviceTitle} • ${distanceText} • ${cityText} • ${amountText}`;
      const fcmData = {
        ...payload,
        type: 'NEW_BOOKING',
        bookingId: String(payload.bookingId || ''),
        bookingNumber: String(payload.bookingNumber || ''),
        bookingItemId: String(payload.bookingItemId || ''),
        serviceTitle: String(serviceTitle),
        distance: String(distanceText),
        city: String(cityText),
        amount: String(payload.totalAmount || ''),
        expiresAt: String(payload.expiresAt || ''),
      };

      const nativeFcmTokens: string[] = [];
      const expoTokenRecords: typeof tokens = [];
      const expoTokens: string[] = [];

      for (const tokenRecord of tokens) {
        if (Expo.isExpoPushToken(tokenRecord.pushToken)) {
          expoTokenRecords.push(tokenRecord);
          expoTokens.push(tokenRecord.pushToken);
        } else {
          nativeFcmTokens.push(tokenRecord.pushToken);
        }
      }

      // 1. Native Android FCM Dispatch
      if (nativeFcmTokens.length > 0) {
        const { standard, insistent } =
          await this.partitionNativeAlarmTokens(nativeFcmTokens);
        const invalidTokens: string[] = [];
        let successCount = 0;
        let failureCount = 0;

        if (standard.length > 0) {
          const result = await this.firebaseAdmin.sendToMultipleDevices(
            standard,
            {
              title,
              body,
              data: fcmData,
              // Dedicated alarm channel (30 s ringtone, max importance). Only
              // booking offers use it; every other push stays on normal channels.
              channelId: BOOKING_ALARM_CHANNEL,
              priority: 'high',
              sound: 'booking_alarm',
              tag: offerNotificationTag(fcmData.bookingId),
              ttlSeconds: offerTtlSeconds(payload.expiresAt),
            },
          );
          successCount += result.successCount;
          failureCount += result.failureCount;
          if (result.invalidTokens?.length) invalidTokens.push(...result.invalidTokens);
        }

        if (insistent.length > 0) {
          const result = await this.firebaseAdmin.sendToMultipleDevices(
            insistent,
            {
              title,
              body,
              data: fcmData,
              channelId: BOOKING_ALARM_CHANNEL,
              priority: 'high',
              sound: 'booking_alarm',
              dataOnly: true,
              tag: offerNotificationTag(fcmData.bookingId),
              ttlSeconds: offerTtlSeconds(payload.expiresAt),
            },
          );
          successCount += result.successCount;
          failureCount += result.failureCount;
          if (result.invalidTokens?.length) invalidTokens.push(...result.invalidTokens);
        }

        this.logger.log(
          `[NotificationsService] FCM dispatch for user ${technicianUserId}: ${successCount} succeeded, ${failureCount} failed`,
        );

        // Deactivate dead / unregistered tokens reported by Firebase
        if (invalidTokens.length > 0) {
          await this.prisma.devicePushToken.updateMany({
            where: { pushToken: { in: invalidTokens } },
            data: { isActive: false },
          });
          this.logger.log(
            `[NotificationsService] Deactivated ${invalidTokens.length} dead FCM tokens for user ${technicianUserId}`,
          );
        }
      }

      // 2. Expo Push Dispatch (if any legacy Expo tokens exist)
      if (expoTokens.length > 0) {
        const messages: ExpoPushMessage[] = expoTokens.map(
          (to) =>
            ({
              to,
              sound: 'booking_alarm.mp3',
              title,
              body,
              data: fcmData,
              channelId: BOOKING_ALARM_CHANNEL,
              priority: 'high',
              ttl: 60,
              categoryId: 'booking_requests',
            }) as any,
        );

        const chunks = this.expo.chunkPushNotifications(messages);
        const tickets = [];

        for (const chunk of chunks) {
          try {
            const ticketChunk =
              await this.expo.sendPushNotificationsAsync(chunk);
            tickets.push(...ticketChunk);
          } catch (error) {
            this.logger.error(
              `Error sending Expo push chunk to user ${technicianUserId}:`,
              error,
            );
          }
        }

        await this.processTickets(tickets, expoTokenRecords);
      }
    } catch (error: any) {
      // Non-fatal catch to ensure business logic is never broken by push delivery issues
      this.logger.error(
        `[NotificationsService] Non-fatal error sending booking request push:`,
        error?.message,
      );
    }
  }

  /**
   * Dispatches lifecycle booking updates (assignment changes, cancellation, customer notes).
   */
  async sendBookingUpdate(
    targetUserId: string,
    title: string,
    body: string,
    payload: any,
    targetAppType: 'CUSTOMER' | 'TECHNICIAN' = 'CUSTOMER',
  ) {
    try {
      const isOfferWithdrawal =
        targetAppType === 'TECHNICIAN' &&
        payload?.type === 'booking:no-longer-available' &&
        !!payload?.bookingId;
      const dedupIdentifier = payload?.bookingId
        ? `${payload.bookingId}:${payload?.status || payload?.type || title}`
        : null;
      if (dedupIdentifier && this.redisService?.isReady()) {
        const dedupKey = `fcm:dedup:update:${targetUserId}:${dedupIdentifier}`;
        const isNew = await this.redisService.setNx(dedupKey, '1', 15);
        if (!isNew) {
          this.logger.log(
            `[NotificationsService] Duplicate booking update FCM push suppressed for user ${targetUserId} (target=${dedupIdentifier})`,
          );
          return;
        }
      }

      const tokens = await this.prisma.devicePushToken.findMany({
        where: {
          userId: targetUserId,
          appType: targetAppType,
          isActive: true,
        },
      });

      if (!tokens.length) return;

      const nativeFcmTokens: string[] = [];
      const expoTokenRecords: typeof tokens = [];
      const expoTokens: string[] = [];

      for (const tokenRecord of tokens) {
        if (Expo.isExpoPushToken(tokenRecord.pushToken)) {
          expoTokenRecords.push(tokenRecord);
          expoTokens.push(tokenRecord.pushToken);
        } else {
          nativeFcmTokens.push(tokenRecord.pushToken);
        }
      }

      // 1. Native Android FCM Dispatch
      if (nativeFcmTokens.length > 0) {
        const invalidTokens: string[] = [];
        const tag = offerNotificationTag(payload.bookingId);
        if (isOfferWithdrawal) {
          const { standard, insistent } =
            await this.partitionNativeAlarmTokens(nativeFcmTokens);
          if (standard.length > 0) {
            const r = await this.firebaseAdmin.sendToMultipleDevices(standard, {
              title,
              body,
              data: payload,
              channelId: BOOKING_SILENT_CHANNEL,
              silent: true,
              tag,
              ttlSeconds: 15 * 60,
              priority: 'high',
            });
            if (r.invalidTokens?.length) invalidTokens.push(...r.invalidTokens);
          }
          if (insistent.length > 0) {
            const r = await this.firebaseAdmin.sendToMultipleDevices(insistent, {
              title,
              body,
              data: payload,
              channelId: BOOKING_SILENT_CHANNEL,
              silent: true,
              dataOnly: true,
              tag,
              ttlSeconds: 15 * 60,
              priority: 'high',
            });
            if (r.invalidTokens?.length) invalidTokens.push(...r.invalidTokens);
          }
        } else {
          const r = await this.firebaseAdmin.sendToMultipleDevices(
            nativeFcmTokens,
            {
              title,
              body,
              data: payload,
              channelId: 'booking_updates',
              priority: 'high',
            },
          );
          if (r.invalidTokens?.length) invalidTokens.push(...r.invalidTokens);
        }

        if (invalidTokens.length > 0) {
          await this.prisma.devicePushToken.updateMany({
            where: { pushToken: { in: invalidTokens } },
            data: { isActive: false },
          });
        }
      }

      // 2. Expo Push Dispatch
      if (expoTokens.length > 0) {
        const messages: ExpoPushMessage[] = expoTokens.map((to) => ({
          to,
          ...(isOfferWithdrawal ? {} : { sound: 'default' }),
          title,
          body,
          data: payload,
          channelId: isOfferWithdrawal ? BOOKING_SILENT_CHANNEL : 'booking_updates',
          priority: 'high',
        }));

        const chunks = this.expo.chunkPushNotifications(messages);
        const tickets = [];

        for (const chunk of chunks) {
          try {
            const ticketChunk =
              await this.expo.sendPushNotificationsAsync(chunk);
            tickets.push(...ticketChunk);
          } catch (error) {
            this.logger.error(`Error sending Expo push update chunk:`, error);
          }
        }

        await this.processTickets(tickets, expoTokenRecords);
      }
    } catch (error: any) {
      this.logger.error(
        `[NotificationsService] Non-fatal error sending booking update push:`,
        error?.message,
      );
    }
  }

  /**
   * Mubryx Business job pushes for a dedicated technician.
   *
   * `alert`: rings on the booking alarm channel (30 s ringtone, lock screen,
   * bypasses DND) even when the app is closed. `withdraw`: same tag on the
   * silent channel, which replaces the ringing notification and stops it.
   * `update`: normal lifecycle notification. Never throws.
   */
  async sendB2bJobPush(
    technicianUserId: string,
    kind: 'alert' | 'withdraw' | 'update',
    message: { title: string; body: string; data: Record<string, string> },
  ): Promise<void> {
    try {
      const workOrderId = message.data.workOrderId;
      // Include version in dedupe key so rapid accept->release within 20s still alerts.
      // 10s repeat alarm ticks pass `repeatBucket` with an 8s dedup window.
      const versionPart = message.data.version ? `:v${message.data.version}` : '';
      const repeatPart = message.data.repeatBucket ? `:r${message.data.repeatBucket}` : '';
      const dedupKey = `fcm:dedup:b2bjob:${technicianUserId}:${workOrderId}:${kind}:${message.data.action ?? ''}${versionPart}${repeatPart}`;
      const dedupTtlSec = message.data.repeatBucket ? 8 : 20;
      if (workOrderId && this.redisService?.isReady()) {
        try {
          const isNew = await this.redisService.setNx(dedupKey, '1', dedupTtlSec);
          if (!isNew) return;
        } catch (redisErr) {
          this.logger.warn(
            `[NotificationsService] Redis dedup check failed for B2B push (continuing): ${(redisErr as Error)?.message}`,
          );
        }
      }
      const tokens = await this.prisma.devicePushToken.findMany({
        where: {
          userId: technicianUserId,
          appType: 'TECHNICIAN',
          isActive: true,
        },
      });
      if (!tokens.length) return;
      const native = tokens
        .filter((t) => !Expo.isExpoPushToken(t.pushToken))
        .map((t) => t.pushToken);
      const expoTokenRecords = tokens.filter((t) =>
        Expo.isExpoPushToken(t.pushToken),
      );
      const expoTokens = expoTokenRecords.map((t) => t.pushToken);
      const tag = b2bJobNotificationTag(workOrderId);
      const isCancelOrUnassign =
        kind === 'withdraw' ||
        message.data.action === 'UNASSIGNED' ||
        message.data.status === 'CANCELLED';

      if (native.length) {
        const invalidTokens: string[] = [];
        if (kind === 'alert' || isCancelOrUnassign) {
          const { standard, insistent } =
            await this.partitionNativeAlarmTokens(native);
          const commonNative =
            kind === 'alert'
              ? {
                  title: message.title,
                  body: message.body,
                  data: message.data,
                  priority: 'high' as const,
                  channelId: BOOKING_ALARM_CHANNEL,
                  sound: 'booking_alarm',
                  tag,
                  ttlSeconds: 60 * 60,
                }
              : {
                  title: message.title,
                  body: message.body,
                  data: message.data,
                  priority: 'high' as const,
                  channelId:
                    kind === 'withdraw'
                      ? BOOKING_SILENT_CHANNEL
                      : 'booking_updates',
                  silent: kind === 'withdraw',
                  tag,
                  ttlSeconds: 60 * 60,
                };
          if (standard.length > 0) {
            const r = await this.firebaseAdmin.sendToMultipleDevices(
              standard,
              commonNative,
            );
            if (r.failureCount > 0) {
              this.logger.warn(
                `[NotificationsService] B2B standard FCM partial failure (${r.failureCount}/${standard.length}) for user=${technicianUserId} wo=${workOrderId}`,
              );
            }
            if (r.invalidTokens?.length) invalidTokens.push(...r.invalidTokens);
          }
          if (insistent.length > 0) {
            const r = await this.firebaseAdmin.sendToMultipleDevices(
              insistent,
              {
                ...commonNative,
                dataOnly: true,
              },
            );
            if (r.failureCount > 0) {
              this.logger.warn(
                `[NotificationsService] B2B insistent FCM partial failure (${r.failureCount}/${insistent.length}) for user=${technicianUserId} wo=${workOrderId}`,
              );
            }
            if (r.invalidTokens?.length) invalidTokens.push(...r.invalidTokens);
          }
        } else {
          const r = await this.firebaseAdmin.sendToMultipleDevices(native, {
            title: message.title,
            body: message.body,
            data: message.data,
            priority: 'high',
            channelId: 'booking_updates',
            tag,
            ttlSeconds: 60 * 60,
          });
          if (r.failureCount > 0) {
            this.logger.warn(
              `[NotificationsService] B2B update FCM partial failure (${r.failureCount}/${native.length}) for user=${technicianUserId} wo=${workOrderId}`,
            );
          }
          if (r.invalidTokens?.length) invalidTokens.push(...r.invalidTokens);
        }
        if (invalidTokens.length) {
          await this.prisma.devicePushToken.updateMany({
            where: { pushToken: { in: invalidTokens } },
            data: { isActive: false },
          });
        }
      }
      if (expoTokens.length) {
        const messages: ExpoPushMessage[] = expoTokens.map(
          (to) =>
            ({
              to,
              title: message.title,
              body: message.body,
              data: message.data,
              priority: 'high',
              sound:
                kind === 'alert'
                  ? 'booking_alarm.mp3'
                  : kind === 'withdraw'
                    ? undefined
                    : 'default',
              channelId:
                kind === 'alert'
                  ? BOOKING_ALARM_CHANNEL
                  : kind === 'withdraw'
                    ? BOOKING_SILENT_CHANNEL
                    : 'booking_updates',
              ...(tag ? { tag } : {}),
              ttl: 3600,
            }) as any,
        );
        const tickets: any[] = [];
        const sentRecords: typeof expoTokenRecords = [];
        let cursor = 0;
        for (const chunk of this.expo.chunkPushNotifications(messages)) {
          const chunkRecords = expoTokenRecords.slice(cursor, cursor + chunk.length);
          cursor += chunk.length;
          try {
            const ticketChunk =
              await this.expo.sendPushNotificationsAsync(chunk);
            tickets.push(...ticketChunk);
            sentRecords.push(...chunkRecords);
          } catch (err) {
            this.logger.warn(
              `B2B job Expo push failed: ${(err as Error)?.message}`,
            );
          }
        }
        await this.processTickets(tickets, sentRecords);
      }
    } catch (error) {
      this.logger.error(
        `[NotificationsService] Non-fatal B2B job push error: ${(error as Error)?.message}`,
      );
    }
  }

  /**
   * Dispatches time-critical D2C OEM service notifications to a specific field technician.
   * Completely isolated to technicianUserId with high-priority Android channel 'd2c_service_jobs'.
   */
  async sendD2cNotification(
    technicianUserId: string,
    title: string,
    body: string,
    payload: Record<string, any> = {},
    channelId = 'd2c_service_jobs',
    sound?: string,
  ): Promise<void> {
    try {
      const dedupIdentifier = payload?.jobId || payload?.id;
      if (dedupIdentifier && this.redisService?.isReady()) {
        const dedupKey = `fcm:dedup:d2c:${technicianUserId}:${dedupIdentifier}:${title}`;
        const isNew = await this.redisService.setNx(dedupKey, '1', 30);
        if (!isNew) {
          this.logger.log(
            `[NotificationsService] Duplicate D2C FCM push suppressed for technician ${technicianUserId} (job=${dedupIdentifier})`,
          );
          return;
        }
      }

      // Strictly isolate: dispatch D2C notifications ONLY to D2C application push tokens.
      // Under no circumstances send to regular TECHNICIAN or CUSTOMER dashboard device tokens,
      // even if the user has registered with the exact same phone number across both applications.
      const tokens = await this.prisma.devicePushToken.findMany({
        where: {
          userId: technicianUserId,
          isActive: true,
          OR: [
            { appType: { in: ['D2C', 'D2C_TECHNICIAN'] } },
            {
              AND: [
                { deviceId: { contains: 'd2c', mode: 'insensitive' } },
                { appType: { notIn: ['TECHNICIAN', 'CUSTOMER'] } },
              ],
            },
          ],
        },
      });

      if (!tokens.length) {
        this.logger.debug(
          `[NotificationsService] No active D2C device tokens found for technician ${technicianUserId} (regular technician tokens strictly excluded)`,
        );
        return;
      }

      const stringifiedData: Record<string, string> = {};
      for (const [key, value] of Object.entries(payload)) {
        stringifiedData[key] =
          typeof value === 'object'
            ? JSON.stringify(value)
            : String(value ?? '');
      }

      const nativeFcmTokens: string[] = [];
      const expoTokenRecords: typeof tokens = [];
      const expoTokens: string[] = [];

      for (const tokenRecord of tokens) {
        if (Expo.isExpoPushToken(tokenRecord.pushToken)) {
          expoTokenRecords.push(tokenRecord);
          expoTokens.push(tokenRecord.pushToken);
        } else {
          nativeFcmTokens.push(tokenRecord.pushToken);
        }
      }

      const isJobAssignment = payload?.type === 'D2C_JOB_ASSIGNED';
      const effectiveChannel =
        channelId === 'd2c_service_jobs' && isJobAssignment
          ? 'new_job_assignments'
          : channelId;
      const effectiveSound =
        sound || (isJobAssignment ? 'new_job_alert' : undefined);

      // 1. Native Android FCM Dispatch
      if (nativeFcmTokens.length > 0) {
        const result = await this.firebaseAdmin.sendToMultipleDevices(
          nativeFcmTokens,
          {
            title,
            body,
            data: stringifiedData,
            channelId: effectiveChannel,
            sound: effectiveSound,
            priority: 'high',
          },
        );

        this.logger.log(
          `[NotificationsService] D2C FCM push to user ${technicianUserId}: ${result.successCount} succeeded, ${result.failureCount} failed (channel=${effectiveChannel}, sound=${effectiveSound || 'default'})`,
        );

        if (result.invalidTokens && result.invalidTokens.length > 0) {
          await this.prisma.devicePushToken.updateMany({
            where: { pushToken: { in: result.invalidTokens } },
            data: { isActive: false },
          });
        }
      }

      // 2. Expo Push Dispatch
      if (expoTokens.length > 0) {
        const messages: ExpoPushMessage[] = expoTokens.map((to) => ({
          to,
          sound: (effectiveSound || 'default') as any,
          title,
          body,
          data: stringifiedData,
          channelId: effectiveChannel,
          priority: 'high',
        }));

        const chunks = this.expo.chunkPushNotifications(messages);
        const tickets = [];

        for (const chunk of chunks) {
          try {
            const ticketChunk =
              await this.expo.sendPushNotificationsAsync(chunk);
            tickets.push(...ticketChunk);
          } catch (error) {
            this.logger.error(
              `Error sending Expo push to technician ${technicianUserId}:`,
              error,
            );
          }
        }

        await this.processTickets(tickets, expoTokenRecords);
      }
    } catch (error: any) {
      this.logger.error(
        `[NotificationsService] Non-fatal error sending D2C push:`,
        error?.message,
      );
    }
  }

  private async partitionNativeAlarmTokens(
    nativeTokens: string[],
  ): Promise<{ standard: string[]; insistent: string[] }> {
    if (
      !nativeTokens.length ||
      !this.redisService?.isReady() ||
      typeof this.redisService.mget !== 'function'
    ) {
      return { standard: nativeTokens, insistent: [] };
    }
    try {
      const vals = await this.redisService.mget(
        ...nativeTokens.map((t) => capKey(t)),
      );
      const standard: string[] = [];
      const insistent: string[] = [];
      nativeTokens.forEach((tok, idx) => {
        if (vals[idx] === '1') {
          insistent.push(tok);
        } else {
          standard.push(tok);
        }
      });
      return { standard, insistent };
    } catch {
      return { standard: nativeTokens, insistent: [] };
    }
  }

  private async processTickets(tickets: any[], tokens: any[]) {
    await Promise.allSettled(
      tickets.map(async (ticket, index) => {
        if (
          ticket?.status === 'error' &&
          ticket?.details?.error === 'DeviceNotRegistered'
        ) {
          const token = tokens[index];
          if (token?.pushToken) {
            this.logger.log(
              `Marking token ${token.pushToken.slice(0, 20)}... as inactive due to DeviceNotRegistered.`,
            );
            await this.prisma.devicePushToken.updateMany({
              where: { pushToken: token.pushToken },
              data: { isActive: false },
            });
          }
        }
      }),
    );
  }
}
