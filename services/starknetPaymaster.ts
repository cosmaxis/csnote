/**
 * Browser-safe SNIP-29 Paymaster client.
 *
 * The browser never talks to a paymaster directly and never sees a paymaster API key. It calls
 * the server's authenticated proxy at `/api/starknet/paymaster/*`, which validates the request,
 * applies per-account rate limiting, and forwards it to the allowlisted paymaster endpoint for
 * the chosen network (Starknet Sepolia or Mainnet).
 *
 * Wire format follows SNIP-29:
 * https://github.com/starknet-io/SNIPs/blob/main/SNIPS/snip-29.md
 * Methods used: paymaster_isAvailable, paymaster_buildTransaction, paymaster_executeTransaction,
 *               paymaster_trackingIdToLatestHash.
 */
import { authFetch } from './firebase';

export type PaymasterNetwork = 'sepolia' | 'mainnet';

export class PaymasterClientError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(message: string, status = 0, code = 'PAYMASTER_ERROR') {
    super(message);
    this.name = 'PaymasterClientError';
    this.status = status;
    this.code = code;
  }
}

export interface PaymasterCall {
  to: string;
  selector: string;
  calldata: string[];
}

export interface PaymasterFeeEstimate {
  gasTokenPriceInStrk?: string;
  estimatedFeeInStrk?: string;
  estimatedFeeInGasToken?: string;
  suggestedMaxFeeInStrk?: string;
  suggestedMaxFeeInGasToken?: string;
  raw?: Record<string, unknown>;
}

export interface PaymasterTypedData {
  types?: Record<string, unknown>;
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
}

export interface PaymasterExecuteResult {
  transactionHash: string;
  trackingId: string;
  network: PaymasterNetwork;
}

export interface PaymasterStatus {
  network: PaymasterNetwork;
  chainId: string;
  configured: boolean;
  available: boolean;
  endpointHost: string | null;
  hasApiKey: boolean;
  registryAddress: string | null;
  error?: string;
}

export interface PaymasterTrackingResult {
  transactionHash: string;
  status: 'active' | 'accepted' | 'dropped';
  network: PaymasterNetwork;
  /** Receipt verdict for an accepted transaction; absent until a receipt is available. */
  executionStatus?: 'SUCCEEDED' | 'REVERTED';
  finalityStatus?: string;
}

async function requestJson<T>(
  path: string,
  init: RequestInit,
  uid?: string
): Promise<T> {
  let res: Response;
  try {
    res = await authFetch(path, init, uid);
  } catch (err) {
    throw new PaymasterClientError(
      err instanceof Error ? err.message : 'Sign in to use the Starknet paymaster.',
      401,
      'AUTH_REQUIRED'
    );
  }
  const data = (await res.json().catch(() => ({}))) as {
    error?: string;
    code?: string;
  } & T;
  if (!res.ok) {
    throw new PaymasterClientError(
      data?.error || `Paymaster request failed (HTTP ${res.status}).`,
      res.status,
      data?.code || 'PAYMASTER_ERROR'
    );
  }
  return data as T;
}

export async function fetchPaymasterStatus(
  network: PaymasterNetwork = 'sepolia',
  uid?: string
): Promise<PaymasterStatus> {
  return requestJson<PaymasterStatus>(
    `/api/starknet/paymaster/status?network=${encodeURIComponent(network)}`,
    { method: 'GET' },
    uid
  );
}

export async function checkPaymasterAvailable(
  network: PaymasterNetwork = 'sepolia',
  uid?: string
): Promise<PaymasterStatus> {
  return requestJson<PaymasterStatus>(
    '/api/starknet/paymaster/is-available',
    {
      method: 'POST',
      body: JSON.stringify({ network }),
    },
    uid
  );
}

export async function buildPaymasterTransaction(
  params: {
    network: PaymasterNetwork;
    userAddress: string;
    calls: PaymasterCall[];
    feeMode?: { mode: 'sponsored' } | { mode: 'default'; gasToken: string };
    timeBounds?: { executeAfter: number; executeBefore: number };
  },
  uid?: string
): Promise<PaymasterBuildResult> {
  return requestJson<PaymasterBuildResult>(
    '/api/starknet/paymaster/build',
    {
      method: 'POST',
      body: JSON.stringify({
        network: params.network,
        userAddress: params.userAddress,
        calls: params.calls,
        feeMode: params.feeMode ?? { mode: 'sponsored' },
        timeBounds: params.timeBounds,
      }),
    },
    uid
  );
}

export async function executePaymasterTransaction(
  params: {
    network: PaymasterNetwork;
    userAddress: string;
    typedData: PaymasterTypedData;
    signature: string[];
    parameters?: Record<string, unknown>;
  },
  uid?: string
): Promise<PaymasterExecuteResult> {
  return requestJson<PaymasterExecuteResult>(
    '/api/starknet/paymaster/execute',
    {
      method: 'POST',
      body: JSON.stringify({
        network: params.network,
        userAddress: params.userAddress,
        typedData: params.typedData,
        signature: params.signature,
        parameters: params.parameters,
      }),
    },
    uid
  );
}

export async function fetchPaymasterTracking(
  network: PaymasterNetwork,
  trackingId: string,
  uid?: string
): Promise<PaymasterTrackingResult> {
  return requestJson<PaymasterTrackingResult>(
    '/api/starknet/paymaster/tracking',
    {
      method: 'POST',
      body: JSON.stringify({ network, trackingId }),
    },
    uid
  );
}

export interface RegistryRootVerification {
  network: PaymasterNetwork;
  contractAddress: string;
  merkleRoot: string;
  feltRoot: string;
  owner: string;
  anchoredAt: number;
  leafCount: number;
  found: boolean;
  explorerUrl: string;
}

export async function verifyRegistryRootOnChain(
  params: {
    network?: PaymasterNetwork;
    contractAddress: string;
    merkleRoot: string;
    owner?: string;
  },
  uid?: string
): Promise<RegistryRootVerification> {
  const query = new URLSearchParams({
    network: params.network ?? 'sepolia',
    contractAddress: params.contractAddress,
    merkleRoot: params.merkleRoot,
  });
  if (params.owner) query.set('owner', params.owner);
  return requestJson<RegistryRootVerification>(
    `/api/starknet/paymaster/verify-root?${query.toString()}`,
    { method: 'GET' },
    uid
  );
}

/** Converts a SHA-256 hex Merkle root into the 248-bit felt stored by the registry. */
export function merkleRootToFelt(merkleRoot: string): string {
  const hex = merkleRoot.trim().replace(/^0x/i, '').toLowerCase();
  return `0x${hex.slice(0, 62)}`;
}

/** Encodes a non-zero u32 leaf count as a canonical Starknet felt hex. */
export function leafCountToFelt(leafCount: number): string {
  if (!Number.isInteger(leafCount) || leafCount < 1 || leafCount > 0xffffffff) {
    throw new PaymasterClientError('Leaf count must be a non-zero u32.', 400, 'INVALID_LEAF_COUNT');
  }
  return `0x${leafCount.toString(16)}`;
}

/** sn_keccak("anchor_merkle_root") in contracts/src/lattis_integrity_registry.cairo. */
export const ANCHOR_MERKLE_ROOT_SELECTOR =
  '0x2f884f4b11b56b146f394fed518119711d753876ae0f837fe1da5abdeae3871';
