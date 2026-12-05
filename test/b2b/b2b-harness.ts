/**
 * Real-server harness for B2B acceptance tests.
 *
 * Boots the BUILT server (`dist/main.js`) — the exact production bootstrap:
 * helmet, CORS (CORS_ORIGINS="*" like production), global prefix,
 * ValidationPipe, GlobalExceptionFilter, TransformInterceptor and the three
 * global guards — against a disposable PostgreSQL (B2B_TEST_DATABASE_URL) and
 * a private Redis instance. OTPs are read from the development SMS provider's
 * log line; nothing here touches production data or real SMS.
 */
import { ChildProcess, spawn } from 'child_process';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import * as jwt from 'jsonwebtoken';
import * as path from 'path';
import { PrismaClient } from '../../src/generated/prisma/client';
import { generateLoginId } from '../../src/modules/b2b/b2b-credentials.util';

export const BUSINESS_ORIGIN = 'https://business.mubryx.com';
export const PORT = Number(process.env.B2B_TEST_PORT || 3999);
export const BASE = `http://127.0.0.1:${PORT}/api/v1`;
export const JWT_SECRET =
  'b2b-test-access-secret-0123456789abcdef0123456789abcdef';

const DATABASE_URL =
  process.env.B2B_TEST_DATABASE_URL ||
  'postgresql://postgres:testpass@127.0.0.1:54329/mubryx_test';
const REDIS_PORT = Number(process.env.B2B_TEST_REDIS_PORT || 6391);

if (/neon\.tech|amazonaws|mubryx\.com/i.test(DATABASE_URL)) {
  throw new Error('Refusing to run B2B tests against a non-local database.');
}

let server: ChildProcess | null = null;
let redis: ChildProcess | null = null;
let output = '';
export let prisma: PrismaClient;

