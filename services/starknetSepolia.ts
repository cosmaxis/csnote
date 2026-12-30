import { StarknetIntegrityBatch } from '../types';
import { authFetch } from './firebase';

export interface SepoliaLiveStatus {
  online: boolean;
  network: string;
  chainId: string;
  blockNumber: number | null;
  blockHash: string | null;
  rpcHost: string | null;
  latencyMs: number;
  fetchedAt: number;
  error?: string;
}

export interface SepoliaBalanceResponse {
  address: string;
  balanceStrk: number;
  rawWei: string;
  rpcHost: string;
  blockTag: string;
}

export interface ConnectedStarknetWallet {
  address: string;
  providerName: string;
  chainId: string;
  signAnchorRoot?: (merkleRoot: string, blockNumber: number) => Promise<{ txHash?: string; signature?: string[] }>;
  invokeAnchorOnSepoliaContract?: (
    merkleRoot: string,
    leafCount: number,
    contractAddress: string
  ) => Promise<{ txHash: string }>;
  /** SNIP-12 typed-data signature over the SNIP-29 outside-execution payload returned by the paymaster. */
  signPaymasterTypedData?: (typedData: unknown) => Promise<{ signature: string[] }>;
}

interface InjectedStarknetWallet {
  id?: string;
  name?: string;
  selectedAddress?: string;
  isConnected?: boolean;
  enable?: (opts?: { starknetVersion?: string }) => Promise<string[]>;
  request?: (args: { type: string; params?: unknown }) => Promise<unknown>;
  account?: {
    address?: string;
    signMessage?: (typedData: unknown) => Promise<string[]>;
    execute?: (calls: unknown) => Promise<{ transaction_hash?: string }>;
  };
  provider?: {
    chainId?: string;
  };
}

declare global {
  interface Window {
    starknet?: InjectedStarknetWallet;
    starknet_argentX?: InjectedStarknetWallet;
    starknet_braavos?: InjectedStarknetWallet;
    starknet_bramble?: InjectedStarknetWallet;
  }
}

export function detectInjectedStarknetWallets(): Array<{
  id: string;
  name: string;
  wallet: InjectedStarknetWallet;
}> {
  if (typeof window === 'undefined') return [];
  const found: Array<{ id: string; name: string; wallet: InjectedStarknetWallet }> = [];

  if (window.starknet_bramble) {
    found.push({ id: 'bramble', name: 'Bramble Wallet', wallet: window.starknet_bramble });
  }
  if (window.starknet_argentX) {
    found.push({ id: 'argentX', name: 'Argent X', wallet: window.starknet_argentX });
  }
  if (window.starknet_braavos) {
    found.push({ id: 'braavos', name: 'Braavos', wallet: window.starknet_braavos });
  }
  if (window.starknet && found.length === 0) {
    found.push({
      id: window.starknet.id || 'starknet',
      name: window.starknet.name || 'Starknet Wallet',
      wallet: window.starknet,
    });
  }
  return found;
}

export async function connectSepoliaBrowserWallet(): Promise<ConnectedStarknetWallet> {
  const wallets = detectInjectedStarknetWallets();
  if (wallets.length === 0) {
    throw new Error(
      'No Starknet browser wallet detected (Argent X, Braavos, or Bramble). You can still paste any Starknet Sepolia 0x address to read live testnet STRK balance and anchor SLH-DSA block-bound proofs.'
    );
  }

  const chosen = wallets[0];
  const provider = chosen.wallet;

  let address = provider.selectedAddress || provider.account?.address || '';

  if (typeof provider.enable === 'function') {
    const accounts = await provider.enable({ starknetVersion: 'v5' });
    if (Array.isArray(accounts) && accounts[0]) {
      address = accounts[0];
    }
  } else if (typeof provider.request === 'function') {
    const accounts = (await provider.request({ type: 'wallet_requestAccounts' })) as string[];
    if (Array.isArray(accounts) && accounts[0]) {
      address = accounts[0];
    }
  }

  if (!address) {
    throw new Error(`${chosen.name} did not return a Starknet Sepolia account address.`);
  }

  return {
    address,
    providerName: chosen.name,
    chainId: provider.provider?.chainId || 'SN_SEPOLIA',
    signAnchorRoot: async (merkleRoot: string, blockNumber: number) => {
      // Request human-readable SNIP-12 typed data signature from user's Starknet Sepolia wallet
      const typedData = {
        types: {
          StarkNetDomain: [
            { name: 'name', type: 'felt' },
            { name: 'version', type: 'felt' },
            { name: 'chainId', type: 'felt' },
          ],
          MerkleAnchor: [
            { name: 'merkleRoot', type: 'felt' },
            { name: 'sepoliaBlock', type: 'felt' },
          ],
        },
        primaryType: 'MerkleAnchor',
        domain: {
          name: 'CosmaxisLattis',
          version: '1',
          chainId: 'SN_SEPOLIA',
        },
        message: {
          merkleRoot: merkleRoot.slice(0, 63),
          sepoliaBlock: String(blockNumber),
        },
      };

      if (typeof provider.account?.signMessage === 'function') {
        const signature = await provider.account.signMessage(typedData);
        return { signature };
      }
      if (typeof provider.request === 'function') {
        const signature = (await provider.request({
          type: 'wallet_signTypedData',
          params: typedData,
        })) as string[];
        return { signature };
      }
      return {};
    },
    invokeAnchorOnSepoliaContract: async (
      merkleRoot: string,
      leafCount: number,
      contractAddress: string
    ) => {
      const cleanContract = contractAddress.trim();
      if (!/^0x[0-9a-fA-F]{1,64}$/.test(cleanContract)) {
        throw new Error('Invalid Starknet Sepolia registry contract address.');
      }
      // Fit SHA-256 hex digest safely inside felt252 (< 2^251) by taking 62 hex chars (248 bits)
      const feltRoot = `0x${merkleRoot.replace(/^0x/i, '').slice(0, 62)}`;
      const call = {
        contractAddress: cleanContract,
        entrypoint: 'anchor_merkle_root',
        calldata: [feltRoot, String(Math.max(1, Math.floor(leafCount)))],
      };

      if (typeof provider.account?.execute === 'function') {
        const res = await provider.account.execute([call]);
        if (res?.transaction_hash) {
          return { txHash: res.transaction_hash };
        }
      }

      if (typeof provider.request === 'function') {
        const res = (await provider.request({
          type: 'wallet_addInvokeTransaction',
          params: {
            calls: [
              {
                contract_address: cleanContract,
                entry_point: 'anchor_merkle_root',
                calldata: call.calldata,
              },
            ],
          },
        })) as { transaction_hash?: string } | undefined;
        if (res?.transaction_hash) {
          return { txHash: res.transaction_hash };
        }
      }

      throw new Error(`${chosen.name} did not return a Starknet transaction hash.`);
    },
    signPaymasterTypedData: async (typedData: unknown) => {
      let signature: unknown;
      if (typeof provider.account?.signMessage === 'function') {
        signature = await provider.account.signMessage(typedData);
      } else if (typeof provider.request === 'function') {
        signature = await provider.request({ type: 'wallet_signTypedData', params: typedData });
      }
      if (!Array.isArray(signature) || signature.length === 0) {
        throw new Error(`${chosen.name} did not return a typed-data signature.`);
      }
      return { signature: signature.map(String) };
    },
  };
}

