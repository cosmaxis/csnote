/**
 * SNIP-29 Applicative Paymaster: shared client and validation helpers.
 *
 * This module is imported by the server (proxy routes and tests). It holds no secrets:
 * the paymaster endpoint allowlist, optional API key, and network selection come from the
 * server environment only and are never exposed to the browser. The browser talks to
 * `/api/starknet/paymaster/*` on this server, which forwards the JSON-RPC call.
 *
 * Spec: https://github.com/starknet-io/SNIPs/blob/main/SNIPS/snip-29.md
 * Methods: paymaster_isAvailable, paymaster_buildTransaction, paymaster_executeTransaction,
 *          paymaster_getSupportedTokens, paymaster_trackingIdToLatestHash.
 */
import dns from 'node:dns/promises';
import type { LookupAddress } from 'node:dns';
import net from 'node:net';
import { isPrivateOrReservedIp } from './ssrf.ts';

export type PaymasterNetwork = 'sepolia' | 'mainnet';

export const PAYMASTER_NETWORKS: PaymasterNetwork[] = ['sepolia', 'mainnet'];

/** Starknet chain IDs as felt hex (SN_SEPOLIA / SN_MAIN). */
export const STARKNET_CHAIN_IDS: Record<PaymasterNetwork, string> = {
  sepolia: '0x534e5f5345504f4c4941',
  mainnet: '0x534e5f4d41494e',
};

export const STARKNET_NETWORKS: Record<
  PaymasterNetwork,
  { name: string; chainId: string; rpcEnv: string; defaultRpc?: string }
> = {
  sepolia: {
    name: 'Starknet Sepolia Testnet',
    chainId: STARKNET_CHAIN_IDS.sepolia,
    rpcEnv: 'STARKNET_SEPOLIA_RPC_URL',
  },
  mainnet: {
    name: 'Starknet Mainnet',
    chainId: STARKNET_CHAIN_IDS.mainnet,
    rpcEnv: 'STARKNET_RPC_URL',
  },
};

const PAYMASTER_ENDPOINT_ENV: Record<PaymasterNetwork, string> = {
  sepolia: 'STARKNET_PAYMASTER_SEPOLIA_URL',
  mainnet: 'STARKNET_PAYMASTER_MAINNET_URL',
};

const PAYMASTER_KEY_ENV: Record<PaymasterNetwork, string> = {
  sepolia: 'STARKNET_PAYMASTER_SEPOLIA_API_KEY',
  mainnet: 'STARKNET_PAYMASTER_MAINNET_API_KEY',
};

const FELT_RE = /^0x(?:0|[a-fA-F1-9][a-fA-F0-9]{0,62})$/;
const ADDRESS_RE = /^0x[a-fA-F0-9]{1,64}$/;
const TX_HASH_RE = /^0x[a-fA-F0-9]{1,64}$/;
const MAX_CALLS = 16;
const MAX_CALLDATA = 256;
const MAX_RESPONSE_BYTES = 512 * 1024;
const PAYMASTER_TIMEOUT_MS = 15_000;

export class PaymasterError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(message: string, status: number, code: string) {
    super(message);
    this.name = 'PaymasterError';
    this.status = status;
    this.code = code;
  }
}

export function isValidFelt(value: unknown): value is string {
  return typeof value === 'string' && FELT_RE.test(value);
}

export function isValidAddress(value: unknown): value is string {
  return typeof value === 'string' && ADDRESS_RE.test(value);
}

export function isValidTxHash(value: unknown): value is string {
  return typeof value === 'string' && TX_HASH_RE.test(value);
}

export function normalizeFeltHex(value: string): string {
  const clean = value.trim().toLowerCase();
  const body = clean.replace(/^0x0*/, '');
  return `0x${body || '0'}`;
}

/** Starknet shortstring (e.g. SN_SEPOLIA) encoded as an ASCII hex felt, or null if invalid. */
function shortStringToHex(value: string): string | null {
  if (!/^[\x20-\x7e]{1,31}$/.test(value)) return null;
  const hex = Array.from(value, (ch) => ch.charCodeAt(0).toString(16).padStart(2, '0')).join('');
  return `0x${hex}`;
}

/**
 * Resolves typedData.domain.chainId, accepting either the hex felt or the SNIP-12 shortstring
 * form (SN_SEPOLIA / SN_MAIN). Returns a canonical felt hex for comparison, or null if neither.
 */
export function normalizeChainId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (isValidFelt(trimmed)) return normalizeFeltHex(trimmed);
  const hex = shortStringToHex(trimmed);
  return hex ? normalizeFeltHex(hex) : null;
}

export function parsePaymasterNetwork(raw: unknown): PaymasterNetwork | null {
  if (raw === undefined || raw === null || raw === '') return 'sepolia';
  const value = String(raw).trim().toLowerCase();
  return value === 'sepolia' || value === 'mainnet' ? value : null;
}

/**
 * SSRF allowlist for paymaster endpoints. The endpoint is configured on the server only
 * (environment variables), never supplied by the request, so a browser cannot point the
 * proxy at an arbitrary host. Even so, HTTPS-only, no embedded credentials, and no
 * private/local hosts are enforced as defence in depth.
 */
