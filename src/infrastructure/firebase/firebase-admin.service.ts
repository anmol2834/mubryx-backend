import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  App,
  initializeApp,
  cert,
  getApps,
  ServiceAccount,
} from 'firebase-admin/app';
import {
  getMessaging,
  Message,
  MulticastMessage,
  SendResponse,
  AndroidConfig,
} from 'firebase-admin/messaging';
import * as fs from 'fs';

export interface FcmNotificationPayload {
  title: string;
  body: string;
  data?: Record<string, any>;
  /** Android channel. On Android 8+ the channel decides sound and importance. */
  channelId?: string;
  priority?: 'high' | 'normal';
  sound?: string;
  /** When true (or booking_silent_v1), suppress defaultSound & vibration on Android. */
  silent?: boolean;
  /** Send high-priority data-only FCM so Android always invokes FirebaseMessagingService even when killed. */
  dataOnly?: boolean;
  /**
   * Notifications with the same tag replace each other in the tray; a
   * replacement also stops a ringing alarm (e.g. `offer-<bookingId>`).
   */
  tag?: string;
  /** Drop the message if it cannot be delivered within this many seconds. */
  ttlSeconds?: number;
}

/** Channel used when a caller does not choose one: a normal, non-alarm channel. */
export const DEFAULT_ANDROID_CHANNEL = 'booking_updates';

function buildAndroidConfig(payload: FcmNotificationPayload): AndroidConfig {
  const ttlPart =
    payload.ttlSeconds && payload.ttlSeconds > 0
      ? { ttl: Math.round(payload.ttlSeconds * 1000) }
      : {};

  if (payload.dataOnly) {
    return {
      priority: payload.priority === 'normal' ? 'normal' : 'high',
      ...ttlPart,
    };
  }

  const isSilent =
    Boolean(payload.silent) || payload.channelId === 'booking_silent_v1';
  const customSound =
    !isSilent && payload.sound && payload.sound !== 'default'
      ? payload.sound
      : undefined;

  return {
    priority: payload.priority === 'normal' ? 'normal' : 'high',
    ...ttlPart,
    notification: {
      channelId: payload.channelId || DEFAULT_ANDROID_CHANNEL,
      ...(isSilent
        ? {}
        : customSound
          ? { sound: customSound }
          : { defaultSound: true }),
      priority: isSilent
        ? 'low'
        : payload.priority === 'normal'
          ? 'default'
          : 'max',
      defaultVibrateTimings: !isSilent,
      visibility: 'public',
      ...(payload.tag ? { tag: payload.tag } : {}),
    },
  };
}

export interface FcmSendResult {
  success: boolean;
  messageId?: string;
  isInvalidToken?: boolean;
  error?: string;
}

export interface FcmMulticastResult {
  successCount: number;
  failureCount: number;
  invalidTokens: string[];
}

@Injectable()
export class FirebaseAdminService implements OnModuleInit {
  private readonly logger = new Logger(FirebaseAdminService.name);
  private app: App | null = null;
  private isMockMode = false;

  constructor(private readonly configService: ConfigService) {}

  onModuleInit() {
    this.initializeFirebase();
  }

