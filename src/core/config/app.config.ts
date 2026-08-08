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
    provider: process.env.SMS_PROVIDER || 'stpl',
    stplApiKey: process.env.STPL_API_KEY || process.env.SMARTPING_API_KEY,
    stplUsername: process.env.STPL_USERNAME || process.env.SMARTPING_USERNAME,
    stplSenderId: process.env.STPL_SENDER_ID || process.env.SMARTPING_SENDER_ID || 'MUBRYX',
    stplEntityId: process.env.STPL_ENTITY_ID || process.env.SMARTPING_ENTITY_ID || '1701176910804995763',
    stplTemplateId: process.env.STPL_TEMPLATE_ID || process.env.SMARTPING_TEMPLATE_ID || '1707176943243218249',
    stplApiUrl: process.env.STPL_API_URL || process.env.SMARTPING_API_URL || 'https://smartping.live/api/v1/sms/send',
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