export function resolvePaymasterEndpoint(
  network: PaymasterNetwork,
  env: Record<string, string | undefined> = process.env
): { url: string; configured: boolean; source: string } {
  const envName = PAYMASTER_ENDPOINT_ENV[network];
  const raw = env[envName]?.trim();
  if (!raw) {
    return { url: '', configured: false, source: envName };
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return { url: '', configured: false, source: envName };
  }
  if (parsed.protocol !== 'https:') {
    return { url: '', configured: false, source: envName };
  }
  if (parsed.username || parsed.password) {
    return { url: '', configured: false, source: envName };
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const allowedHosts = env.STARKNET_PAYMASTER_ALLOWED_HOSTS?.split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  if (allowedHosts && allowedHosts.length > 0 && !allowedHosts.includes(host)) {
    return { url: '', configured: false, source: envName };
  }
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'metadata.google.internal'
  ) {
    return { url: '', configured: false, source: envName };
  }
  const ipVersion = net.isIP(host);
  if (ipVersion !== 0) {
    const okay =
      ipVersion === 4
        ? !/^(0\.|10\.|100\.(6[4-9]|[7-9]\d|1[0-2]\d)\.|127\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|192\.0\.2\.|198\.(18|19)\.|198\.51\.100\.|203\.0\.113\.|22[4-9]\.|23\d\.|24\d\.|25[0-5]\.)/.test(
            host
          )
        : !/^(::1?$|::ffff:|f[cd]|fe[89ab]|ff|2001:0?db8|2002:)/i.test(host);
    if (!okay) return { url: '', configured: false, source: envName };
  }
  // Keep configured query parameters (some paymasters carry auth/routing there).
  const normalized = `${parsed.origin}${parsed.pathname}${parsed.search}`;
  return { url: normalized, configured: true, source: envName };
}

/**
 * Resolves a hostname and ensures every A/AAAA answer is public unicast. A hostname that
 * resolves to loopback, private, link-local or metadata addresses is refused (defence in depth
 * against DNS-based SSRF even though the endpoint is server-configured).
 */
export async function validateResolvedPaymasterHost(
  hostname: string,
  lookupFn: (hostname: string) => Promise<LookupAddress[]> = (h) => dns.lookup(h, { all: true, verbatim: true })
): Promise<{ ok: true; addresses: LookupAddress[] } | { ok: false; reason: string }> {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (net.isIP(host) !== 0) {
    return isPrivateOrReservedIp(host)
      ? { ok: false, reason: 'Paymaster endpoint resolves to a blocked private or reserved IP address.' }
      : { ok: true, addresses: [{ address: host, family: net.isIPv6(host) ? 6 : 4 }] };
  }
  let records: LookupAddress[];
  try {
    records = await lookupFn(host);
  } catch {
    return { ok: false, reason: 'Paymaster endpoint hostname could not be resolved.' };
  }
  if (!Array.isArray(records) || records.length === 0) {
    return { ok: false, reason: 'Paymaster endpoint hostname did not resolve.' };
  }
  for (const record of records) {
    if (!record?.address || isPrivateOrReservedIp(record.address)) {
      return { ok: false, reason: 'Paymaster endpoint resolves to a blocked private or reserved IP address.' };
    }
  }
  return { ok: true, addresses: records };
}

export function resolvePaymasterApiKey(
  network: PaymasterNetwork,
  env: Record<string, string | undefined> = process.env
): string {
  return env[PAYMASTER_KEY_ENV[network]]?.trim() || '';
}

/** Public (non-secret) status of the paymaster configuration for one network. */
export function getPaymasterStatus(
  network: PaymasterNetwork,
  env: Record<string, string | undefined> = process.env
): {
  network: PaymasterNetwork;
  chainId: string;
  configured: boolean;
  endpointHost: string | null;
  hasApiKey: boolean;
} {
  const endpoint = resolvePaymasterEndpoint(network, env);
  return {
    network,
    chainId: STARKNET_CHAIN_IDS[network],
    configured: endpoint.configured,
    endpointHost: endpoint.configured ? new URL(endpoint.url).host : null,
    hasApiKey: Boolean(resolvePaymasterApiKey(network, env)),
  };
}

export interface PaymasterCall {
  to: string;
  selector: string;
  calldata: string[];
}

export const REGISTRY_ADDRESS_ENV: Record<PaymasterNetwork, string> = {
  sepolia: 'STARKNET_SEPOLIA_REGISTRY_ADDRESS',
  mainnet: 'STARKNET_MAINNET_REGISTRY_ADDRESS',
};

export function resolveRegistryAddress(
  network: PaymasterNetwork,
  env: Record<string, string | undefined> = process.env
): string | null {
  const raw = env[REGISTRY_ADDRESS_ENV[network]]?.trim();
  if (!raw) return null;
  const clean = raw.toLowerCase();
  if (!/^0x[0-9a-f]{1,64}$/.test(clean)) return null;
  return `0x${clean.replace(/^0x0*/, '') || '0'}`;
}

/** LattisIntegrityRegistry has one anchor entry point with (merkle_root: felt252, leaf_count: u32). */
export function validateAnchorOnlyCalls(
  network: PaymasterNetwork,
  calls: PaymasterCall[],
  env: Record<string, string | undefined> = process.env
): void {
  const registry = resolveRegistryAddress(network, env);
  if (!registry) {
    throw new PaymasterError(
      `The ${network} integrity registry contract is not configured. Set ${REGISTRY_ADDRESS_ENV[network]} on the server.`,
      503,
      'PAYMASTER_REGISTRY_UNCONFIGURED'
    );
  }
  for (const call of calls) {
    const target = `0x${call.to.trim().toLowerCase().replace(/^0x0*/, '') || '0'}`;
    if (target !== registry) {
      throw new PaymasterError('Paymaster proxy only sponsors LattisIntegrityRegistry anchor calls.', 400, 'PAYMASTER_CALL_NOT_ALLOWED');
    }
    if (normalizeFeltHex(call.selector) !== ANCHOR_MERKLE_ROOT_SELECTOR) {
      throw new PaymasterError('Paymaster proxy only sponsors anchor_merkle_root calls.', 400, 'PAYMASTER_CALL_NOT_ALLOWED');
    }
    if (call.calldata.length !== 2) {
      throw new PaymasterError('anchor_merkle_root requires exactly [merkle_root, leaf_count] calldata.', 400, 'PAYMASTER_CALL_NOT_ALLOWED');
    }
    const root = BigInt(call.calldata[0]);
    const leafCount = BigInt(call.calldata[1]);
    if (root === 0n) {
      throw new PaymasterError('merkle_root must be non-zero.', 400, 'INVALID_CALLS');
    }
    if (leafCount < 1n || leafCount > 0xffffffffn) {
      throw new PaymasterError('leaf_count must fit in a non-zero u32.', 400, 'INVALID_CALLS');
    }
  }
}