  private initializeFirebase() {
    try {
      const existingApps = getApps();
      if (existingApps.length > 0) {
        this.app = existingApps[0]!;
        this.logger.log('Existing Firebase Admin app instance reused');
        return;
      }

      const serviceAccountKey = this.configService.get<string>(
        'firebase.serviceAccountKey',
      );
      const serviceAccountPath = this.configService.get<string>(
        'firebase.serviceAccountPath',
      );
      const projectId =
        this.configService.get<string>('firebase.projectId') ||
        'mubryx-alliance';
      const clientEmail = this.configService.get<string>(
        'firebase.clientEmail',
      );
      const privateKey = this.configService.get<string>('firebase.privateKey');

      let credentialObj: ServiceAccount | null = null;

      // Candidate key file paths (explicit env var, Render secret file mount, or local workspace file)
      const candidatePaths = [
        serviceAccountPath,
        '/etc/secrets/mubryx-alliance-firebase-adminsdk-fbsvc-c1df44dde6.json',
        '/etc/secrets/firebase-service-account.json',
        './mubryx-alliance-firebase-adminsdk-fbsvc-c1df44dde6.json',
        'mubryx-alliance-firebase-adminsdk-fbsvc-c1df44dde6.json',
      ].filter(Boolean) as string[];

      if (serviceAccountKey) {
        let parsed: any;
        try {
          parsed = JSON.parse(serviceAccountKey);
        } catch {
          // Attempt base64 decoding if raw string is not JSON
          try {
            const decoded = Buffer.from(serviceAccountKey, 'base64').toString(
              'utf8',
            );
            parsed = JSON.parse(decoded);
          } catch (e) {
            this.logger.warn(
              'Failed to parse FIREBASE_SERVICE_ACCOUNT_KEY JSON/Base64 string',
            );
          }
        }

        if (parsed) {
          credentialObj = parsed as ServiceAccount;
          this.logger.log(
            'Firebase Admin initialized with inline service account key',
          );
        }
      }

      if (!credentialObj) {
        for (const filePath of candidatePaths) {
          if (fs.existsSync(filePath)) {
            try {
              const fileContent = fs.readFileSync(filePath, 'utf8');
              credentialObj = JSON.parse(fileContent) as ServiceAccount;
              this.logger.log(
                `Firebase Admin initialized with key file at ${filePath}`,
              );
              break;
            } catch (fileErr) {
              this.logger.warn(
                `Failed to read Firebase key file at ${filePath}:`,
                fileErr,
              );
            }
          }
        }
      }

      if (!credentialObj && clientEmail && privateKey) {
        const formattedKey = privateKey.replace(/\\n/g, '\n');
        credentialObj = {
          projectId,
          clientEmail,
          privateKey: formattedKey,
        };
        this.logger.log(
          `Firebase Admin initialized with clientEmail credentials for ${projectId}`,
        );
      }

      if (credentialObj) {
        this.app = initializeApp({
          credential: cert(credentialObj),
          projectId,
        });
        this.logger.log(
          `Firebase Admin SDK successfully initialized for project: ${projectId}`,
        );
      } else {
        this.isMockMode = true;
        this.logger.warn(
          '[FirebaseAdminService] No Firebase credentials found in environment. Running in mock mode (push notifications will be logged, not sent).',
        );
      }
    } catch (err: any) {
      this.isMockMode = true;
      this.logger.error(
        '[FirebaseAdminService] Initialization error (falling back to mock mode):',
        err?.message,
      );
    }
  }

  isReady(): boolean {
    return !this.isMockMode && this.app !== null;
  }

  /**
   * Sends a push notification to a single native FCM device token.
   */
  async sendToDevice(
    pushToken: string,
    payload: FcmNotificationPayload,
  ): Promise<FcmSendResult> {
    if (!pushToken || typeof pushToken !== 'string') {
      return { success: false, isInvalidToken: true, error: 'Invalid token' };
    }

    if (this.isMockMode || !this.app) {
      this.logger.debug(
        `[FCM Mock] Push to ${pushToken.substring(0, 10)}... | Title: "${payload.title}" | Body: "${payload.body}"`,
      );
      return { success: true, messageId: `mock-msg-${Date.now()}` };
    }

    try {
      const stringifiedData: Record<string, string> = {};
      if (payload.data) {
        for (const [key, value] of Object.entries(payload.data)) {
          stringifiedData[key] =
            typeof value === 'string' ? value : JSON.stringify(value);
        }
      }
      if (payload.dataOnly) {
        if (payload.title && !stringifiedData.title) stringifiedData.title = payload.title;
        if (payload.body && !stringifiedData.body) stringifiedData.body = payload.body;
        if (payload.channelId && !stringifiedData.channelId) stringifiedData.channelId = payload.channelId;
        if (payload.tag && !stringifiedData.tag) stringifiedData.tag = payload.tag;
        if (payload.sound && !stringifiedData.sound) stringifiedData.sound = payload.sound;
        if (payload.silent) stringifiedData.silent = 'true';
      }

      const message: Message = {
        token: pushToken,
        ...(payload.dataOnly
          ? {}
          : {
              notification: {
                title: payload.title,
                body: payload.body,
              },
            }),
        data: stringifiedData,
        android: buildAndroidConfig(payload),
      };

      const messageId = await getMessaging(this.app).send(message);
      this.logger.debug(
        `[FCM] Successfully sent messageId: ${messageId} to token ${pushToken.substring(0, 10)}...`,
      );
      return { success: true, messageId };
    } catch (error: any) {
      const errorCode = error?.code || error?.errorInfo?.code;
      const isInvalid =
        errorCode === 'messaging/registration-token-not-registered' ||
        errorCode === 'messaging/invalid-registration-token' ||
        errorCode === 'messaging/invalid-argument';

      if (isInvalid) {
        this.logger.warn(
          `[FCM] Device token is invalid or unregistered: ${pushToken.substring(0, 10)}...`,
        );
      } else {
        this.logger.error(
          `[FCM] Failed to send push message to token ${pushToken.substring(0, 10)}...:`,
          error?.message,
        );
      }

      return {
        success: false,
        isInvalidToken: isInvalid,
        error: error?.message || 'FCM send error',
      };
    }
  }

