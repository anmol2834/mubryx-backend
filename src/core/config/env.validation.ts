import * as Joi from 'joi';

export const envValidationSchema = Joi.object({
  NODE_ENV: Joi.string()
    .valid('development', 'production', 'test', 'provision')
    .default('development'),
  PORT: Joi.number().default(3000),
  DATABASE_URL: Joi.string().required(),
  REDIS_URL: Joi.string().required(),
  JWT_SECRET: Joi.string().required(),
  JWT_EXPIRATION: Joi.string().default('15m'),
  JWT_REFRESH_SECRET: Joi.string().required(),
  JWT_REFRESH_EXPIRATION: Joi.string().default('7d'),
  SMS_PROVIDER: Joi.string().default('stpl'),
  STPL_API_KEY: Joi.string().optional().allow(''),
  STPL_USERNAME: Joi.string().optional().allow(''),
  STPL_SENDER_ID: Joi.string().optional().allow(''),
  STPL_ENTITY_ID: Joi.string().optional().allow(''),
  STPL_TEMPLATE_ID: Joi.string().optional().allow(''),
  STPL_API_URL: Joi.string().optional().allow(''),
  SMARTPING_API_KEY: Joi.string().optional().allow(''),
  SMARTPING_USERNAME: Joi.string().optional().allow(''),
  SMARTPING_SENDER_ID: Joi.string().optional().allow(''),
  SMARTPING_ENTITY_ID: Joi.string().optional().allow(''),
  SMARTPING_TEMPLATE_ID: Joi.string().optional().allow(''),
  SMARTPING_API_URL: Joi.string().optional().allow(''),
  GOOGLE_CLIENT_ID: Joi.string().optional().allow(''),
  GOOGLE_CLIENT_SECRET: Joi.string().optional().allow(''),
  APPLE_CLIENT_ID: Joi.string().optional().allow(''),
  APPLE_TEAM_ID: Joi.string().optional().allow(''),
  APPLE_KEY_ID: Joi.string().optional().allow(''),
  APPLE_PRIVATE_KEY: Joi.string().optional().allow(''),
  CORS_ORIGIN: Joi.string().default('*'),
});