/** Encodes a leaf count as a canonical Starknet felt hex (u32). */
export function leafCountToFelt(leafCount: number): string {
  if (!Number.isInteger(leafCount) || leafCount < 1 || leafCount > 0xffffffff) {
    throw new PaymasterError('leaf_count must fit in a non-zero u32.', 400, 'INVALID_CALLS');
  }
  return `0x${leafCount.toString(16)}`;
}

interface SignedOutsideCall {
  to?: unknown;
  selector?: unknown;
  calldata?: unknown;
  To?: unknown;
  Selector?: unknown;
  Calldata?: unknown;
}

/**
 * Applies the anchor-only policy to the calls inside a signed SNIP-29 outside-execution payload.
 * `execute` cannot assume the payload came from our `/build`: a caller can sign any payload and
 * post it directly, so restrict the embedded calls to the configured LattisIntegrityRegistry
 * `anchor_merkle_root` entry point before the server forwards it to the paid paymaster.
 */
export function validateSignedOutsideExecutionCalls(
  network: PaymasterNetwork,
  typedData: PaymasterTypedData,
  env: Record<string, string | undefined> = process.env
): PaymasterCall[] {
  const message = typedData && typeof typedData.message === 'object' && typedData.message !== null
    ? (typedData.message as Record<string, unknown>)
    : null;
  const rawCalls = message ? (message.calls ?? message.Calls) : undefined;
  if (!Array.isArray(rawCalls) || rawCalls.length === 0) {
    throw new PaymasterError('typedData.message must contain the signed calls array.', 400, 'INVALID_TYPED_DATA');
  }
  const calls: PaymasterCall[] = rawCalls.map((raw, idx) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new PaymasterError(`Signed call ${idx} must be an object.`, 400, 'PAYMASTER_CALL_NOT_ALLOWED');
    }
    const c = raw as SignedOutsideCall;
    return parseCall(
      {
        to: c.to ?? c.To,
        selector: c.selector ?? c.Selector,
        calldata: c.calldata ?? c.Calldata ?? [],
      },
      idx
    );
  });
  validateAnchorOnlyCalls(network, calls, env);
  return calls;
}

export interface PaymasterBuildRequest {
  network: PaymasterNetwork;
  userAddress: string;
  calls: PaymasterCall[];
  feeMode: { mode: 'sponsored' } | { mode: 'default'; gasToken: string };
  timeBounds?: { executeAfter: number; executeBefore: number };
}

export interface PaymasterTypedData {
  types?: Record<string, Array<{ name: string; type: string }>>;
  primaryType?: string;
  domain?: Record<string, unknown>;
  message?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface PaymasterBuildResult {
  type: 'invoke' | 'deploy' | 'deploy_and_invoke';
  typedData?: PaymasterTypedData;
  parameters?: Record<string, unknown>;
  fee?: Record<string, unknown>;
  raw: Record<string, unknown>;
}

export interface PaymasterExecuteResult {
  transactionHash: string;
  trackingId: string;
  network: PaymasterNetwork;
}

function requireNetwork(raw: unknown): PaymasterNetwork {
  const network = parsePaymasterNetwork(raw);
  if (!network) {
    throw new PaymasterError('Unsupported paymaster network. Use sepolia or mainnet.', 400, 'INVALID_NETWORK');
  }
  return network;
}

function requireNonEmptyCalls(raw: unknown): PaymasterCall[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new PaymasterError('At least one call is required.', 400, 'INVALID_CALLS');
  }
  if (raw.length > MAX_CALLS) {
    throw new PaymasterError(`At most ${MAX_CALLS} calls are allowed per paymaster request.`, 400, 'INVALID_CALLS');
  }
  return raw.map((item, idx) => parseCall(item, idx));
}

function parseCall(item: unknown, idx: number): PaymasterCall {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    throw new PaymasterError(`Call ${idx} must be an object.`, 400, 'INVALID_CALLS');
  }
  const c = item as Record<string, unknown>;
  if (!isValidAddress(c.to)) {
    throw new PaymasterError(`Call ${idx} has an invalid target address.`, 400, 'INVALID_CALLS');
  }
  const selector = c.selector ?? c.entrypoint ?? c.entry_point;
  if (!isValidFelt(selector)) {
    throw new PaymasterError(`Call ${idx} has an invalid selector.`, 400, 'INVALID_CALLS');
  }
  const calldata = c.calldata ?? [];
  if (!Array.isArray(calldata) || calldata.length > MAX_CALLDATA) {
    throw new PaymasterError(`Call ${idx} calldata must be an array of at most ${MAX_CALLDATA} felts.`, 400, 'INVALID_CALLS');
  }
  const normalized = calldata.map((v) => {
    if (!isValidFelt(v)) {
      throw new PaymasterError(`Call ${idx} calldata contains an invalid felt.`, 400, 'INVALID_CALLS');
    }
    return v;
  });
  return { to: c.to, selector, calldata: normalized };
}