export async function fetchSepoliaNetworkStatus(forceRefresh = false): Promise<SepoliaLiveStatus> {
  const url = forceRefresh ? '/api/starknet/sepolia/status?refresh=1' : '/api/starknet/sepolia/status';
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error('Failed to fetch Starknet Sepolia status.');
  }
  return res.json();
}

export async function fetchSepoliaStrkBalance(address: string): Promise<SepoliaBalanceResponse> {
  const res = await fetch(`/api/starknet/sepolia/balance?address=${encodeURIComponent(address)}`);
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data?.error || 'Failed to read Sepolia STRK balance.');
  }
  return data;
}

export async function persistStarknetBatchToCloud(
  batch: StarknetIntegrityBatch,
  deviceId?: string
): Promise<void> {
  const headers: Record<string, string> = {};
  if (deviceId) headers['x-lattis-device-id'] = deviceId;
  const res = await authFetch('/api/starknet/sepolia/anchor', {
    method: 'POST',
    headers,
    body: JSON.stringify(batch),
  });
  if (!res.ok) {
    throw new Error('Failed to save Starknet batch to PostgreSQL.');
  }
}

export async function loadPersistedStarknetBatches(): Promise<StarknetIntegrityBatch[]> {
  const res = await authFetch('/api/starknet/sepolia/batches', { method: 'GET' });
  if (!res.ok) {
    throw new Error('Failed to load Starknet batches from PostgreSQL.');
  }
  const data = await res.json();
  const rows = Array.isArray(data.batches) ? data.batches : [];
  return rows.map((row: Record<string, unknown>) => ({
    batchId: String(row.batchId),
    merkleRoot: String(row.merkleRoot),
    leafCount: Number(row.leafCount || 0),
    anchoredAt: Number(row.anchoredAtMs || Date.now()),
    txHash: String(row.txHash || ''),
    network: String(row.network || 'Starknet Sepolia Testnet'),
    algorithm: String(row.algorithm || 'ML-KEM-768 + SLH-DSA + ZK-STARK Merkle'),
    strkFee: Number(row.strkFee || 0),
    sponsoredByPaymaster: Boolean(row.sponsoredByPaymaster),
    proofs: (row.proofsJson as StarknetIntegrityBatch['proofs']) || {},
    sepoliaBlockNumber:
      typeof row.sepoliaBlockNumber === 'number' ? row.sepoliaBlockNumber : undefined,
    sepoliaBlockHash: typeof row.sepoliaBlockHash === 'string' ? row.sepoliaBlockHash : undefined,
    anchorMode:
      row.anchorMode === 'sepolia_wallet_tx' || row.anchorMode === 'sepolia_paymaster_tx'
        ? row.anchorMode
        : 'sepolia_block_bound',
    explorerUrl: typeof row.explorerUrl === 'string' ? row.explorerUrl : undefined,
    pqSignatureAlg: typeof row.pqSignatureAlg === 'string' ? row.pqSignatureAlg : undefined,
    pqSignatureHex: typeof row.pqSignatureHex === 'string' ? row.pqSignatureHex : undefined,
    pqPublicKeyHex: typeof row.pqPublicKeyHex === 'string' ? row.pqPublicKeyHex : undefined,
    signerAddress: typeof row.signerAddress === 'string' ? row.signerAddress : undefined,
  }));
}
