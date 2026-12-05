/**
 * Measurement (not a pass/fail gate): stage-one login, OTP verification and
 * roster read at representative roster sizes, through the real server.
 * SQL statement counts come from PostgreSQL's own statement log.
 * Run: B2B_PERF=1 npx jest --config ./test/jest-e2e.json -i test/b2b/perf
 */
import { execSync } from 'child_process';
import {
  call,
  logMark,
  makeUserToken,
  onboardBody,
  otpFor,
  phone,
  prisma,
  startStack,
  stopStack,
} from './b2b-harness';

const RUN = process.env.B2B_PERF === '1';
const d = RUN ? describe : describe.skip;
jest.setTimeout(600_000);

/** Counts statements PostgreSQL logged inside [from, to] (its own UTC timestamps). */
function statementsBetween(from: number, to: number): number {
  const out = execSync(`docker logs mbx-b2b-testdb 2>&1`, {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  });
  let n = 0;
  for (const line of out.split('\n')) {
    if (
      !/LOG:\s+(statement|execute)/.test(line) ||
      /ALTER SYSTEM|pg_reload_conf/.test(line)
    )
      continue;
    const ts = Date.parse(line.slice(0, 23).replace(' ', 'T') + 'Z');
    if (ts >= from && ts <= to) n += 1;
  }
  return n;
}

async function measure<T>(
  fn: () => Promise<T>,
): Promise<{ ms: number; statements: number; value: T }> {
  await new Promise((r) => setTimeout(r, 400)); // let the async session touch etc. settle
  const from = Date.now() - 5;
  const t = performance.now();
  const value = await fn();
  const ms = performance.now() - t;
  const to = Date.now() + 5;
  await new Promise((r) => setTimeout(r, 300));
  return { ms, statements: statementsBetween(from, to), value };
}

d('B2B performance', () => {
  beforeAll(async () => {
    execSync(
      `docker exec mbx-b2b-testdb psql -U postgres -qc "ALTER SYSTEM SET log_statement='all'" -c "SELECT pg_reload_conf()"`,
    );
    await startStack();
  });
  afterAll(async () => {
    execSync(
      `docker exec mbx-b2b-testdb psql -U postgres -qc "ALTER SYSTEM RESET log_statement" -c "SELECT pg_reload_conf()"`,
    );
    await stopStack();
  });

  it('measures login / verify / roster at 10, 100, 500 members', async () => {
    const admin = await makeUserToken('ADMIN');
    const rows: any[] = [];
    for (const size of [10, 100, 500]) {
      const body = onboardBody();
      const ob = await call('POST', '/admin/b2b/organizations', {
        body,
        bearer: admin.token,
        origin: null,
      });
      const orgId = ob.json.data.organization.id;
      const branch = await prisma.b2bBranch.findFirstOrThrow({
        where: { organizationId: orgId },
      });
      const extra = Array.from({ length: size - 1 }, (_, i) => ({
        organizationId: orgId,
        fullName: `Member ${i}`,
        email: `m${i}.${orgId}@x.com`,
        emailNormalized: `m${i}.${orgId}@x.com`,
        phone: phone(),
        roles: ['MEMBER'] as any,
      }));
      await prisma.b2bMember.createMany({ data: extra });
      const ids = await prisma.b2bMember.findMany({
        where: { organizationId: orgId, roles: { has: 'MEMBER' as any } },
        select: { id: true },
      });
      await prisma.b2bMemberBranch.createMany({
        data: ids.map((m) => ({
          memberId: m.id,
          branchId: branch.id,
          organizationId: orgId,
        })),
        skipDuplicates: true,
      });

      // Warm-up (JIT, pool) — not measured.
      await call('POST', '/b2b/auth/login', {
        body: {
          mode: 'USER_ID',
          identifier: body.loginId,
          password: body.password,
        },
      });

      const login = await measure(() =>
        call('POST', '/b2b/auth/login', {
          body: {
            mode: 'USER_ID',
            identifier: body.loginId,
            password: body.password,
          },
        }),
      );
      expect(login.value.status).toBe(200);
      expect(login.value.json.members).toHaveLength(size);
      const owner = login.value.json.members.find((m: any) =>
        m.roles.includes('ADMIN'),
      );
      const mark = logMark();
      const ch = await measure(() =>
        call('POST', '/b2b/auth/member-challenge', {
          body: {
            challengeToken: login.value.json.challengeToken,
            memberId: owner.id,
          },
        }),
      );
      const otp = await otpFor(body.owner.phone, mark);
      const verify = await measure(() =>
        call('POST', '/b2b/auth/verify', {
          body: {
            challengeToken: login.value.json.challengeToken,
            memberId: owner.id,
            otp,
          },
        }),
      );
      expect(verify.value.status).toBe(200);
      const cookie = verify.value.setCookie!.split(';')[0];
      const roster = await measure(() =>
        call('GET', '/b2b/admin/members', { cookie }),
      );
      expect(roster.value.json).toHaveLength(size);
      const rosterWarm: number[] = [];
      for (let i = 0; i < 10; i++) {
        const t = performance.now();
        await call('GET', '/b2b/admin/members', { cookie });
        rosterWarm.push(performance.now() - t);
      }
      rosterWarm.sort((a, b) => a - b);
      rows.push({
        members: size,
        loginMs: Math.round(login.ms),
        loginSql: login.statements,
        otpRequestMs: Math.round(ch.ms),
        otpRequestSql: ch.statements,
        verifyMs: Math.round(verify.ms),
        verifySql: verify.statements,
        rosterMs: Math.round(roster.ms),
        rosterSql: roster.statements,
        rosterP50Ms: Math.round(rosterWarm[4]),
        rosterP90Ms: Math.round(rosterWarm[8]),
        loginBytes: JSON.stringify(login.value.json).length,
      });
    }
    // eslint-disable-next-line no-console
    console.log('B2B_PERF_RESULTS ' + JSON.stringify(rows));
  });
});
