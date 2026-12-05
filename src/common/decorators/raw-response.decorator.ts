import { SetMetadata } from '@nestjs/common';

/**
 * Opt a route out of the global `{ success, data }` envelope. Used only where
 * a client contract requires the raw body (the business web). Every other
 * API keeps the existing envelope.
 */
export const RAW_RESPONSE_KEY = 'response:raw';
export const RawResponse = () => SetMetadata(RAW_RESPONSE_KEY, true);
