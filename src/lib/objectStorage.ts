import crypto from 'crypto';

/**
 * Zero-dependency S3 / Cloudflare R2 (R3/S3-compatible) Object Storage Adapter.
 * Uses AWS Signature Version 4 (HMAC-SHA256) when R2_* env vars are configured.
 * Allows offloading encrypted note payloads & large blobs (>16 KB) off hot PostgreSQL rows.
 */

export interface ObjectStorageConfig {
  configured: boolean;
  endpoint: string;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
}

export function getObjectStorageConfig(): ObjectStorageConfig {
  const endpoint = (process.env['R2_ENDPOINT'] || '').trim().replace(/\/+$/, '');
  const bucket = (process.env['R2_BUCKET'] || '').trim();
  const region = (process.env['R2_REGION'] || 'auto').trim();
  const accessKeyId = (process.env['R2_ACCESS_KEY_ID'] || '').trim();
  const secretAccessKey = (process.env['R2_SECRET_ACCESS_KEY'] || '').trim();

  // Strictly require HTTPS endpoint (prevents SSRF to local/internal HTTP metadata services)
  let validEndpoint = false;
  if (endpoint) {
    try {
      const parsed = new URL(endpoint);
      const host = parsed.hostname.toLowerCase();
      const isPrivate =
        host === 'localhost' ||
        host === '127.0.0.1' ||
        host === '::1' ||
        host.startsWith('169.254.') ||
        host.startsWith('10.') ||
        host.startsWith('192.168.') ||
        /^172\.(1[6-9]|2\d|3[0-1])\./.test(host);
      validEndpoint = parsed.protocol === 'https:' && !isPrivate;
    } catch {
      validEndpoint = false;
    }
  }

  return {
    configured: Boolean(validEndpoint && bucket && accessKeyId && secretAccessKey),
    endpoint,
    bucket,
    region,
    accessKeyId,
    secretAccessKey,
  };
}

// Bounds every storage call so an unresponsive endpoint cannot hold a note save open indefinitely.
const REQUEST_TIMEOUT_MS = 15_000;

function sha256Hex(data: string | Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return crypto.createHmac('sha256', key).update(data).digest();
}

export function sanitizeBlobKey(key: string): string {
  return key.replace(/[^a-zA-Z0-9/_.-]/g, '_').replace(/^\/+/, '').slice(0, 256);
}

function buildSigV4Headers(params: {
  method: 'PUT' | 'GET' | 'DELETE';
  url: URL;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  payloadHash: string;
  contentType?: string;
}): Record<string, string> {
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const service = 's3';

  const headers: Record<string, string> = {
    host: params.url.host,
    'x-amz-content-sha256': params.payloadHash,
    'x-amz-date': amzDate,
  };
  if (params.contentType) {
    headers['content-type'] = params.contentType;
  }

  const sortedKeys = Object.keys(headers).sort();
  const canonicalHeaders = sortedKeys.map((k) => `${k}:${headers[k]}\n`).join('');
  const signedHeaders = sortedKeys.join(';');

  const canonicalRequest = [
    params.method,
    params.url.pathname,
    '',
    canonicalHeaders,
    signedHeaders,
    params.payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${params.region}/${service}/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate = hmacSha256(`AWS4${params.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, params.region);
  const kService = hmacSha256(kRegion, service);
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');

  return {
    ...headers,
    Authorization: `AWS4-HMAC-SHA256 Credential=${params.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

export async function putObjectToR2(
  rawKey: string,
  payload: string,
  contentType = 'text/plain; charset=utf-8'
): Promise<{ storedInR2: boolean; blobKey: string; sha256: string; byteLength: number }> {
  const cfg = getObjectStorageConfig();
  const blobKey = sanitizeBlobKey(rawKey);
  const buf = Buffer.from(payload, 'utf8');
  const digest = sha256Hex(buf);

  if (!cfg.configured) {
    return { storedInR2: false, blobKey, sha256: digest, byteLength: buf.byteLength };
  }

  const url = new URL(`${cfg.endpoint}/${encodeURIComponent(cfg.bucket)}/${blobKey}`);
  const headers = buildSigV4Headers({
    method: 'PUT',
    url,
    region: cfg.region,
    accessKeyId: cfg.accessKeyId,
    secretAccessKey: cfg.secretAccessKey,
    payloadHash: digest,
    contentType,
  });

  const resp = await fetch(url.toString(), {
    method: 'PUT',
    headers,
    body: buf,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  if (!resp.ok) {
    throw new Error(`Object storage PUT failed (${resp.status})`);
  }

  return { storedInR2: true, blobKey, sha256: digest, byteLength: buf.byteLength };
}

export async function getObjectFromR2(rawKey: string): Promise<string | null> {
  const cfg = getObjectStorageConfig();
  if (!cfg.configured) return null;

  const blobKey = sanitizeBlobKey(rawKey);
  const url = new URL(`${cfg.endpoint}/${encodeURIComponent(cfg.bucket)}/${blobKey}`);
  const emptyHash = sha256Hex('');
  const headers = buildSigV4Headers({
    method: 'GET',
    url,
    region: cfg.region,
    accessKeyId: cfg.accessKeyId,
    secretAccessKey: cfg.secretAccessKey,
    payloadHash: emptyHash,
  });

  const resp = await fetch(url.toString(), {
    method: 'GET',
    headers,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (resp.status === 404) return null;
  if (!resp.ok) {
    throw new Error(`Object storage GET failed (${resp.status})`);
  }
  return resp.text();
}

export async function deleteObjectFromR2(rawKey: string): Promise<void> {
  const cfg = getObjectStorageConfig();
  if (!cfg.configured) return;

  const blobKey = sanitizeBlobKey(rawKey);
  const url = new URL(`${cfg.endpoint}/${encodeURIComponent(cfg.bucket)}/${blobKey}`);
  const emptyHash = sha256Hex('');
  const headers = buildSigV4Headers({
    method: 'DELETE',
    url,
    region: cfg.region,
    accessKeyId: cfg.accessKeyId,
    secretAccessKey: cfg.secretAccessKey,
    payloadHash: emptyHash,
  });

  await fetch(url.toString(), {
    method: 'DELETE',
    headers,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  }).catch(() => undefined);
}
