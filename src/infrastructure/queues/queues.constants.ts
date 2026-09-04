export const QUEUE_NAMES = {
  INVOICE: 'mubryx-invoice-queue',
  NOTIFICATIONS: 'mubryx-notifications-queue',
} as const;

export const JOB_NAMES = {
  GENERATE_INVOICE: 'generate-invoice',
  DISPATCH_NOTIFICATION: 'dispatch-notification',
} as const;