/**
 * Validates and normalizes the body of POST /api/starknet/paymaster/build.
 * Accepts the flat browser body ({ network, userAddress, calls, feeMode, timeBounds }) and the
 * SNIP-29 raw JSON-RPC params shape ({ network, transaction, parameters }), where
 * transaction = { type: "invoke", invoke: { user_address, calls } }.
 */
export function parsePaymasterBuildRequest(body: unknown): PaymasterBuildRequest {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new PaymasterError('Request body must be a JSON object.', 400, 'INVALID_REQUEST');
  }
  const b = body as Record<string, unknown>;
  // The paymaster endpoint is server configuration only: reject attempts to steer the proxy.
  if ('endpoint' in b || 'url' in b || 'rpcUrl' in b || 'paymasterUrl' in b) {
    throw new PaymasterError('Paymaster endpoint is configured on the server and cannot be supplied by the client.', 400, 'INVALID_REQUEST');
  }
  const network = requireNetwork(b.network);

  // Raw SNIP-29 params: { transaction: { type, invoke|deployment }, parameters: { version, fee_mode, ... } }
  let callsRaw = b.calls;
  let userAddressRaw: unknown = b.userAddress ?? b.user_address;
  let feeModeRaw: unknown = b.feeMode ?? b.fee_mode;
  let timeBoundsRaw: unknown = b.timeBounds ?? b.time_bounds;

  if (b.transaction && typeof b.transaction === 'object' && !Array.isArray(b.transaction)) {
    const tx = b.transaction as Record<string, unknown>;
    const txType = tx.type;
    if (txType !== undefined && txType !== 'invoke') {
      throw new PaymasterError('Only invoke paymaster transactions are supported by this proxy.', 400, 'UNSUPPORTED_TRANSACTION_TYPE');
    }
    const invoke = (tx.invoke && typeof tx.invoke === 'object' ? tx.invoke : tx) as Record<string, unknown>;
    if (callsRaw === undefined) callsRaw = invoke.calls;
    if (userAddressRaw === undefined) userAddressRaw = invoke.user_address ?? invoke.userAddress;
  }
  if (b.parameters && typeof b.parameters === 'object' && !Array.isArray(b.parameters)) {
    const p = b.parameters as Record<string, unknown>;
    if (feeModeRaw === undefined) feeModeRaw = p.fee_mode ?? p.feeMode;
    if (timeBoundsRaw === undefined) timeBoundsRaw = p.time_bounds ?? p.timeBounds;
    if (p.version !== undefined && p.version !== '0x1' && p.version !== 1) {
      throw new PaymasterError('Only SNIP-29 execution parameters version 0x1 are supported.', 400, 'UNSUPPORTED_PARAMETERS_VERSION');
    }
  }

  if (!isValidAddress(userAddressRaw)) {
    throw new PaymasterError('A valid Starknet account address is required.', 400, 'INVALID_ADDRESS');
  }

  if (!feeModeRaw || typeof feeModeRaw !== 'object' || Array.isArray(feeModeRaw)) {
    throw new PaymasterError('feeMode must be { mode: "sponsored" } or { mode: "default", gasToken }.', 400, 'INVALID_FEE_MODE');
  }
  const fm = feeModeRaw as Record<string, unknown>;
  let feeMode: PaymasterBuildRequest['feeMode'];
  if (fm.mode === 'sponsored') {
    feeMode = { mode: 'sponsored' };
  } else if (fm.mode === 'default') {
    const gasToken = fm.gasToken ?? fm.gas_token;
    if (!isValidFelt(gasToken)) {
      throw new PaymasterError('gasToken must be a valid ERC-20 contract address felt.', 400, 'INVALID_FEE_MODE');
    }
    feeMode = { mode: 'default', gasToken };
  } else {
    throw new PaymasterError('feeMode.mode must be "sponsored" or "default".', 400, 'INVALID_FEE_MODE');
  }

  let timeBounds: PaymasterBuildRequest['timeBounds'];
  if (timeBoundsRaw !== undefined && timeBoundsRaw !== null) {
    if (typeof timeBoundsRaw !== 'object' || Array.isArray(timeBoundsRaw)) {
      throw new PaymasterError('timeBounds must be an object.', 400, 'INVALID_TIME_BOUNDS');
    }
    const tb = timeBoundsRaw as Record<string, unknown>;
    const after = Number(tb.executeAfter ?? tb.execute_after);
    const before = Number(tb.executeBefore ?? tb.execute_before);
    if (
      !Number.isSafeInteger(after) ||
      !Number.isSafeInteger(before) ||
      after < 0 ||
      before <= after ||
      before > 4_102_444_800 // year 2100 in seconds
    ) {
      throw new PaymasterError('timeBounds must have executeAfter < executeBefore (Unix seconds).', 400, 'INVALID_TIME_BOUNDS');
    }
    timeBounds = { executeAfter: after, executeBefore: before };
  }

  return {
    network,
    userAddress: userAddressRaw,
    calls: requireNonEmptyCalls(callsRaw),
    feeMode,
    timeBounds,
  };
}

