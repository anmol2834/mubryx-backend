import { registerAs } from '@nestjs/config';

export default registerAs('app', () => ({
  env: process.env.NODE_ENV || 'development',
  port: parseInt(process.env.PORT || '3000', 10),
  database: {
    url: process.env.DATABASE_URL,
  },
  redis: {
    url: process.env.REDIS_URL,
  },
  jwt: {
    secret: process.env.JWT_SECRET,
    expiration: process.env.JWT_EXPIRATION,
    refreshSecret: process.env.JWT_REFRESH_SECRET,
    refreshExpiration: process.env.JWT_REFRESH_EXPIRATION,
  },
  sms: {
    provider: process.env.SMS_PROVIDER || 'mock',
    msg91AuthKey: process.env.MSG91_AUTH_KEY,
    msg91SenderId: process.env.MSG91_SENDER_ID,
    msg91TemplateId: process.env.MSG91_TEMPLATE_ID,
    smartpingApiKey: process.env.SMARTPING_API_KEY,
    smartpingUsername: process.env.SMARTPING_USERNAME,
    smartpingSenderId: process.env.SMARTPING_SENDER_ID,
    smartpingEntityId: process.env.SMARTPING_ENTITY_ID,
    smartpingTemplateId: process.env.SMARTPING_TEMPLATE_ID,
    smartpingApiUrl: process.env.SMARTPING_API_URL || 'https://smartping.live/api/v1/sms/send',
  },
  oauth: {
    googleClientId: process.env.GOOGLE_CLIENT_ID,
    googleClientSecret: process.env.GOOGLE_CLIENT_SECRET,
    appleClientId: process.env.APPLE_CLIENT_ID,
    appleTeamId: process.env.APPLE_TEAM_ID,
    appleKeyId: process.env.APPLE_KEY_ID,
    applePrivateKey: process.env.APPLE_PRIVATE_KEY,
  },
  corsOrigin: process.env.CORS_ORIGIN,
}));
