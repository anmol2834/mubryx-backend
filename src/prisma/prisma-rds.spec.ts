import fs from 'fs';
import { isPrivateOrVpcHost, resolveCloudIpv4 } from './cloud-dns';
import {
  normalizePgConnectionString,
  resolvePgSslOptions,
} from './prisma-tls';

describe('Prisma Cloud DNS & RDS TLS Configuration', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('bypasses public DNS fallback for AWS RDS and VPC internal hostnames', async () => {
    expect(
      isPrivateOrVpcHost(
        'database-2.cluster-cfaekauaagxx.ap-south-1.rds.amazonaws.com',
      ),
    ).toBe(true);
    expect(isPrivateOrVpcHost('172.31.28.248')).toBe(true);
    expect(isPrivateOrVpcHost('127.0.0.1')).toBe(true);
    expect(isPrivateOrVpcHost('ep-rapid-mouse.neon.tech')).toBe(false);

    await expect(
      resolveCloudIpv4(
        'database-2.cluster-cfaekauaagxx.ap-south-1.rds.amazonaws.com',
      ),
    ).resolves.toEqual([]);
  });

  it('configures verified CA TLS for RDS when CA bundle file exists', () => {
    jest
      .spyOn(fs, 'existsSync')
      .mockImplementation((p) => String(p).includes('global-bundle.pem'));
    jest
      .spyOn(fs, 'readFileSync')
      .mockReturnValue('-----BEGIN CERTIFICATE-----\nMOCK\n-----END CERTIFICATE-----');

    const ssl = resolvePgSslOptions(
      'postgresql://mubryx_app:pw@database-2.cluster-cfaekauaagxx.ap-south-1.rds.amazonaws.com:5432/mubryx?sslmode=verify-full',
    );

    expect(ssl).toEqual(
      expect.objectContaining({
        rejectUnauthorized: true,
        ca: expect.stringContaining('BEGIN CERTIFICATE'),
      }),
    );
  });

  it('supports verify-ca for local SSH tunnel loopback connections', () => {
    process.env.DATABASE_SSL_CA_PATH = '/tmp/global-bundle.pem';
    jest
      .spyOn(fs, 'existsSync')
      .mockImplementation((p) => String(p) === '/tmp/global-bundle.pem');
    jest
      .spyOn(fs, 'readFileSync')
      .mockReturnValue('-----BEGIN CERTIFICATE-----\nMOCK\n-----END CERTIFICATE-----');

    const ssl = resolvePgSslOptions(
      'postgresql://postgres:pw@127.0.0.1:15432/mubryx?sslmode=verify-ca',
    ) as any;

    expect(ssl.rejectUnauthorized).toBe(true);
    expect(typeof ssl.checkServerIdentity).toBe('function');
    delete process.env.DATABASE_SSL_CA_PATH;
  });

  it('strips sslmode from connectionString so pg Pool keeps explicit custom CA ssl options', () => {
    expect(
      normalizePgConnectionString(
        'postgresql://user:pw@database-2.cluster-cfaekauaagxx.ap-south-1.rds.amazonaws.com:5432/mubryx?sslmode=verify-full',
      ),
    ).toBe(
      'postgresql://user:pw@database-2.cluster-cfaekauaagxx.ap-south-1.rds.amazonaws.com:5432/mubryx',
    );
  });
});
