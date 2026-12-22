export default () => ({
  app: {
    env: process.env['NODE_ENV'] as string,
    port: parseInt(process.env['PORT'] ?? '3000', 10),
    name: process.env['APP_NAME'] ?? 'Mubryx API',
    prefix: process.env['API_PREFIX'] ?? 'api/v1',
    isDevelopment: process.env['NODE_ENV'] === 'development',
    isProduction: process.env['NODE_ENV'] === 'production',
    isTest: process.env['NODE_ENV'] === 'test',
  },
  database: {
    url: process.env['DATABASE_URL'] as string,
  },
  redis: {
    url: process.env['REDIS_URL'] as string,
  },
  jwt: {
    accessSecret: process.env['JWT_ACCESS_SECRET'] as string,
    refreshSecret: process.env['JWT_REFRESH_SECRET'] as string,
    accessExpiresIn: process.env['JWT_ACCESS_EXPIRES_IN'] ?? '15m',
    refreshExpiresIn: process.env['JWT_REFRESH_EXPIRES_IN'] ?? '30d',
  },
  security: {
    bcryptRounds: parseInt(process.env['BCRYPT_ROUNDS'] ?? '12', 10),
    corsOrigins: (process.env['CORS_ORIGINS'] ?? '')
      .split(',')
      .map((o) => o.trim())
      .filter(Boolean),
  },
  rateLimit: {
    ttl: parseInt(process.env['RATE_LIMIT_TTL'] ?? '60000', 10),
    max: parseInt(process.env['RATE_LIMIT_MAX'] ?? '100', 10),
  },
  storage: {
    provider: process.env['STORAGE_PROVIDER'] ?? 'mock',
    s3: {
      region: process.env['AWS_REGION'],
      bucket: process.env['AWS_S3_BUCKET_NAME'],
      endpoint: process.env['AWS_S3_ENDPOINT'],
      forcePathStyle: process.env['AWS_S3_FORCE_PATH_STYLE'] === 'true',
      healthcheckKey: process.env['AWS_S3_HEALTHCHECK_KEY'] || '.health-check',
    },
    legacy: {
      localFallback: process.env['STORAGE_LEGACY_LOCAL_FALLBACK'] !== 'false',
      localUploadRoots: process.env['STORAGE_LEGACY_LOCAL_ROOTS'] || '',
      wasabiFallback: process.env['STORAGE_LEGACY_WASABI_FALLBACK'] === 'true',
    },
    wasabi: {
      endpoint: process.env['WASABI_ENDPOINT'],
      region: process.env['WASABI_REGION'],
      accessKey: process.env['WASABI_ACCESS_KEY'],
      secretKey: process.env['WASABI_SECRET_KEY'],
      bucket: process.env['WASABI_BUCKET'],
    },
  },
  sms: {
    provider: process.env['SMS_PROVIDER'] ?? 'mock',
  },
  mail: {
    host: (process.env['SMTP_HOST'] ?? '').trim(),
    port: process.env['SMTP_PORT']
      ? parseInt(process.env['SMTP_PORT'], 10)
      : undefined,
    secure: process.env['SMTP_SECURE']
      ? process.env['SMTP_SECURE'].trim().toLowerCase() === 'true'
      : undefined,
    user: (process.env['SMTP_USER'] ?? '').trim(),
    pass: (process.env['SMTP_PASS'] ?? '').trim(),
    from: (process.env['SMTP_FROM'] ?? '').trim(),
    fromName: (process.env['SMTP_FROM_NAME'] ?? '').trim() || 'Mubryx',
  },
  firebase: {
    serviceAccountKey: process.env['FIREBASE_SERVICE_ACCOUNT_KEY'],
    serviceAccountPath:
      process.env['FIREBASE_SERVICE_ACCOUNT_PATH'] ||
      process.env['GOOGLE_APPLICATION_CREDENTIALS'],
    projectId: process.env['FIREBASE_PROJECT_ID'] || 'mubryx-alliance',
    clientEmail: process.env['FIREBASE_CLIENT_EMAIL'],
    privateKey: process.env['FIREBASE_PRIVATE_KEY'],
  },
  urls: {
    customerApp: process.env['CUSTOMER_APP_URL'],
    technicianApp: process.env['TECHNICIAN_APP_URL'],
    adminApp: process.env['ADMIN_APP_URL'],
    businessApp:
      process.env['B2B_PORTAL_URL'] ||
      process.env['BUSINESS_APP_URL'] ||
      'https://business.mubryx.com',
  },
});