/** Builds the SNIP-29 `transaction` + `parameters` params for paymaster_buildTransaction. */
export function toSnip29BuildParams(req: PaymasterBuildRequest): {
  transaction: Record<string, unknown>;
  parameters: Record<string, unknown>;
} {
  const parameters: Record<string, unknown> = {
    version: '0x1',
    fee_mode:
      req.feeMode.mode === 'sponsored'
        ? { mode: 'sponsored' }
        : { mode: 'default', gas_token: req.feeMode.gasToken },
  };
  if (req.timeBounds) {
    // SNIP-29 TIMESTAMP is NUMERIC: a decimal string, not a JSON number.
    parameters.time_bounds = {
      execute_after: String(req.timeBounds.executeAfter),
      execute_before: String(req.timeBounds.executeBefore),
    };
  }
  return {
    transaction: {
      type: 'invoke',
      invoke: {
        user_address: req.userAddress,
        calls: req.calls.map((c) => ({
          to: c.to,
          selector: c.selector,
          calldata: c.calldata,
        })),
      },
    },
    parameters,
  };
}

export interface PaymasterExecuteRequest {
  network: PaymasterNetwork;
  userAddress: string;
  typedData: PaymasterTypedData;
  signature: string[];
  parameters?: Record<string, unknown>;
}

export function parsePaymasterExecuteRequest(body: unknown): PaymasterExecuteRequest {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new PaymasterError('Request body must be a JSON object.', 400, 'INVALID_REQUEST');
  }
  const b = body as Record<string, unknown>;
  const network = requireNetwork(b.network);
  const userAddress = b.userAddress ?? b.user_address;
  if (!isValidAddress(userAddress)) {
    throw new PaymasterError('A valid Starknet account address is required.', 400, 'INVALID_ADDRESS');
  }
  const typedData = b.typedData ?? b.typed_data;
  if (!typedData || typeof typedData !== 'object' || Array.isArray(typedData)) {
    throw new PaymasterError('typedData from paymaster_buildTransaction is required.', 400, 'INVALID_TYPED_DATA');
  }
  const td = typedData as PaymasterTypedData;
  if (!td.types || typeof td.types !== 'object' || typeof td.primaryType !== 'string' || !td.domain || typeof td.domain !== 'object') {
    throw new PaymasterError('typedData must contain types, primaryType and domain.', 400, 'INVALID_TYPED_DATA');
  }
  // The domain must name this network so a signed payload for another chain is not relayed.
  // SNIP-12 allows the shortstring form (SN_SEPOLIA / SN_MAIN) as well as the hex felt; the
  // original signed typedData is forwarded unchanged.
  const rawChainId = td.domain.chainId;
  if (typeof rawChainId !== 'string' || !rawChainId.trim()) {
    throw new PaymasterError('typedData.domain.chainId is required.', 400, 'INVALID_TYPED_DATA');
  }
  const chainId = normalizeChainId(rawChainId);
  if (!chainId || chainId !== normalizeFeltHex(STARKNET_CHAIN_IDS[network])) {
    throw new PaymasterError('typedData.domain.chainId does not match the selected Starknet network.', 400, 'CHAIN_MISMATCH');
  }
  const signatureRaw = b.signature;
  if (!Array.isArray(signatureRaw) || signatureRaw.length === 0 || signatureRaw.length > 64) {
    throw new PaymasterError('signature must be a non-empty array of felts.', 400, 'INVALID_SIGNATURE');
  }
  const signature = signatureRaw.map((s) => {
    if (!isValidFelt(s)) {
      throw new PaymasterError('signature contains an invalid felt.', 400, 'INVALID_SIGNATURE');
    }
    return s;
  });
  let parameters: Record<string, unknown> | undefined;
  if (b.parameters !== undefined && b.parameters !== null) {
    if (typeof b.parameters !== 'object' || Array.isArray(b.parameters)) {
      throw new PaymasterError('parameters must be an object.', 400, 'INVALID_PARAMETERS');
    }
    parameters = b.parameters as Record<string, unknown>;
  }
  return { network, userAddress, typedData: td, signature, parameters };
}

/** Builds the SNIP-29 `transaction` + `parameters` params for paymaster_executeTransaction. */
export function toSnip29ExecuteParams(req: PaymasterExecuteRequest): {
  transaction: Record<string, unknown>;
  parameters: Record<string, unknown>;
} {
  return {
    transaction: {
      type: 'invoke',
      invoke: {
        user_address: req.userAddress,
        typed_data: req.typedData,
        signature: req.signature,
      },
    },
    parameters: req.parameters ?? { version: '0x1' },
  };
}

export interface PaymasterRpcResponse<T> {
  result: T;
  endpointHost: string;
  latencyMs: number;
}

/**
 * Sends one SNIP-29 JSON-RPC call to the configured paymaster endpoint for the network.
 * The API key, when configured, is sent as a Bearer token and never returned to callers.
 */