export async function startStack(): Promise<void> {
  const redisExe =
    process.env.B2B_TEST_REDIS_EXE || 'C:\\app\\redis-bin\\redis-server.exe';
  redis = spawn(
    redisExe,
    ['--port', String(REDIS_PORT), '--save', '', '--appendonly', 'no'],
    { stdio: 'ignore' },
  );

  const pool = new Pool({ connectionString: DATABASE_URL, max: 5 });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool) }) as any;

  server = spawn(
    process.execPath,
    [path.join(__dirname, '..', '..', 'dist', 'main.js')],
    {
      cwd: path.join(__dirname, '..', '..'),
      env: {
        ...process.env,
        NODE_ENV: 'development',
        PORT: String(PORT),
        DATABASE_URL,
        REDIS_URL: `redis://127.0.0.1:${REDIS_PORT}`,
        JWT_ACCESS_SECRET: JWT_SECRET,
        JWT_REFRESH_SECRET:
          'b2b-test-refresh-secret-0123456789abcdef0123456789',
        URL_SIGNING_SECRET: 'b2b-test-url-signing-secret-0123456789abcdef',
        B2B_TOKEN_SECRET: 'b2b-test-token-secret-0123456789abcdef0123456789',
        OTP_HASH_SECRET: 'b2b-test-otp-hash-secret',
        // Pin production cookie flags regardless of the developer's local .env.
        B2B_COOKIE_SECURE: 'true',
        CORS_ORIGINS: '*',
        B2B_WEB_ORIGINS: `${BUSINESS_ORIGIN},http://localhost:3000`,
        SMS_PROVIDER: 'mock',
        STORAGE_PROVIDER: 'mock',
        REVIEW_ACCOUNT_ENABLED: 'false',
        DISPATCH_REMINDERS: 'off',
        LOG_LEVEL: 'info',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  server.stdout!.on('data', (d) => (output += d.toString()));
  server.stderr!.on('data', (d) => (output += d.toString()));

  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${BASE}/health`);
      if (r.status < 500) return;
    } catch {
      /* not up yet */
    }
    await sleep(500);
  }
  throw new Error(`Server did not start:\n${output.slice(-4000)}`);
}

export async function stopStack(): Promise<void> {
  server?.kill();
  redis?.kill();
  await prisma?.$disconnect();
}

export function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

export function logMark(): number {
  return output.length;
}

/** Waits for the development SMS provider to log a code for `phone`. */
export async function otpFor(phone: string, since: number): Promise<string> {
  const re = new RegExp(`Sending OTP (\\d{6}) to \\+91${phone}`, 'g');
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const slice = output.slice(since);
    let m: RegExpExecArray | null;
    let last: string | null = null;
    while ((m = re.exec(slice))) last = m[1];
    if (last) return last;
    await sleep(100);
  }
  throw new Error(`No OTP logged for ${phone}`);
}

export interface Res {
  status: number;
  headers: Headers;
  json: any;
  setCookie: string | null;
}

export async function call(
  method: string,
  p: string,
  opts: {
    body?: any;
    cookie?: string | null;
    origin?: string | null;
    bearer?: string;
  } = {},
): Promise<Res> {
  const headers: Record<string, string> = {};
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  const origin = opts.origin === undefined ? BUSINESS_ORIGIN : opts.origin;
  if (origin) headers.Origin = origin;
  if (opts.cookie) headers.Cookie = opts.cookie;
  if (opts.bearer) headers.Authorization = `Bearer ${opts.bearer}`;
  const r = await fetch(`${BASE}${p}`, {
    method,
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await r.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return {
    status: r.status,
    headers: r.headers,
    json,
    setCookie: r.headers.get('set-cookie'),
  };
}

export function cookieFrom(setCookie: string | null): string {
  if (!setCookie) throw new Error('no Set-Cookie');
  return setCookie.split(';')[0];
}

let seq = 0;
export function uniq(prefix: string) {
  seq += 1;
  return `${prefix}${Date.now().toString(36)}${seq}`;
}

/** Random valid Indian mobile (starts 9). */
export function phone(): string {
  return `9${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`;
}

/** Platform admin (or any role) with a real session-bound access token. */
export async function makeUserToken(
  role: 'ADMIN' | 'TECHNICIAN',
): Promise<{ userId: string; token: string }> {
  const user = await prisma.user.create({
    data: {
      phone: phone(),
      name: `${role} tester`,
      role,
      roles: [role] as any,
      isActive: true,
    },
  });
  const session = await prisma.session.create({
    data: {
      userId: user.id,
      expiresAt: new Date(Date.now() + 3600_000),
      isActive: true,
    },
  });
  const token = jwt.sign(
    { sub: user.id, role, roles: [role], sessionId: session.id },
    JWT_SECRET,
    {
      expiresIn: '1h',
    },
  );
  return { userId: user.id, token };
}

export async function makeTechnician(
  mode: 'TASK_BASED' | 'JOB_BASED',
  pin = '380015',
) {
  const { userId, token } = await makeUserToken('TECHNICIAN');
  const profile = await prisma.technicianProfile.create({
    data: {
      userId,
      fullName: 'Dedicated Tech',
      onboardingStatus: 'APPROVED' as any,
      workforceMode: mode as any,
      pinCode: pin,
    },
  });
  return { technicianId: profile.id, userId, token };
}

export function onboardBody(overrides: Record<string, any> = {}) {
  const tag = uniq('org');
  return {
    idempotencyKey: `onb_${tag}`,
    displayName: `${tag} Hostel`,
    businessType: 'HOSTEL',
    // Same shape the console gets from /admin/b2b/credentials/suggest.
    loginId: generateLoginId('Test Org'),
    loginEmail: `${tag}@example.com`,
    password: 'Correct-Horse-9',
    branch: {
      name: 'Main Campus',
      addressLine: '12 Ring Road',
      city: 'Ahmedabad',
      state: 'Gujarat',
      pinCode: '380015',
      buildings: ['Block A'],
    },
    owner: {
      fullName: 'Owner Person',
      email: `owner.${tag}@example.com`,
      phone: phone(),
    },
    ...overrides,
  };
}
