import * as Joi from 'joi';

export const envValidationSchema = Joi.object({
  NODE_ENV: Joi.string().valid('development', 'production', 'test').required(),
  PORT: Joi.number().default(3000),
  APP_NAME: Joi.string().default('Mubryx API'),
  API_PREFIX: Joi.string().default('api/v1'),

  DATABASE_URL: Joi.string().uri().required(),
  DIRECT_URL: Joi.string().uri().allow('').optional(),
  DATABASE_SSL_CA_PATH: Joi.string().allow('').optional(),
  PGSSLROOTCERT: Joi.string().allow('').optional(),
  PRISMA_AUTO_MIGRATE: Joi.string().valid('true', 'false', '').optional(),
  DATABASE_POOL_MAX: Joi.number().integer().min(1).max(200).empty('').optional(),
  DATABASE_IDLE_TIMEOUT_MS: Joi.number().integer().min(1000).empty('').optional(),
  DATABASE_KEEPALIVE_INTERVAL_MS: Joi.number().integer().min(0).empty('').optional(),

  REDIS_URL: Joi.alternatives()
    .try(Joi.string().uri(), Joi.string().valid('mock'))
    .required(),

  JWT_ACCESS_SECRET: Joi.string().min(32).required(),
  JWT_REFRESH_SECRET: Joi.string().min(32).required(),
  JWT_ACCESS_EXPIRES_IN: Joi.string().default('15m'),
  JWT_REFRESH_EXPIRES_IN: Joi.string().default('30d'),

  BCRYPT_ROUNDS: Joi.number().min(10).max(14).default(12),

  CORS_ORIGINS: Joi.string().required(),

  RATE_LIMIT_TTL: Joi.number().default(60000),
  RATE_LIMIT_MAX: Joi.number().default(100),

  STORAGE_PROVIDER: Joi.string()
    .valid('s3', 'wasabi', 'mock')
    .when('NODE_ENV', {
      is: 'production',
      then: Joi.valid('s3', 'wasabi').required(),
      otherwise: Joi.string().valid('s3', 'wasabi', 'mock').default('mock'),
    }),
  AWS_REGION: Joi.string().when('STORAGE_PROVIDER', {
    is: 's3',
    then: Joi.required(),
    otherwise: Joi.optional(),
  }),
  AWS_S3_BUCKET_NAME: Joi.string().when('STORAGE_PROVIDER', {
    is: 's3',
    then: Joi.required(),
    otherwise: Joi.optional(),
  }),
  AWS_ACCESS_KEY_ID: Joi.string().optional().allow(''),
  AWS_SECRET_ACCESS_KEY: Joi.string().optional().allow(''),
  AWS_SESSION_TOKEN: Joi.string().optional().allow(''),
  AWS_S3_ENDPOINT: Joi.string().optional().allow(''),
  AWS_S3_FORCE_PATH_STYLE: Joi.boolean().optional(),
  AWS_S3_HEALTHCHECK_KEY: Joi.string().optional().default('.health-check'),
  STORAGE_LEGACY_LOCAL_FALLBACK: Joi.boolean().optional().default(true),
  STORAGE_LEGACY_LOCAL_ROOTS: Joi.string().optional().allow(''),
  STORAGE_LEGACY_WASABI_FALLBACK: Joi.boolean().optional().default(false),
  WASABI_ENDPOINT: Joi.string().when('STORAGE_PROVIDER', {
    is: 'wasabi',
    then: Joi.required(),
    otherwise: Joi.optional(),
  }),
  WASABI_REGION: Joi.string().when('STORAGE_PROVIDER', {
    is: 'wasabi',
    then: Joi.required(),
    otherwise: Joi.optional(),
  }),
  WASABI_ACCESS_KEY: Joi.string().when('STORAGE_PROVIDER', {
    is: 'wasabi',
    then: Joi.required(),
    otherwise: Joi.optional(),
  }),
  WASABI_SECRET_KEY: Joi.string().when('STORAGE_PROVIDER', {
    is: 'wasabi',
    then: Joi.required(),
    otherwise: Joi.optional(),
  }),
  WASABI_BUCKET: Joi.string().when('STORAGE_PROVIDER', {
    is: 'wasabi',
    then: Joi.required(),
    otherwise: Joi.optional(),
  }),

  SMS_PROVIDER: Joi.string()
    .valid(
      'mock',
      'msg91',
      'twilio',
      'shreesms',
      'stpl',
      'smartping',
      '2factor',
      'twofactor',
      'failover',
      'enterprise',
    )
    .default('mock'),
  MSG91_AUTH_KEY: Joi.string().when('SMS_PROVIDER', {
    is: 'msg91',
    then: Joi.required(),
    otherwise: Joi.string().allow('').optional(),
  }),
  MSG91_TEMPLATE_ID: Joi.string().when('SMS_PROVIDER', {
    is: 'msg91',
    then: Joi.required(),
    otherwise: Joi.string().allow('').optional(),
  }),
  MSG91_TEMPLATE_ID_TECHNICIAN: Joi.string().allow('').optional(),
  MSG91_TEMPLATE_ID_ADMIN: Joi.string().allow('').optional(),
  MSG91_TEMPLATE_ID_B2B: Joi.string().allow('').optional(),
  SHREESMS_API_KEY: Joi.string().allow('').optional(),
  SHREESMS_SENDER_ID: Joi.string().allow('').optional(),
  SHREESMS_ENTITY_ID: Joi.string().allow('').optional(),
  SHREESMS_URL: Joi.string().allow('').optional(),
  SHREESMS_TEMPLATE_ID: Joi.string().allow('').optional(),
  SHREESMS_TEMPLATE_ID_TECHNICIAN: Joi.string().allow('').optional(),
  SHREESMS_TEMPLATE_ID_ADMIN: Joi.string().allow('').optional(),
  SHREESMS_TEMPLATE_ID_B2B: Joi.string().allow('').optional(),
  SHREESMS_MSG_TEXT: Joi.string().allow('').optional(),
  SHREESMS_MSG_TEXT_TECHNICIAN: Joi.string().allow('').optional(),
  SHREESMS_MSG_TEXT_ADMIN: Joi.string().allow('').optional(),
  SHREESMS_MSG_TEXT_B2B: Joi.string().allow('').optional(),
  SHREESMS_TYPE: Joi.string().allow('').optional(),

  RAZORPAY_KEY_ID: Joi.string().optional(),
  RAZORPAY_KEY_SECRET: Joi.string().optional(),

  FIREBASE_SERVICE_ACCOUNT_KEY: Joi.string().optional(),
  FIREBASE_SERVICE_ACCOUNT_PATH: Joi.string().optional(),
  FIREBASE_PROJECT_ID: Joi.string().optional().default('mubryx-alliance'),
  FIREBASE_CLIENT_EMAIL: Joi.string().optional(),
  FIREBASE_PRIVATE_KEY: Joi.string().optional(),

  CUSTOMER_APP_URL: Joi.string().optional(),
  TECHNICIAN_APP_URL: Joi.string().optional(),
  ADMIN_APP_URL: Joi.string().optional(),

  // Email / SMTP OTP delivery (optional until configured)
  SMTP_HOST: Joi.string().allow('').optional(),
  SMTP_PORT: Joi.number().integer().min(1).max(65535).empty('').optional(),
  SMTP_SECURE: Joi.string().valid('true', 'false', '').optional(),
  SMTP_USER: Joi.string().allow('').optional(),
  SMTP_PASS: Joi.string().allow('').optional(),
  SMTP_FROM: Joi.string().allow('').optional(),
  SMTP_FROM_NAME: Joi.string().allow('').optional(),
});