export async function callPaymasterRpc<T>(
  network: PaymasterNetwork,
  method: string,
  params: unknown,
  options: {
    env?: Record<string, string | undefined>;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
    dnsLookup?: (hostname: string) => Promise<LookupAddress[]>;
  } = {}
): Promise<PaymasterRpcResponse<T>> {
  const env = options.env ?? process.env;
  const endpoint = resolvePaymasterEndpoint(network, env);
  if (!endpoint.configured) {
    throw new PaymasterError(
      `Starknet paymaster is not configured for ${network}. Set ${endpoint.source} on the server.`,
      503,
      'PAYMASTER_UNCONFIGURED'
    );
  }
  const apiKey = resolvePaymasterApiKey(network, env);
  const fetchImpl = options.fetchImpl ?? fetch;
  // Defence in depth: the endpoint is server-configured, but refuse a hostname that resolves
  // to a private/loopback/metadata address (DNS-based SSRF).
  if (!options.fetchImpl || options.dnsLookup) {
    const resolved = await validateResolvedPaymasterHost(new URL(endpoint.url).hostname, options.dnsLookup);
    if (resolved.ok === false) {
      throw new PaymasterError(resolved.reason, 502, 'PAYMASTER_BLOCKED_HOST');
    }
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? PAYMASTER_TIMEOUT_MS);
  const started = Date.now();
  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    const resp = await fetchImpl(endpoint.url, {
      method: 'POST',
      signal: controller.signal,
      redirect: 'manual',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    if (resp.status >= 300 && resp.status < 400) {
      await resp.body?.cancel().catch(() => undefined);
      throw new PaymasterError('Paymaster endpoint returned a redirect; redirects are not allowed.', 502, 'PAYMASTER_REDIRECT');
    }
    // Stream the body with a byte cap so an oversized response is aborted before buffering it.
    let text = '';
    if (resp.body && typeof resp.body.getReader === 'function') {
      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_RESPONSE_BYTES) {
          await reader.cancel().catch(() => undefined);
          throw new PaymasterError('Paymaster response exceeded the size limit.', 502, 'PAYMASTER_TOO_LARGE');
        }
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
    } else {
      text = await resp.text();
      if (Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_BYTES) {
        throw new PaymasterError('Paymaster response exceeded the size limit.', 502, 'PAYMASTER_TOO_LARGE');
      }
    }
    let json: { result?: T; error?: { code?: number; message?: string } };
    try {
      json = JSON.parse(text) as typeof json;
    } catch {
      throw new PaymasterError(`Paymaster returned a non-JSON response (HTTP ${resp.status}).`, 502, 'PAYMASTER_BAD_RESPONSE');
    }
    if (!resp.ok && !json.error) {
      throw new PaymasterError(`Paymaster request failed (HTTP ${resp.status}).`, 502, 'PAYMASTER_HTTP_ERROR');
    }
    if (json.error) {
      const detail = typeof json.error.message === 'string' ? json.error.message.slice(0, 300) : 'Paymaster rejected the request.';
      throw new PaymasterError(detail, 502, 'PAYMASTER_RPC_ERROR');
    }
    if (json.result === undefined) {
      throw new PaymasterError('Paymaster response did not include a result.', 502, 'PAYMASTER_BAD_RESPONSE');
    }
    return {
      result: json.result,
      endpointHost: new URL(endpoint.url).host,
      latencyMs: Date.now() - started,
    };
  } catch (err) {
    if (err instanceof PaymasterError) throw err;
    const message = err instanceof Error ? err.message : 'Paymaster request failed.';
    throw new PaymasterError(`Paymaster request failed: ${message.slice(0, 200)}`, 502, 'PAYMASTER_UNREACHABLE');
  } finally {
    clearTimeout(timer);
  }
}

export async function checkPaymasterAvailable(
  network: PaymasterNetwork,
  options: { env?: Record<string, string | undefined>; fetchImpl?: typeof fetch; dnsLookup?: (hostname: string) => Promise<LookupAddress[]> } = {}
): Promise<{ available: boolean; endpointHost: string | null }> {
  const rpc = await callPaymasterRpc<unknown>(network, 'paymaster_isAvailable', [], options);
  return { available: rpc.result === true, endpointHost: rpc.endpointHost };
}

export async function buildPaymasterTransaction(
  req: PaymasterBuildRequest,
  options: { env?: Record<string, string | undefined>; fetchImpl?: typeof fetch; dnsLookup?: (hostname: string) => Promise<LookupAddress[]> } = {}
): Promise<PaymasterBuildResult> {
  const params = toSnip29BuildParams(req);
  const rpc = await callPaymasterRpc<Record<string, unknown>>(
    req.network,
    'paymaster_buildTransaction',
    [params.transaction, params.parameters],
    options
  );
  const raw = rpc.result && typeof rpc.result === 'object' && !Array.isArray(rpc.result) ? rpc.result : null;
  if (!raw) {
    throw new PaymasterError('Paymaster returned an invalid build response.', 502, 'PAYMASTER_BAD_RESPONSE');
  }
  const type = raw.type;
  if (type !== 'invoke' && type !== 'deploy' && type !== 'deploy_and_invoke') {
    throw new PaymasterError('Paymaster build response has an unsupported transaction type.', 502, 'PAYMASTER_BAD_RESPONSE');
  }
  const typedData = raw.typed_data ?? raw.typedData;
  if ((type === 'invoke' || type === 'deploy_and_invoke') && (!typedData || typeof typedData !== 'object' || Array.isArray(typedData))) {
    throw new PaymasterError('Paymaster build response is missing typed_data for the invoke.', 502, 'PAYMASTER_BAD_RESPONSE');
  }
  return {
    type,
    typedData: typedData as PaymasterTypedData | undefined,
    parameters: (raw.parameters ?? params.parameters) as Record<string, unknown> | undefined,
    fee: raw.fee as Record<string, unknown> | undefined,
    raw,
  };
}

export async function executePaymasterTransaction(
  req: PaymasterExecuteRequest,
  options: { env?: Record<string, string | undefined>; fetchImpl?: typeof fetch; dnsLookup?: (hostname: string) => Promise<LookupAddress[]> } = {}
): Promise<PaymasterExecuteResult> {
  const params = toSnip29ExecuteParams(req);
  const rpc = await callPaymasterRpc<Record<string, unknown>>(
    req.network,
    'paymaster_executeTransaction',
    [params.transaction, params.parameters],
    options
  );
  const result = rpc.result && typeof rpc.result === 'object' && !Array.isArray(rpc.result) ? rpc.result : null;
  if (!result || typeof result.transaction_hash !== 'string' || !isValidTxHash(result.transaction_hash)) {
    throw new PaymasterError('Paymaster execute response is missing a valid transaction_hash.', 502, 'PAYMASTER_BAD_RESPONSE');
  }
  if (typeof result.tracking_id !== 'string' || !result.tracking_id) {
    throw new PaymasterError('Paymaster execute response is missing tracking_id.', 502, 'PAYMASTER_BAD_RESPONSE');
  }
  return {
    transactionHash: result.transaction_hash,
    trackingId: result.tracking_id,
    network: req.network,
  };
}

