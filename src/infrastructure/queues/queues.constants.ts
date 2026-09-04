export const QUEUE_NAMES = {
  INVOICE: 'mubryx-invoice-queue',
  NOTIFICATIONS: 'mubryx-notifications-queue',
  SEARCH_INDEXING: 'mubryx-search-indexing-queue',
} as const;

export const JOB_NAMES = {
  GENERATE_INVOICE: 'generate-invoice',
  DISPATCH_NOTIFICATION: 'dispatch-notification',
  INDEX_LOCATION: 'index-location',
} as const;
