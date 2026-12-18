import dns from 'node:dns/promises';
import type { LookupAddress } from 'node:dns';
import https from 'node:https';
import net from 'node:net';

export type DnsLookupFn = (
  hostname: string,
  options: { all: true; verbatim: true }
) => Promise<LookupAddress[]>;

export interface ValidatedByopEndpoint {
  endpoint: string;
  hostname: string;
  resolvedAddress: string;
  resolvedFamily: 4 | 6;
}

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata.google.internal',
  'metadata',
]);

const BLOCKED_HOSTNAME_SUFFIXES = [
  '.localhost',
  '.local',
  '.internal',
  '.home.arpa',
];

function stripBracketsAndZone(raw: string): string {
  let clean = raw.trim().toLowerCase();
  if (clean.startsWith('[') && clean.endsWith(']')) {
    clean = clean.slice(1, -1);
  }
  const zoneIdx = clean.indexOf('%');
  if (zoneIdx !== -1) {
    clean = clean.slice(0, zoneIdx);
  }
  return clean;
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  if (net.isIPv4(ip) === false) return null;
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return [parts[0], parts[1], parts[2], parts[3]];
}

function isPrivateOrReservedIpv4Octets(a: number, b: number, c: number, _d: number): boolean {
  if (a === 0) return true; // 0.0.0.0/8 (unspecified)
  if (a === 10) return true; // 10.0.0.0/8 (RFC 1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC 1918)
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 (IETF protocol)
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC 1918)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmarking)
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 (TEST-NET-3)
  if (a >= 224) return true; // 224.0.0.0/4 (multicast) & 240.0.0.0/4 (reserved/broadcast)
  return false;
}