export interface PaymasterTrackingResult {
  transactionHash: string;
  status: 'active' | 'accepted' | 'dropped';
  network: PaymasterNetwork;
  /**
   * On-chain receipt verdict once tracking reports the transaction accepted. `undefined` when the
   * receipt is not available yet (still pending or the receipt lookup failed); `SUCCEEDED` means
   * the transaction executed without reverting; `REVERTED` means it was included but failed.
   */
  executionStatus?: 'SUCCEEDED' | 'REVERTED';
  finalityStatus?: string;
}

export async function getPaymasterTrackingStatus(
  network: PaymasterNetwork,
  trackingId: string,
  options: {
    env?: Record<string, string | undefined>;
    fetchImpl?: typeof fetch;
    dnsLookup?: (hostname: string) => Promise<LookupAddress[]>;
    /** Receipt lookup (starknet_getTransactionReceipt); defaults to the network's Starknet RPC. */
    receiptCall?: (txHash: string) => Promise<{ execution_status?: string; finality_status?: string } | null>;
  } = {}
): Promise<PaymasterTrackingResult> {
  if (!isValidFelt(trackingId)) {
    throw new PaymasterError('trackingId must be a valid felt.', 400, 'INVALID_TRACKING_ID');
  }
  const rpc = await callPaymasterRpc<Record<string, unknown>>(
    network,
    'paymaster_trackingIdToLatestHash',
    [trackingId],
    options
  );
  const result = rpc.result && typeof rpc.result === 'object' && !Array.isArray(rpc.result) ? rpc.result : null;
  const status = result?.status;
  if (
    !result ||
    typeof result.transaction_hash !== 'string' ||
    !isValidTxHash(result.transaction_hash) ||
    (status !== 'active' && status !== 'accepted' && status !== 'dropped')
  ) {
    throw new PaymasterError('Paymaster tracking response is invalid.', 502, 'PAYMASTER_BAD_RESPONSE');
  }
  const tracked: PaymasterTrackingResult = { transactionHash: result.transaction_hash, status, network };
  // SNIP-29 `accepted` means L2 acceptance, not successful execution: read the Starknet receipt
  // so a reverted anchor is never reported as confirmed. A missing/failed receipt leaves the
  // verdict undefined and the batch stays pending for the next check.
  if (status === 'accepted') {
    try {
      const receipt = await (options.receiptCall ?? ((hash: string) =>
        callStarknetRpcForNetwork<{ execution_status?: string; finality_status?: string }>(
          network,
          'starknet_getTransactionReceipt',
          { transaction_hash: hash },
          options.env
        )))(result.transaction_hash);
      if (receipt?.execution_status === 'SUCCEEDED' || receipt?.execution_status === 'REVERTED') {
        tracked.executionStatus = receipt.execution_status;
      }
      if (typeof receipt?.finality_status === 'string') {
        tracked.finalityStatus = receipt.finality_status;
      }
    } catch {
      // Receipt not indexable yet or RPC unavailable: keep the batch pending.
    }
  }
  return tracked;
}

/* -------------------------------------------------------------------------- */
/* LattisIntegrityRegistry verification against the configured Starknet RPC   */
/* -------------------------------------------------------------------------- */

/**
 * sn_keccak("anchor_merkle_root") — the entry point selector of
 * contracts/src/lattis_integrity_registry.cairo. Verified with the same keccak used for
 * the ERC-20 balanceOf selector in starknetRpc.ts.
 */
export const ANCHOR_MERKLE_ROOT_SELECTOR =
  '0x2f884f4b11b56b146f394fed518119711d753876ae0f837fe1da5abdeae3871';

/** Registry `merkle_root` is felt252: the SHA-256 hex digest is truncated to 248 bits. */
export function merkleRootToFelt(merkleRoot: string): string {
  const hex = merkleRoot.trim().replace(/^0x/i, '').toLowerCase();
  if (!/^[0-9a-f]{8,64}$/.test(hex)) {
    throw new PaymasterError('merkleRoot must be a 0x-prefixed hex string.', 400, 'INVALID_ROOT');
  }
  // Truncate to 248 bits, then drop leading zeros so the result is a canonical felt hex.
  const truncated = hex.slice(0, 62).replace(/^0+/, '');
  if (!truncated) {
    throw new PaymasterError('merkleRoot must not be zero: the registry rejects a zero root.', 400, 'INVALID_ROOT');
  }
  return `0x${truncated}`;
}

function formatU128Pair(value: bigint): { low: string; high: string } {
  const low = BigInt.asUintN(128, value);
  const high = value >> 128n;
  return { low: `0x${low.toString(16)}`, high: `0x${high.toString(16)}` };
}

const RPC_TIMEOUT_MS = 10_000;

