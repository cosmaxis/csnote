/**
 * Production Starknet Sepolia Testnet JSON-RPC 2.0 Client
 *
 * Uses official HTTPS-only Starknet Sepolia public RPC endpoints with automatic
 * failover and strict address/hash validation (no SSRF, no arbitrary URL fetching).
 */

const SEPOLIA_STRK_ERC20_ADDRESS =
  '0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d';
// sn_keccak("balanceOf")
const BALANCE_OF_SELECTOR =
  '0x2e4263afad30923c891518314c3c95dbe830a16874e8abc5777a9a20b54c76e';

const DEFAULT_SEPOLIA_RPC_ENDPOINTS = [
  'https://starknet-sepolia.g.alchemy.com/starknet/version/rpc/v0_7/demo',
  'https://free-rpc.nethermind.io/sepolia-juno/v0_7',
  'https://starknet-sepolia-rpc.publicnode.com',
];

const PRIVATE_IP_RE =
  /^(localhost|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[0-1])\.|::1|\[::1\])/i;

function resolveAllowedRpcEndpoints(): string[] {
  const endpoints: string[] = [];
  const custom = process.env.STARKNET_SEPOLIA_RPC_URL?.trim();
  if (custom) {
    try {
      const parsed = new URL(custom);
      if (parsed.protocol === 'https:' && !PRIVATE_IP_RE.test(parsed.hostname)) {
        endpoints.push(parsed.toString());
      }
    } catch {
      // Ignore malformed env URL
    }
  }
  return [...endpoints, ...DEFAULT_SEPOLIA_RPC_ENDPOINTS];
}

export function isValidStarknetHex(value: string): boolean {
  return /^0x[0-9a-fA-F]{1,66}$/.test(value.trim());
}

export function normalizeStarknetHex(value: string): string {
  const clean = value.trim().toLowerCase();
  if (!clean.startsWith('0x')) return `0x${clean}`;
  return clean;
}

interface JsonRpcResponse<T> {
  jsonrpc?: string;
  id?: number;
  result?: T;
  error?: { code?: number; message?: string };
}

async function callSepoliaRpc<T>(
  method: string,
  params: unknown
): Promise<{ result: T; rpcHost: string; latencyMs: number }> {
  const endpoints = resolveAllowedRpcEndpoints();
  let lastError = 'All Starknet Sepolia RPC endpoints are unreachable.';

  for (const endpoint of endpoints) {
    const started = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 7500);
    try {
      const resp = await fetch(endpoint, {
        method: 'POST',
        signal: controller.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method,
          params,
        }),
      });
      const json = (await resp.json().catch(() => ({}))) as JsonRpcResponse<T>;
      if (!resp.ok || json.error || json.result === undefined) {
        lastError = json.error?.message || `RPC HTTP ${resp.status}`;
        continue;
      }
      return {
        result: json.result,
        rpcHost: new URL(endpoint).hostname,
        latencyMs: Date.now() - started,
      };
    } catch (err: unknown) {
      lastError = err instanceof Error ? err.message : 'Network error';
    } finally {
      clearTimeout(timer);
    }
  }

  throw new Error(lastError);
}

export interface SepoliaNetworkStatus {
  online: boolean;
  network: 'Starknet Sepolia Testnet';
  chainId: string;
  blockNumber: number | null;
  blockHash: string | null;
  rpcHost: string | null;
  latencyMs: number;
  fetchedAt: number;
  error?: string;
}

let cachedStatus: SepoliaNetworkStatus | null = null;
const STATUS_CACHE_TTL_MS = 10_000;

export async function getSepoliaNetworkStatus(forceRefresh = false): Promise<SepoliaNetworkStatus> {
  const now = Date.now();
  if (!forceRefresh && cachedStatus && now - cachedStatus.fetchedAt < STATUS_CACHE_TTL_MS) {
    return cachedStatus;
  }

  const started = Date.now();
  try {
    const { result, rpcHost, latencyMs } = await callSepoliaRpc<{
      block_number: number;
      block_hash: string;
    }>('starknet_blockHashAndNumber', []);

    cachedStatus = {
      online: true,
      network: 'Starknet Sepolia Testnet',
      chainId: 'SN_SEPOLIA',
      blockNumber: Number(result.block_number),
      blockHash: String(result.block_hash),
      rpcHost,
      latencyMs,
      fetchedAt: Date.now(),
    };
    return cachedStatus;
  } catch (err: unknown) {
    return {
      online: false,
      network: 'Starknet Sepolia Testnet',
      chainId: 'SN_SEPOLIA',
      blockNumber: null,
      blockHash: null,
      rpcHost: null,
      latencyMs: Date.now() - started,
      fetchedAt: Date.now(),
      error: err instanceof Error ? err.message : 'Unable to reach Starknet Sepolia RPC.',
    };
  }
}

/**
 * Reads the real on-chain STRK ERC-20 testnet balance for any Starknet Sepolia account address.
 */
export async function getSepoliaStrkBalance(address: string): Promise<{
  address: string;
  balanceStrk: number;
  rawWei: string;
  rpcHost: string;
  blockTag: string;
}> {
  if (!isValidStarknetHex(address)) {
    throw new Error('Invalid Starknet Sepolia address format.');
  }
  const normalized = normalizeStarknetHex(address);
  const { result, rpcHost } = await callSepoliaRpc<string[]>('starknet_call', {
    request: {
      contract_address: SEPOLIA_STRK_ERC20_ADDRESS,
      entry_point_selector: BALANCE_OF_SELECTOR,
      calldata: [normalized],
    },
    block_id: 'latest',
  });

  // Starknet uint256 is returned as [low, high]
  const low = BigInt(result?.[0] || '0x0');
  const high = BigInt(result?.[1] || '0x0');
  const wei = low + (high << 128n);
  const whole = wei / 10n ** 18n;
  const frac = Number((wei % 10n ** 18n) / 10n ** 14n) / 10000;

  return {
    address: normalized,
    balanceStrk: Number((Number(whole) + frac).toFixed(4)),
    rawWei: wei.toString(),
    rpcHost,
    blockTag: 'latest',
  };
}

/**
 * Looks up a live transaction receipt on Starknet Sepolia Testnet.
 */
export async function getSepoliaTxReceipt(txHash: string): Promise<{
  found: boolean;
  executionStatus?: string;
  finalityStatus?: string;
  blockNumber?: number;
  blockHash?: string;
  explorerUrl: string;
}> {
  if (!isValidStarknetHex(txHash)) {
    throw new Error('Invalid Starknet transaction hash.');
  }
  const normalized = normalizeStarknetHex(txHash);
  const explorerUrl = `https://sepolia.voyager.online/tx/${normalized}`;

  try {
    const { result } = await callSepoliaRpc<{
      execution_status?: string;
      finality_status?: string;
      block_number?: number;
      block_hash?: string;
    }>('starknet_getTransactionReceipt', { transaction_hash: normalized });

    return {
      found: true,
      executionStatus: result.execution_status,
      finalityStatus: result.finality_status,
      blockNumber: result.block_number,
      blockHash: result.block_hash,
      explorerUrl,
    };
  } catch {
    return {
      found: false,
      explorerUrl,
    };
  }
}