function parseIpv6Groups(ip: string): number[] | null {
  if (net.isIPv6(ip) === false) return null;

  // Handle dotted-quad IPv4 suffix (e.g. ::ffff:127.0.0.1)
  let normalized = ip;
  const lastColon = normalized.lastIndexOf(':');
  if (lastColon !== -1 && normalized.slice(lastColon + 1).includes('.')) {
    const ipv4Part = normalized.slice(lastColon + 1);
    const octets = parseIpv4Octets(ipv4Part);
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    normalized = `${normalized.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const halves = normalized.split('::');
  if (halves.length > 2) return null;

  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : [];

  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 0) return null;

  const groups = [
    ...left.map((h) => parseInt(h, 16)),
    ...Array<number>(Math.max(0, missing)).fill(0),
    ...right.map((h) => parseInt(h, 16)),
  ];

  if (groups.length !== 8 || groups.some((g) => Number.isNaN(g) || g < 0 || g > 0xffff)) {
    return null;
  }
  return groups;
}

/**
 * Returns true if the given IPv4 or IPv6 address is non-public (loopback, private,
 * link-local, metadata, CGNAT, multicast, reserved) or unparseable (fail-closed).
 */
export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = stripBracketsAndZone(rawIp);
  const ipVersion = net.isIP(ip);
  if (ipVersion === 4) {
    const octets = parseIpv4Octets(ip);
    if (!octets) return true;
    return isPrivateOrReservedIpv4Octets(octets[0], octets[1], octets[2], octets[3]);
  }
  if (ipVersion === 6) {
    const g = parseIpv6Groups(ip);
    if (!g) return true;

    // ::/128 (unspecified) and ::1/128 (loopback) and ::/96 (deprecated IPv4-compatible)
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
      return true;
    }

    // ::ffff:0:0/96 (IPv4-mapped IPv6) -> validate embedded IPv4
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
      const a = (g[6] >> 8) & 0xff;
      const b = g[6] & 0xff;
      const c = (g[7] >> 8) & 0xff;
      const d = g[7] & 0xff;
      return isPrivateOrReservedIpv4Octets(a, b, c, d);
    }

    // 64:ff9b::/96 (NAT64 well-known prefix) -> validate embedded IPv4
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
      const a = (g[6] >> 8) & 0xff;
      const b = g[6] & 0xff;
      const c = (g[7] >> 8) & 0xff;
      const d = g[7] & 0xff;
      return isPrivateOrReservedIpv4Octets(a, b, c, d);
    }

    // 64:ff9b:1::/48 (NAT64 local-use)
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0x0001) return true;
    // 100::/64 (discard-only)
    if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true;
    // 2001:0000::/32 (Teredo)
    if (g[0] === 0x2001 && g[1] === 0x0000) return true;
    // 2001:0db8::/32 (documentation)
    if (g[0] === 0x2001 && g[1] === 0x0db8) return true;
    // 2002::/16 (6to4 - can embed arbitrary IPv4)
    if (g[0] === 0x2002) return true;
    // fc00::/7 (unique local)
    if ((g[0] & 0xfe00) === 0xfc00) return true;
    // fe80::/10 (link-local)
    if ((g[0] & 0xffc0) === 0xfe80) return true;
    // fec0::/10 (deprecated site-local)
    if ((g[0] & 0xffc0) === 0xfec0) return true;
    // ff00::/8 (multicast)
    if ((g[0] & 0xff00) === 0xff00) return true;

    return false;
  }

  return true;
}

const defaultDnsLookup: DnsLookupFn = (hostname, options) => dns.lookup(hostname, options);

/**
 * Validates a Custom BYOP HTTPS endpoint against SSRF:
 * - Requires HTTPS without embedded credentials
 * - Rejects private/local hostnames and IP literals
 * - Resolves DNS and verifies every A/AAAA record is a public unicast IP
 * - Returns the validated resolved IP so outbound requests can pin it against DNS rebinding
 */
export async function validateCustomByopEndpoint(
  rawUrl: string,
  lookupFn: DnsLookupFn = defaultDnsLookup
): Promise<ValidatedByopEndpoint> {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error('Enter your Custom BYOP Base URL (HTTPS) in AI Engine Settings.');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Custom BYOP URL must be a valid HTTPS URL.');
  }

  if (parsed.protocol !== 'https:') {
    throw new Error('Custom BYOP endpoint must use HTTPS.');
  }

  if (parsed.username || parsed.password) {
    throw new Error('Custom BYOP URL must not contain embedded credentials.');
  }

  const rawHost = stripBracketsAndZone(parsed.hostname).replace(/\.+$/, '');
  if (!rawHost) {
    throw new Error('Custom BYOP URL must include a valid hostname.');
  }

  if (
    BLOCKED_HOSTNAMES.has(rawHost) ||
    BLOCKED_HOSTNAME_SUFFIXES.some((suffix) => rawHost.endsWith(suffix))
  ) {
    throw new Error('Private/local network addresses are blocked for security.');
  }

  let resolvedAddress: string;
  let resolvedFamily: 4 | 6;

  const ipVersion = net.isIP(rawHost);
  if (ipVersion === 4 || ipVersion === 6) {
    if (isPrivateOrReservedIp(rawHost)) {
      throw new Error('Private/local network addresses are blocked for security.');
    }
    resolvedAddress = rawHost;
    resolvedFamily = ipVersion;
  } else {
    let records: LookupAddress[];
    try {
      records = await lookupFn(rawHost, { all: true, verbatim: true });
    } catch {
      throw new Error('Custom BYOP hostname could not be resolved.');
    }

    if (!Array.isArray(records) || records.length === 0) {
      throw new Error('Custom BYOP hostname did not resolve to any IP address.');
    }

    for (const record of records) {
      if (!record?.address || isPrivateOrReservedIp(record.address)) {
        throw new Error('Custom BYOP endpoint resolves to a blocked private or reserved IP address.');
      }
    }

    const first = records[0];
    resolvedAddress = first.address;
    resolvedFamily = first.family === 6 ? 6 : 4;
  }

  const normalizedPath = parsed.pathname.replace(/\/+$/, '');
  const endpoint = normalizedPath.endsWith('/chat/completions')
    ? `${parsed.origin}${normalizedPath}`
    : `${parsed.origin}${normalizedPath}/chat/completions`;

  return {
    endpoint,
    hostname: rawHost,
    resolvedAddress,
    resolvedFamily,
  };
}

export interface HttpsPostResponse {
  status: number;
  ok: boolean;
  bodyText: string;
}

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

export function buildPinnedHttpsTlsTarget(parsed: URL): {
  hostname: string;
  servername: string | undefined;
} {
  const bareHost = stripBracketsAndZone(parsed.hostname);
  const isIpLiteral = net.isIP(bareHost) !== 0;
  return {
    hostname: bareHost,
    servername: isIpLiteral ? undefined : bareHost,
  };
}

/**
 * Sends an HTTPS JSON POST pinned to a pre-validated IP address (preventing DNS rebinding)
 * and explicitly rejects HTTP redirects (3xx).
 */
export function postJsonPinnedHttps(params: {
  url: string;
  resolvedAddress: string;
  resolvedFamily: 4 | 6;
  headers: Record<string, string>;
  body: string;
  signal?: AbortSignal;
}): Promise<HttpsPostResponse> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(params.url);
    const port = parsed.port ? Number(parsed.port) : 443;
    const tlsTarget = buildPinnedHttpsTlsTarget(parsed);

    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    const req = https.request(
      {
        protocol: 'https:',
        hostname: tlsTarget.hostname,
        port,
        path: `${parsed.pathname}${parsed.search}`,
        method: 'POST',
        servername: tlsTarget.servername,
        signal: params.signal,
        headers: {
          ...params.headers,
          Host: parsed.host,
          'Content-Length': Buffer.byteLength(params.body, 'utf8'),
        },
        lookup: (_hostname, options, callback) => {
          if (typeof options === 'object' && options !== null && options.all) {
            callback(null, [
              { address: params.resolvedAddress, family: params.resolvedFamily },
            ]);
          } else {
            callback(null, params.resolvedAddress, params.resolvedFamily);
          }
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.destroy();
          req.destroy();
          fail(new Error('Redirects are not allowed for external AI endpoints.'));
          return;
        }

        const chunks: Buffer[] = [];
        let totalBytes = 0;
        res.on('data', (chunk: Buffer) => {
          totalBytes += chunk.length;
          if (totalBytes > MAX_RESPONSE_BYTES) {
            const limitErr = new Error('External AI response exceeded size limit.');
            res.destroy(limitErr);
            req.destroy(limitErr);
            fail(limitErr);
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          if (settled) return;
          settled = true;
          resolve({
            status,
            ok: status >= 200 && status < 300,
            bodyText: Buffer.concat(chunks).toString('utf8'),
          });
        });
        res.on('error', fail);
      }
    );

    req.on('error', fail);
    req.write(params.body);
    req.end();
  });
}