async function callStarknetRpcForNetwork<T>(
  network: PaymasterNetwork,
  method: string,
  params: unknown,
  env: Record<string, string | undefined> = process.env
): Promise<T> {
  const endpoints: string[] = [];
  const custom = env[STARKNET_NETWORKS[network].rpcEnv]?.trim();
  if (custom) {
    try {
      const parsed = new URL(custom);
      const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
      // Accept hostname-based endpoints too: only reject literal IPs and local names here; the
      // request itself is resolved by fetch. Malformed URLs are ignored in favour of the defaults.
      const isIpLiteral = net.isIP(host) !== 0;
      if (
        parsed.protocol === 'https:' &&
        !parsed.username &&
        !parsed.password &&
        host &&
        !host.endsWith('.local') &&
        host !== 'localhost' &&
        !(isIpLiteral && isPrivateOrReservedIp(host))
      ) {
        endpoints.push(parsed.toString());
      }
    } catch {
      // Ignore a malformed custom RPC URL and fall back to the public endpoints.
    }
  }
  if (network === 'sepolia') {
    endpoints.push(
      'https://starknet-sepolia-rpc.publicnode.com',
      'https://free-rpc.nethermind.io/sepolia-juno/v0_7',
      'https://starknet-sepolia.g.alchemy.com/starknet/version/rpc/v0_7/demo'
    );
  } else {
    endpoints.push(
      'https://starknet-rpc.publicnode.com',
      'https://free-rpc.nethermind.io/mainnet-juno/v0_7'
    );
  }
  let lastError = 'All Starknet RPC endpoints are unreachable.';
  for (const endpoint of endpoints) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), RPC_TIMEOUT_MS);
    try {
      const resp = await fetch(endpoint, {
        method: 'POST',
        signal: controller.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      const json = (await resp.json().catch(() => ({}))) as {
        result?: T;
        error?: { message?: string };
      };
      if (!resp.ok || json.error || json.result === undefined) {
        lastError = json.error?.message || `RPC HTTP ${resp.status}`;
        continue;
      }
      return json.result;
    } catch (err) {
      lastError = err instanceof Error ? err.message : 'Network error';
    } finally {
      clearTimeout(timer);
    }
  }
  throw new PaymasterError(`Starknet RPC call failed: ${lastError}`, 502, 'STARKNET_RPC_ERROR');
}

export interface RegistryRootVerification {
  network: PaymasterNetwork;
  contractAddress: string;
  merkleRoot: string;
  feltRoot: string;
  owner: string;
  /** Unix seconds when the root was first anchored; 0 means the contract has no such root. */
  anchoredAt: number;
  /** Leaf count stored with the root; 0 is the "absent" sentinel in the contract. */
  leafCount: number;
  found: boolean;
  explorerUrl: string;
}

function normalizeContractAddress(address: string): string {
  const clean = address.trim().toLowerCase();
  if (!/^0x[0-9a-f]{1,64}$/.test(clean)) {
    throw new PaymasterError('A valid registry contract address is required.', 400, 'INVALID_CONTRACT');
  }
  return `0x${clean.replace(/^0x0*/, '') || '0'}`;
}

function explorerBase(network: PaymasterNetwork): string {
  return network === 'sepolia' ? 'https://sepolia.voyager.online' : 'https://voyager.online';
}

/**
 * Reads the anchored root state from LattisIntegrityRegistry on Starknet via
 * `starknet_call` (get_root_timestamp, get_root_leaf_count). Owner defaults to the
 * user address (the registry keys anchors by caller).
 */
export async function verifyRegistryRoot(params: {
  network: PaymasterNetwork;
  contractAddress: string;
  merkleRoot: string;
  owner?: string;
  env?: Record<string, string | undefined>;
  rpcCall?: <T>(method: string, params: unknown) => Promise<T>;
}): Promise<RegistryRootVerification> {
  const network = requireNetwork(params.network);
  const contractAddress = normalizeContractAddress(params.contractAddress);
  const owner = params.owner && isValidAddress(params.owner) ? normalizeFeltHex(params.owner) : null;
  if (!owner) {
    throw new PaymasterError('A valid owner address is required to look up anchored roots.', 400, 'INVALID_ADDRESS');
  }
  const feltRoot = merkleRootToFelt(params.merkleRoot);
  const rpcCall =
    params.rpcCall ??
    (<T>(method: string, rpcParams: unknown) => callStarknetRpcForNetwork<T>(network, method, rpcParams, params.env));

  const [timestampRes, leafCountRes] = await Promise.all([
    rpcCall<string[]>('starknet_call', {
      request: {
        contract_address: contractAddress,
        entry_point_selector: '0x186f3593cdf6b3ebda2d5af49c7820f212cadc47c1768bdd73951372cc70e60',
        calldata: [owner, feltRoot],
      },
      block_id: 'latest',
    }),
    rpcCall<string[]>('starknet_call', {
      request: {
        contract_address: contractAddress,
        entry_point_selector: '0x3e5d1964b75859c72c5ec8b4e1437cfb7e180e40f2be7c726ecfda235fe00ff',
        calldata: [owner, feltRoot],
      },
      block_id: 'latest',
    }),
  ]);
  const timestampLow = BigInt(timestampRes?.[0] ?? '0x0');
  const timestampHigh = BigInt(timestampRes?.[1] ?? '0x0');
  const leafCount = Number(BigInt(leafCountRes?.[0] ?? '0x0'));
  let anchoredAt = 0;
  if (timestampHigh === 0n && timestampLow > 0n) {
    anchoredAt = Number(timestampLow);
  }
  if (!Number.isSafeInteger(anchoredAt)) {
    // Timestamps are u64; the contract stores get_block_timestamp (seconds), safe for centuries.
    anchoredAt = 0;
  }
  const found = leafCount > 0 && anchoredAt > 0;
  return {
    network,
    contractAddress,
    merkleRoot: params.merkleRoot,
    feltRoot,
    owner,
    anchoredAt,
    leafCount,
    found,
    explorerUrl: `${explorerBase(network)}/contract/${contractAddress}`,
  };
}
