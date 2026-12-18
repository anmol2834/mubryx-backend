import dns from 'dns';
import net from 'net';

const CLOUD_DNS_SERVERS = ['8.8.8.8', '1.1.1.1', '8.8.4.4'];
const CACHE_TTL_MS = 60_000;
const RESOLVE_TIMEOUT_MS = 4_000;
const INSTALLED_SYMBOL = Symbol.for('mubryx.cloudDnsInstalled');

interface CachedResolution {
  addresses: string[];
  expiresAt: number;
}

const resolutionCache = new Map<string, CachedResolution>();

export function isPrivateOrVpcHost(hostname: string): boolean {
  if (!hostname) return true;
  if (net.isIP(hostname) !== 0) return true;
  const lower = hostname.toLowerCase();
  return (
    lower === 'localhost' ||
    lower.endsWith('.local') ||
    lower.endsWith('.internal') ||
    lower.endsWith('.rds.amazonaws.com') ||
    /^127\./.test(lower) ||
    /^10\./.test(lower) ||
    /^192\.168\./.test(lower) ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(lower)
  );
}

/**
 * Resolves a public hostname to IPv4 addresses via public resolvers so ISP DNS
 * refusals (RCODE_REFUSED) on Windows hotspots do not break cloud DB/API calls.
 * Always skips private/VPC/RDS split-horizon hostnames so OS/VPC DNS is authoritative.
 */
export async function resolveCloudIpv4(hostname: string): Promise<string[]> {
  if (isPrivateOrVpcHost(hostname)) {
    return [];
  }

  const now = Date.now();
  const cached = resolutionCache.get(hostname);
  if (cached && cached.expiresAt > now) {
    return cached.addresses;
  }

  const resolver = new dns.promises.Resolver();
  resolver.setServers(CLOUD_DNS_SERVERS);

  const addresses = await Promise.race<string[]>([
    resolver.resolve4(hostname),
    new Promise<string[]>((_, reject) =>
      setTimeout(
        () => reject(new Error(`DNS timeout for ${hostname}`)),
        RESOLVE_TIMEOUT_MS,
      ),
    ),
  ]);

  if (addresses.length > 0) {
    resolutionCache.set(hostname, {
      addresses,
      expiresAt: now + CACHE_TTL_MS,
    });
  }
  return addresses;
}

type LookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | dns.LookupAddress[],
  family?: number,
) => void;

/**
 * Idempotently patches Node's `dns.lookup` once per process so `pg`, Firebase,
 * and AWS S3 clients resolve cloud endpoints reliably across mobile/ISP DNS.
 * On EC2/Linux and for private/RDS hosts, OS/VPC DNS always runs first.
 */
export function installCloudDnsFallback(): void {
  const dnsRecord = dns as unknown as Record<symbol, boolean | undefined>;
  if (dnsRecord[INSTALLED_SYMBOL]) return;

  try {
    const originalLookup = dns.lookup.bind(dns) as (
      hostname: string,
      options: dns.LookupOptions,
      callback: LookupCallback,
    ) => void;
    dnsRecord[INSTALLED_SYMBOL] = true;

    const patchedLookup = (
      hostname: string,
      optionsOrCallback: dns.LookupOptions | LookupCallback | number,
      maybeCallback?: LookupCallback,
    ): void => {
      let options: dns.LookupOptions;
      let callback: LookupCallback;

      if (typeof optionsOrCallback === 'function') {
        options = {};
        callback = optionsOrCallback;
      } else if (typeof optionsOrCallback === 'number') {
        options = { family: optionsOrCallback };
        callback = maybeCallback ?? (() => undefined);
      } else {
        options = optionsOrCallback ?? {};
        callback = maybeCallback ?? (() => undefined);
      }

      if (isPrivateOrVpcHost(hostname)) {
        originalLookup(hostname, options, callback);
        return;
      }

      // On Linux/EC2, VPC/OS DNS is primary so split-horizon records always resolve privately first.
      if (process.platform !== 'win32') {
        originalLookup(hostname, options, (err, address, family) => {
          if (!err) {
            callback(null, address as any, family);
            return;
          }
          resolveCloudIpv4(hostname)
            .then((addresses) => {
              if (addresses.length > 0) {
                if (options.all) {
                  callback(
                    null,
                    addresses.map((addr) => ({ address: addr, family: 4 })),
                  );
                  return;
                }
                callback(null, addresses[0], 4);
                return;
              }
              callback(err, address as any, family);
            })
            .catch(() => callback(err, address as any, family));
        });
        return;
      }

      resolveCloudIpv4(hostname)
        .then((addresses) => {
          if (addresses.length > 0) {
            if (options.all) {
              callback(
                null,
                addresses.map((address) => ({ address, family: 4 })),
              );
              return;
            }
            callback(null, addresses[0], 4);
            return;
          }
          originalLookup(hostname, options, callback);
        })
        .catch(() => originalLookup(hostname, options, callback));
    };

    Object.assign(dns, { lookup: patchedLookup });
  } catch {
    // Graceful no-op if the runtime freezes `dns.lookup`.
  }
}