  /**
   * Sends a multicast push notification to multiple native FCM device tokens.
   */
  async sendToMultipleDevices(
    tokens: string[],
    payload: FcmNotificationPayload,
  ): Promise<FcmMulticastResult> {
    if (!tokens || tokens.length === 0) {
      return { successCount: 0, failureCount: 0, invalidTokens: [] };
    }

    if (this.isMockMode || !this.app) {
      this.logger.debug(
        `[FCM Mock Multicast] ${tokens.length} recipients | Title: "${payload.title}" | Body: "${payload.body}"`,
      );
      return {
        successCount: tokens.length,
        failureCount: 0,
        invalidTokens: [],
      };
    }

    const invalidTokens: string[] = [];
    let successCount = 0;
    let failureCount = 0;

    const stringifiedData: Record<string, string> = {};
    if (payload.data) {
      for (const [key, value] of Object.entries(payload.data)) {
        stringifiedData[key] =
          typeof value === 'string' ? value : JSON.stringify(value);
      }
    }
    if (payload.dataOnly) {
      if (payload.title && !stringifiedData.title) stringifiedData.title = payload.title;
      if (payload.body && !stringifiedData.body) stringifiedData.body = payload.body;
      if (payload.channelId && !stringifiedData.channelId) stringifiedData.channelId = payload.channelId;
      if (payload.tag && !stringifiedData.tag) stringifiedData.tag = payload.tag;
      if (payload.sound && !stringifiedData.sound) stringifiedData.sound = payload.sound;
      if (payload.silent) stringifiedData.silent = 'true';
    }

    // FCM multicast limit is 500 per batch
    const batchSize = 500;
    for (let i = 0; i < tokens.length; i += batchSize) {
      const batchTokens = tokens.slice(i, i + batchSize);

      const multicastMessage: MulticastMessage = {
        tokens: batchTokens,
        ...(payload.dataOnly
          ? {}
          : {
              notification: {
                title: payload.title,
                body: payload.body,
              },
            }),
        data: stringifiedData,
        android: buildAndroidConfig(payload),
      };

      let pendingTokens = [...batchTokens];
      let attempt = 0;
      const MAX_RETRIES = 2;
      const RETRYABLE_CODES = new Set([
        'messaging/server-unavailable',
        'messaging/internal-error',
        'messaging/quota-exceeded',
        'messaging/message-rate-exceeded',
      ]);

      while (pendingTokens.length > 0 && attempt <= MAX_RETRIES) {
        const retryTokens: string[] = [];
        try {
          const batchResponse = await getMessaging(this.app).sendEachForMulticast({
            ...multicastMessage,
            tokens: pendingTokens,
          });

          batchResponse.responses.forEach((resp: SendResponse, idx: number) => {
            const token = pendingTokens[idx];
            if (resp.success) {
              successCount += 1;
              return;
            }
            const errorCode = resp.error?.code || '';
            if (
              errorCode === 'messaging/registration-token-not-registered' ||
              errorCode === 'messaging/invalid-registration-token'
            ) {
              failureCount += 1;
              if (token) invalidTokens.push(token);
            } else if (RETRYABLE_CODES.has(errorCode) && attempt < MAX_RETRIES && token) {
              retryTokens.push(token);
            } else {
              failureCount += 1;
              this.logger.warn(
                `[FCM] Token send failed (${errorCode || 'unknown'}): ${resp.error?.message || 'no detail'}`,
              );
            }
          });
        } catch (batchErr: any) {
          if (attempt < MAX_RETRIES) {
            retryTokens.push(...pendingTokens);
          } else {
            this.logger.error('[FCM] Multicast batch failed:', batchErr?.message);
            failureCount += pendingTokens.length;
          }
        }

        pendingTokens = retryTokens;
        if (pendingTokens.length > 0) {
          attempt += 1;
          const backoffMs = 250 * Math.pow(2, attempt - 1) + Math.floor(Math.random() * 150);
          await new Promise((r) => setTimeout(r, backoffMs));
        }
      }
    }

    return {
      successCount,
      failureCount,
      invalidTokens,
    };
  }
}
