/**
 * Regression through the real server: existing login flows and response
 * envelopes must be unchanged by the B2B identity layer.
 */
import {
  call,
  logMark,
  otpFor,
  phone,
  prisma,
  startStack,
  stopStack,
} from './b2b-harness';

jest.setTimeout(120_000);

beforeAll(async () => {
  await startStack();
});
afterAll(async () => {
  await stopStack();
});

const noOrigin = { origin: null as null };

it('consumer OTP login still creates a customer and returns the enveloped tokens', async () => {
  const p = phone();
  const mark = logMark();
  const send = await call('POST', '/auth/send-otp', {
    ...noOrigin,
    body: { phone: p },
  });
  expect(send.status).toBeLessThan(300);
  expect(send.json.success).toBe(true);
  const code = await otpFor(p, mark);
  const v = await call('POST', '/auth/verify-otp', {
    ...noOrigin,
    body: { phone: p, code },
  });
  expect(v.status).toBeLessThan(300);
  expect(v.json.success).toBe(true);
  expect(typeof v.json.data.accessToken).toBe('string');
  expect(
    await prisma.customerProfile.count({ where: { user: { phone: p } } }),
  ).toBe(1);
  // B2B tables untouched by retail sign-in.
  expect(await prisma.b2bMember.count({ where: { phone: p } })).toBe(0);
});

it('technician OTP login is unchanged', async () => {
  const p = phone();
  const mark = logMark();
  const send = await call('POST', '/technicians/auth/request-otp', {
    ...noOrigin,
    body: { phone: p },
  });
  expect(send.status).toBeLessThan(300);
  expect(send.json.success).toBe(true);
  const code = await otpFor(p, mark);
  const v = await call('POST', '/technicians/auth/verify-otp', {
    ...noOrigin,
    body: { phone: p, code },
  });
  expect(v.status).toBeLessThan(300);
  expect(v.json.success).toBe(true);
  expect(typeof v.json.data.accessToken).toBe('string');
});

it('platform admin OTP login is unchanged and a B2B cookie cannot stand in for it', async () => {
  const p = phone();
  await prisma.user.create({
    data: {
      phone: p,
      name: 'Ops Admin',
      role: 'ADMIN',
      roles: ['ADMIN'] as any,
      isActive: true,
    },
  });
  const mark = logMark();
  const send = await call('POST', '/admin/auth/request-otp', {
    ...noOrigin,
    body: { phone: p },
  });
  expect(send.status).toBeLessThan(300);
  const code = await otpFor(p, mark);
  const v = await call('POST', '/admin/auth/login', {
    ...noOrigin,
    body: { phone: p, code },
  });
  expect(v.status).toBeLessThan(300);
  expect(v.json.success).toBe(true);
  const token = v.json.data.accessToken ?? v.json.data.tokens?.accessToken;
  expect(typeof token).toBe('string');
  expect(
    (
      await call('GET', '/admin/b2b/organizations', {
        ...noOrigin,
        bearer: token,
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await call('GET', '/admin/b2b/organizations', {
        ...noOrigin,
        cookie: 'mbx_b2b_session=forged',
      })
    ).status,
  ).toBe(401);
});

it('D2C OTP endpoint still answers with the standard shapes', async () => {
  const r = await call('POST', '/d2c/auth/request-otp', {
    ...noOrigin,
    body: { phone: phone() },
  });
  expect(r.status).toBeLessThan(500);
  if (r.status < 300) expect(r.json.success).toBe(true);
  else expect(typeof r.json.message).toBe('string');
});

it('public health and error envelopes are unchanged', async () => {
  const h = await call('GET', '/health', noOrigin);
  expect(h.json.success).toBe(true);
  const nf = await call('GET', '/no-such-route-xyz', noOrigin);
  expect(nf.status).toBe(404);
  expect(nf.json).toHaveProperty('statusCode', 404);
});
