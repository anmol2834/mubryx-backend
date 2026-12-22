/** Tunables for B2B identity. Env overrides are read once in B2bConfig. */

export const B2B_SESSION_COOKIE = 'mbx_b2b_session';
export const B2B_AUDIENCE = 'mubryx-b2b';
export const B2B_LOGIN_PURPOSE = 'B2B_MEMBER_LOGIN';
export const B2B_OWNER_PASSWORD_CHANGE_PURPOSE = 'OWNER_PASSWORD_CHANGE';

/** Stage one (credential → member picker). */
export const STAGE_ONE_TTL_SECONDS = 10 * 60;

/** OTP generation lifetime and limits. The UI shows a 45 s resend timer. */
export const OTP_TTL_SECONDS = 5 * 60;
export const OTP_LENGTH = 6;
export const OTP_RESEND_COOLDOWN_SECONDS = 45;
export const OTP_MAX_ATTEMPTS_PER_CODE = 5;
export const OTP_MAX_SENDS_PER_CHALLENGE = 5;
export const OTP_MAX_SENDS_PER_DESTINATION_PER_HOUR = 8;
export const OTP_MAX_SENDS_PER_ORG_PER_HOUR = 200;
export const OTP_MAX_SENDS_PER_IP_PER_HOUR = 30;

/** Owner password-change throttles & OTP limits (Settings page). */
export const OWNER_PW_CHANGE_MAX_PER_HOUR = 10;
export const OWNER_PW_OTP_MAX_PER_HOUR = 6;
export const OWNER_PW_OTP_MAX_PER_IP_PER_HOUR = 20;
export const OWNER_PW_OTP_TTL_SECONDS = 5 * 60;
export const OWNER_PW_OTP_RESEND_COOLDOWN_SECONDS = 45;

/** Credential stage throttles (checked before password verification). */
export const LOGIN_MAX_PER_IP_PER_10_MIN = 30;
export const LOGIN_MAX_PER_LOGIN_ID_PER_15_MIN = 10;
export const ACTIVATE_MAX_PER_IP_PER_HOUR = 20;

/** Session lifetimes (OWASP: idle + absolute timeouts, server-side logout). */
export const SESSION_IDLE_SECONDS = 30 * 60;
export const SESSION_ABSOLUTE_SECONDS = 12 * 60 * 60;
/** Avoid a write per request: refresh lastSeen/idle at most this often. */
export const SESSION_TOUCH_INTERVAL_SECONDS = 60;

export const ACTIVATION_TTL_SECONDS = 7 * 24 * 60 * 60;

export const B2B_POLICY_VERSION = 'B2B-2026.12';
