import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ANCHOR_MERKLE_ROOT_SELECTOR,
  validateResolvedPaymasterHost,
  buildPaymasterTransaction,
  executePaymasterTransaction,
  getPaymasterStatus,
  getPaymasterTrackingStatus,
  isValidFelt,
  merkleRootToFelt,
  parsePaymasterBuildRequest,
  parsePaymasterExecuteRequest,
  parsePaymasterNetwork,
  leafCountToFelt,
  validateSignedOutsideExecutionCalls,
  PaymasterError,
  resolvePaymasterApiKey,
  resolvePaymasterEndpoint,
  STARKNET_CHAIN_IDS,
  toSnip29BuildParams,
  toSnip29ExecuteParams,
  validateAnchorOnlyCalls,
  verifyRegistryRoot,
  type PaymasterCall,
} from './starknetPaymaster.ts';

const REGISTRY = '0x123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const ACCOUNT = '0x00000000000000000000000000000000000000000000000000000000000000aa';
const ROOT_FELT = '0xf884f4b11b56b146f394fed518119711d753876ae0f837fe1da5abdeae3871';
const SEPOLIA_ENV = {
  STARKNET_PAYMASTER_SEPOLIA_URL: 'https://paymaster.example.test/rpc',
  STARKNET_PAYMASTER_SEPOLIA_API_KEY: 'secret',
  STARKNET_SEPOLIA_REGISTRY_ADDRESS: REGISTRY,
};
const anchorCall = (over: Partial<PaymasterCall> = {}): PaymasterCall => ({
  to: REGISTRY,
  selector: ANCHOR_MERKLE_ROOT_SELECTOR,
  calldata: [ROOT_FELT, '0x2'],
  ...over,
});

test('Starknet chain IDs and anchor selector match the deployed contract', () => {
  // sn_keccak("SN_SEPOLIA") = 0x534e5f5345504f4c4941, sn_keccak("SN_MAIN") = 0x534e5f4d41494e
  assert.equal(STARKNET_CHAIN_IDS.sepolia, '0x534e5f5345504f4c4941');
  assert.equal(STARKNET_CHAIN_IDS.mainnet, '0x534e5f4d41494e');
  // sn_keccak("anchor_merkle_root"), the entry point in contracts/src/lattis_integrity_registry.cairo
  assert.equal(ANCHOR_MERKLE_ROOT_SELECTOR, '0x2f884f4b11b56b146f394fed518119711d753876ae0f837fe1da5abdeae3871');
  assert.match(ANCHOR_MERKLE_ROOT_SELECTOR, /^0x[0-9a-f]{1,63}$/);
  assert.equal(isValidFelt(ANCHOR_MERKLE_ROOT_SELECTOR), true);
});

test('felt and merkle-root validation', () => {
  assert.equal(isValidFelt('0x0'), true);
  assert.equal(isValidFelt('0x' + 'f'.repeat(63)), true);
  assert.equal(isValidFelt('0x' + 'f'.repeat(64)), false, 'felt252 has at most 63 hex digits');
  assert.equal(isValidFelt('0x00'), false);
  assert.equal(isValidFelt('12'), false);
  assert.equal(isValidFelt('0xzz'), false);
  assert.equal(parsePaymasterNetwork(undefined), 'sepolia');
  assert.equal(parsePaymasterNetwork('MAINNET'), 'mainnet');
  assert.equal(parsePaymasterNetwork('goerli'), null);

  const sha = '0x' + 'f884f4b1'.repeat(8);
  assert.equal(sha.length, 2 + 64);
  assert.equal(merkleRootToFelt(sha), `0x${'f884f4b1'.repeat(8).slice(0, 62)}`);
  assert.equal(merkleRootToFelt('0x00' + 'ab'.repeat(31)).startsWith('0x00'), false);
  assert.equal(merkleRootToFelt('0x00' + 'ab'.repeat(31)), `0x${'ab'.repeat(30)}`);
  assert.throws(() => merkleRootToFelt('0x' + '0'.repeat(64)), /./);
  assert.throws(() => merkleRootToFelt('0xabc'), /merkleRoot/);
  assert.throws(() => merkleRootToFelt('not-hex-at-all'), /merkleRoot/);
});

test('paymaster endpoint allowlist', () => {
  const ok = resolvePaymasterEndpoint('sepolia', SEPOLIA_ENV);
  assert.equal(ok.configured, true);
  assert.equal(ok.url, 'https://paymaster.example.test/rpc');

  for (const url of [
    'http://paymaster.example.test/rpc',
    'https://user:pw@paymaster.example.test/rpc',
    'https://localhost/rpc',
    'https://127.0.0.1/rpc',
    'https://[::1]/rpc',
    'https://10.0.0.1/rpc',
    'https://169.254.169.254/rpc',
    'https://192.168.1.5/rpc',
    'https://rpc.local/rpc',
    'https://rpc.internal/rpc',
    'not a url',
  ]) {
    const res = resolvePaymasterEndpoint('sepolia', { STARKNET_PAYMASTER_SEPOLIA_URL: url });
    assert.equal(res.configured, false, url);
    assert.equal(res.url, '');
  }
  const unlisted = resolvePaymasterEndpoint('sepolia', {
    ...SEPOLIA_ENV,
    STARKNET_PAYMASTER_ALLOWED_HOSTS: 'other.example.test',
  });
  assert.equal(unlisted.configured, false);
  const listed = resolvePaymasterEndpoint('sepolia', {
    ...SEPOLIA_ENV,
    STARKNET_PAYMASTER_ALLOWED_HOSTS: 'other.example.test, paymaster.example.test',
  });
  assert.equal(listed.configured, true);

  // Query parameters used for auth/routing must survive normalization.
  const withQuery = resolvePaymasterEndpoint('sepolia', {
    STARKNET_PAYMASTER_SEPOLIA_URL: 'https://paymaster.example.test/rpc?api-key=test&network=sepolia',
  });
  assert.equal(withQuery.configured, true);
  assert.equal(withQuery.url, 'https://paymaster.example.test/rpc?api-key=test&network=sepolia');
  assert.equal(getPaymasterStatus('sepolia', { STARKNET_PAYMASTER_SEPOLIA_URL: 'https://paymaster.example.test/rpc?api-key=test' }).endpointHost, 'paymaster.example.test');

  // Mainnet and Sepolia are separate configuration slots.
  assert.equal(resolvePaymasterEndpoint('mainnet', SEPOLIA_ENV).configured, false);
  assert.equal(resolvePaymasterApiKey('sepolia', SEPOLIA_ENV), 'secret');
  assert.equal(resolvePaymasterApiKey('mainnet', SEPOLIA_ENV), '');
  const status = getPaymasterStatus('sepolia', SEPOLIA_ENV);
  assert.deepEqual(status, {
    network: 'sepolia',
    chainId: STARKNET_CHAIN_IDS.sepolia,
    configured: true,
    endpointHost: 'paymaster.example.test',
    hasApiKey: true,
  });
  // The status object never contains the key.
  assert.equal(JSON.stringify(status).includes('secret'), false);
});

test('anchor-only call validation is locked to the configured registry', () => {
  assert.doesNotThrow(() => validateAnchorOnlyCalls('sepolia', [anchorCall()], SEPOLIA_ENV));
  assert.doesNotThrow(() => validateAnchorOnlyCalls('sepolia', [anchorCall(), anchorCall()], SEPOLIA_ENV));
  assert.throws(
    () => validateAnchorOnlyCalls('sepolia', [anchorCall()], {}),
    (e: unknown) => e instanceof PaymasterError && e.code === 'PAYMASTER_REGISTRY_UNCONFIGURED' && e.status === 503
  );
  const cases: Array<[PaymasterCall, string]> = [
    [anchorCall({ to: '0x0badbadbadbadbadbadbadbadbadbadbadbadbadbadbadbadbadbadbadbadbad' }), 'PAYMASTER_CALL_NOT_ALLOWED'],
    [anchorCall({ selector: '0x1234' }), 'PAYMASTER_CALL_NOT_ALLOWED'],
    [anchorCall({ calldata: [ROOT_FELT] }), 'PAYMASTER_CALL_NOT_ALLOWED'],
    [anchorCall({ calldata: [ROOT_FELT, '0x1', '0x2'] }), 'PAYMASTER_CALL_NOT_ALLOWED'],
    [anchorCall({ calldata: ['0x0', '0x1'] }), 'INVALID_CALLS'],
    [anchorCall({ calldata: [ROOT_FELT, '0x0'] }), 'INVALID_CALLS'],
    [anchorCall({ calldata: [ROOT_FELT, '0x100000000'] }), 'INVALID_CALLS'],
  ];
  for (const [call, code] of cases) {
    assert.throws(
      () => validateAnchorOnlyCalls('sepolia', [call], SEPOLIA_ENV),
      (e: unknown) => e instanceof PaymasterError && e.code === code,
      JSON.stringify(call)
    );
  }
});

test('SNIP-29 build request parsing (flat and raw JSON-RPC shapes)', () => {
  const flat = parsePaymasterBuildRequest({
    network: 'sepolia',
    userAddress: ACCOUNT,
    calls: [anchorCall()],
    feeMode: { mode: 'sponsored' },
    timeBounds: { executeAfter: 100, executeBefore: 200 },
  });
  assert.deepEqual(toSnip29BuildParams(flat), {
    transaction: {
      type: 'invoke',
      invoke: { user_address: ACCOUNT, calls: [anchorCall()] },
    },
    parameters: {
      version: '0x1',
      fee_mode: { mode: 'sponsored' },
      time_bounds: { execute_after: '100', execute_before: '200' },
    },
  });

  const raw = parsePaymasterBuildRequest({
    network: 'mainnet',
    transaction: { type: 'invoke', invoke: { user_address: ACCOUNT, calls: [anchorCall()] } },
    parameters: { version: '0x1', fee_mode: { mode: 'default', gas_token: '0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d' } },
  });
  assert.equal(raw.network, 'mainnet');
  assert.deepEqual(raw.feeMode, {
    mode: 'default',
    gasToken: '0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d',
  });
  assert.deepEqual(toSnip29BuildParams(raw).parameters, {
    version: '0x1',
    fee_mode: { mode: 'default', gas_token: '0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d' },
  });

  const invalid: Array<[string, unknown, string]> = [
    ['not object', null, 'INVALID_REQUEST'],
    ['array', [], 'INVALID_REQUEST'],
    ['bad network', { network: 'devnet', userAddress: ACCOUNT, calls: [anchorCall()], feeMode: { mode: 'sponsored' } }, 'INVALID_NETWORK'],
    ['bad address', { network: 'sepolia', userAddress: '0xzz', calls: [anchorCall()], feeMode: { mode: 'sponsored' } }, 'INVALID_ADDRESS'],
    ['no calls', { network: 'sepolia', userAddress: ACCOUNT, calls: [], feeMode: { mode: 'sponsored' } }, 'INVALID_CALLS'],
    ['bad fee', { network: 'sepolia', userAddress: ACCOUNT, calls: [anchorCall()], feeMode: { mode: 'free' } }, 'INVALID_FEE_MODE'],
    [
      'default without token',
      { network: 'sepolia', userAddress: ACCOUNT, calls: [anchorCall()], feeMode: { mode: 'default' } },
      'INVALID_FEE_MODE',
    ],
    [
      'bad bounds',
      { network: 'sepolia', userAddress: ACCOUNT, calls: [anchorCall()], feeMode: { mode: 'sponsored' }, timeBounds: { executeAfter: 5, executeBefore: 5 } },
      'INVALID_TIME_BOUNDS',
    ],
    ['deploy tx', { network: 'sepolia', transaction: { type: 'deploy' }, parameters: {} }, 'UNSUPPORTED_TRANSACTION_TYPE'],
    [
      'bad params version',
      { network: 'sepolia', transaction: { type: 'invoke', invoke: { user_address: ACCOUNT, calls: [anchorCall()] } }, parameters: { version: '0x2' } },
      'UNSUPPORTED_PARAMETERS_VERSION',
    ],
  ];
  for (const [label, body, code] of invalid) {
    assert.throws(
      () => parsePaymasterBuildRequest(body),
      (e: unknown) => e instanceof PaymasterError && e.code === code && e.status === 400,
      label
    );
  }
});

test('SNIP-29 execute request parsing checks chain, signature, and typed data', () => {
  const typedData = {
    types: { OutsideExecution: [] },
    primaryType: 'OutsideExecution',
    domain: { name: 'Account.execute_from_outside', version: '2', chainId: STARKNET_CHAIN_IDS.sepolia },
    message: {},
  };
  const parsed = parsePaymasterExecuteRequest({
    network: 'sepolia',
    userAddress: ACCOUNT,
    typedData,
    signature: ['0x1', '0x2'],
    parameters: { version: '0x1' },
  });
  assert.deepEqual(toSnip29ExecuteParams(parsed), {
    transaction: {
      type: 'invoke',
      invoke: { user_address: ACCOUNT, typed_data: typedData, signature: ['0x1', '0x2'] },
    },
    parameters: { version: '0x1' },
  });

  const invalid: Array<[string, unknown, string]> = [
    ['empty signature', { network: 'sepolia', userAddress: ACCOUNT, typedData, signature: [] }, 'INVALID_SIGNATURE'],
    ['bad signature felt', { network: 'sepolia', userAddress: ACCOUNT, typedData, signature: ['0x1', 'sig'] }, 'INVALID_SIGNATURE'],
    ['missing typed data', { network: 'sepolia', userAddress: ACCOUNT, typedData: null, signature: ['0x1'] }, 'INVALID_TYPED_DATA'],
    [
      'typed data without domain',
      { network: 'sepolia', userAddress: ACCOUNT, typedData: { types: {}, primaryType: 'OutsideExecution' }, signature: ['0x1'] },
      'INVALID_TYPED_DATA',
    ],
    [
      'chain mismatch',
      {
        network: 'sepolia',
        userAddress: ACCOUNT,
        typedData: { ...typedData, domain: { ...typedData.domain, chainId: STARKNET_CHAIN_IDS.mainnet } },
        signature: ['0x1'],
      },
      'CHAIN_MISMATCH',
    ],
    ['bad parameters', { network: 'sepolia', userAddress: ACCOUNT, typedData, signature: ['0x1'], parameters: [] }, 'INVALID_PARAMETERS'],
  ];
  for (const [label, body, code] of invalid) {
    assert.throws(
      () => parsePaymasterExecuteRequest(body),
      (e: unknown) => e instanceof PaymasterError && e.code === code,
      label
    );
  }

  // SNIP-12 shortstring chain IDs are valid representations of the same chain, and the original
  // signed typedData is forwarded unchanged.
  for (const [chainId, network] of [['SN_SEPOLIA', 'sepolia'], ['SN_MAIN', 'mainnet']] as const) {
    const body = {
      network,
      userAddress: ACCOUNT,
      typedData: { ...typedData, domain: { ...typedData.domain, chainId } },
      signature: ['0x1'],
    };
    const parsed = parsePaymasterExecuteRequest(body);
    assert.equal(parsed.typedData.domain.chainId, chainId);
    assert.equal(parsed.network, network);
    const params = toSnip29ExecuteParams(parsed);
    assert.equal(params.transaction.type, 'invoke');
    const invoke = params.transaction.invoke;
    assert.ok(invoke && typeof invoke === "object" && "typed_data" in invoke);
    const forwarded = invoke.typed_data;
    assert.ok(forwarded && typeof forwarded === "object" && "domain" in forwarded);
    const domain = forwarded.domain;
    assert.ok(domain && typeof domain === "object" && "chainId" in domain);
    assert.equal(domain.chainId, chainId);
  }
  // Shortstring of the other chain is still rejected.
  assert.throws(
    () => parsePaymasterExecuteRequest({
      network: 'sepolia',
      userAddress: ACCOUNT,
      typedData: { ...typedData, domain: { ...typedData.domain, chainId: 'SN_MAIN' } },
      signature: ['0x1'],
    }),
    (e: unknown) => e instanceof PaymasterError && e.code === 'CHAIN_MISMATCH'
  );
});

test('paymaster client calls the SNIP-29 methods with bearer auth and validates responses', async () => {
  const calls: Array<{ url: string; method: string; auth: string | null; params: unknown[] }> = [];
  const fakeFetch = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { method: string; params: unknown[] };
    calls.push({
      url,
      method: body.method,
      auth: new Headers(init.headers).get('authorization'),
      params: body.params,
    });
    if (body.method === 'paymaster_buildTransaction') {
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: {
            type: 'invoke',
            typed_data: { types: {}, primaryType: 'OutsideExecution', domain: { chainId: STARKNET_CHAIN_IDS.sepolia } },
            parameters: { version: '0x1' },
            fee: { estimated_fee_in_strk: '0x1' },
          },
        }),
        { status: 200 }
      );
    }
    if (body.method === 'paymaster_executeTransaction') {
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: 1, result: { transaction_hash: '0xabc', tracking_id: '0x77' } }),
        { status: 200 }
      );
    }
    if (body.method === 'paymaster_trackingIdToLatestHash') {
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: 1, result: { transaction_hash: '0xabc', status: 'accepted' } }),
        { status: 200 }
      );
    }
    return new Response('{}', { status: 200 });
  }) as unknown as typeof fetch;

  const opts = { env: SEPOLIA_ENV, fetchImpl: fakeFetch };
  const req = parsePaymasterBuildRequest({
    network: 'sepolia',
    userAddress: ACCOUNT,
    calls: [anchorCall()],
    feeMode: { mode: 'sponsored' },
  });
  const built = await buildPaymasterTransaction(req, opts);
  assert.equal(built.type, 'invoke');
  assert.equal(built.fee?.estimated_fee_in_strk, '0x1');
  assert.equal(calls[0].method, 'paymaster_buildTransaction');
  assert.equal(calls[0].auth, 'Bearer secret');
  assert.equal(calls[0].url, SEPOLIA_ENV.STARKNET_PAYMASTER_SEPOLIA_URL);

  const exec = await executePaymasterTransaction(
    parsePaymasterExecuteRequest({
      network: 'sepolia',
      userAddress: ACCOUNT,
      typedData: built.typedData,
      signature: ['0x1'],
      parameters: built.parameters,
    }),
    opts
  );
  assert.deepEqual(exec, { transactionHash: '0xabc', trackingId: '0x77', network: 'sepolia' });

  const tracked = await getPaymasterTrackingStatus('sepolia', '0x77', {
    ...opts,
    receiptCall: async () => ({ execution_status: 'SUCCEEDED', finality_status: 'ACCEPTED_ON_L2' }),
  });
  assert.deepEqual(tracked, {
    transactionHash: '0xabc',
    status: 'accepted',
    network: 'sepolia',
    executionStatus: 'SUCCEEDED',
    finalityStatus: 'ACCEPTED_ON_L2',
  });
  // Tracking acceptance alone is not success: a missing/reverted receipt is distinguishable.
  const reverted = await getPaymasterTrackingStatus('sepolia', '0x77', {
    ...opts,
    receiptCall: async () => ({ execution_status: 'REVERTED' }),
  });
  assert.equal(reverted.executionStatus, 'REVERTED');
  const noReceipt = await getPaymasterTrackingStatus('sepolia', '0x77', {
    ...opts,
    receiptCall: async () => {
      throw new Error('receipt not available');
    },
  });
  assert.equal(noReceipt.executionStatus, undefined);

  // Unconfigured network fails closed with 503.
  await assert.rejects(
    () => buildPaymasterTransaction(req, { env: {} }),
    (e: unknown) => e instanceof PaymasterError && e.code === 'PAYMASTER_UNCONFIGURED' && e.status === 503
  );

  // Malformed paymaster responses are rejected as 502 rather than trusted.
  const badResponses = [
    { jsonrpc: '2.0', id: 1, result: { type: 'invoke' } }, // missing typed_data
    { jsonrpc: '2.0', id: 1, result: { type: 'transfer', typed_data: {} } }, // unsupported type
    { jsonrpc: '2.0', id: 1, result: [] },
  ];
  for (const payload of badResponses) {
    const badFetch = (async () => new Response(JSON.stringify(payload), { status: 200 })) as unknown as typeof fetch;
    await assert.rejects(
      () => buildPaymasterTransaction(req, { env: SEPOLIA_ENV, fetchImpl: badFetch }),
      (e: unknown) => e instanceof PaymasterError && e.status === 502
    );
  }
});

test('verifyRegistryRoot maps contract getters to found/absent and rejects bad input', async () => {
  const calls: Array<{ method: string; params: unknown }> = [];
  const rpcCall = async <T>(method: string, params: unknown): Promise<T> => {
    calls.push({ method, params });
    const entry = (params as { request: { entry_point_selector: string } }).request.entry_point_selector;
    if (entry === '0x186f3593cdf6b3ebda2d5af49c7820f212cadc47c1768bdd73951372cc70e60') {
      return ['0x69000000', '0x0'] as T;
    }
    if (entry === '0x3e5d1964b75859c72c5ec8b4e1437cfb7e180e40f2be7c726ecfda235fe00ff') {
      return ['0x2'] as T;
    }
    throw new Error('unexpected selector');
  };
  const result = await verifyRegistryRoot({
    network: 'sepolia',
    contractAddress: REGISTRY,
    merkleRoot: '0x' + 'ab'.repeat(32),
    owner: ACCOUNT,
    rpcCall,
  });
  assert.equal(result.found, true);
  assert.equal(result.anchoredAt, 0x69000000);
  assert.equal(result.leafCount, 2);
  assert.equal(result.feltRoot, '0x' + 'ab'.repeat(31));
  assert.equal(result.explorerUrl, `https://sepolia.voyager.online/contract/${REGISTRY}`);
  assert.equal(calls.length, 2);

  // Mainnet explorer differs.
  const mainnet = await verifyRegistryRoot({
    network: 'mainnet',
    contractAddress: REGISTRY,
    merkleRoot: '0x' + 'ab'.repeat(32),
    owner: ACCOUNT,
    rpcCall: async <T>() => ['0x0'] as T,
  });
  assert.equal(mainnet.found, false);
  assert.equal(mainnet.leafCount, 0);
  assert.match(mainnet.explorerUrl, /^https:\/\/voyager\.online\/contract\//);

  for (const [label, args, code] of [
    ['bad contract', { network: 'sepolia', contractAddress: '0xzz', merkleRoot: '0x' + 'ab'.repeat(32), owner: ACCOUNT }, 'INVALID_CONTRACT'],
    ['missing owner', { network: 'sepolia', contractAddress: REGISTRY, merkleRoot: '0x' + 'ab'.repeat(32) }, 'INVALID_ADDRESS'],
    ['bad owner', { network: 'sepolia', contractAddress: REGISTRY, merkleRoot: '0x' + 'ab'.repeat(32), owner: 'bob' }, 'INVALID_ADDRESS'],
    ['bad network', { network: 'devnet', contractAddress: REGISTRY, merkleRoot: '0x' + 'ab'.repeat(32), owner: ACCOUNT }, 'INVALID_NETWORK'],
  ] as Array<[string, Parameters<typeof verifyRegistryRoot>[0], string]>) {
    await assert.rejects(
      () => verifyRegistryRoot({ ...args, rpcCall }),
      (e: unknown) => e instanceof PaymasterError && e.code === code,
      label
    );
  }
});

test('DNS-resolved paymaster hostnames are rejected when they resolve to private or reserved IPs', async () => {
  const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
  const privateLookup = async () => [
    { address: '93.184.216.34', family: 4 },
    { address: '127.0.0.1', family: 4 },
  ];
  const metadataLookup = async () => [{ address: '169.254.169.254', family: 4 }];
  const v6PrivateLookup = async () => [{ address: 'fd00::1', family: 6 }];
  const failingLookup = async () => {
    throw new Error('ENOTFOUND');
  };

  assert.equal((await validateResolvedPaymasterHost('paymaster.example.test', publicLookup)).ok, true);
  assert.equal((await validateResolvedPaymasterHost('rebind.example.test', privateLookup)).ok, false);
  assert.equal((await validateResolvedPaymasterHost('metadata.example.test', metadataLookup)).ok, false);
  assert.equal((await validateResolvedPaymasterHost('ula.example.test', v6PrivateLookup)).ok, false);
  assert.equal((await validateResolvedPaymasterHost('missing.example.test', failingLookup)).ok, false);
  // IP literals are checked without DNS.
  assert.equal((await validateResolvedPaymasterHost('127.0.0.1', publicLookup)).ok, false);
  assert.equal((await validateResolvedPaymasterHost('::1', publicLookup)).ok, false);
  assert.equal((await validateResolvedPaymasterHost('93.184.216.34', failingLookup)).ok, true);
});

test('paymaster RPC refuses a hostname that resolves to a private address and caps streamed responses', async () => {
  const req = parsePaymasterBuildRequest({
    network: 'sepolia',
    userAddress: ACCOUNT,
    calls: [anchorCall()],
    feeMode: { mode: 'sponsored' },
  });
  const dnsPrivate = async () => [{ address: '127.0.0.1', family: 4 }];
  let fetched = 0;
  const fakeFetch = (async () => {
    fetched += 1;
    return new Response('{}', { status: 200 });
  }) as unknown as typeof fetch;
  await assert.rejects(
    () => buildPaymasterTransaction(req, { env: SEPOLIA_ENV, fetchImpl: fakeFetch, dnsLookup: dnsPrivate }),
    (e: unknown) => e instanceof PaymasterError && e.code === 'PAYMASTER_BLOCKED_HOST' && e.status === 502
  );
  assert.equal(fetched, 0, 'no request may be sent to a host resolving to a private address');

  // A hostname resolving to a public address is allowed.
  const dnsPublic = async () => [{ address: '93.184.216.34', family: 4 }];
  const publicFetch = (async () =>
    new Response(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        result: { type: 'invoke', typed_data: { types: {}, primaryType: 'OutsideExecution', domain: {} } },
      }),
      { status: 200 }
    )) as unknown as typeof fetch;
  const ok = await buildPaymasterTransaction(req, { env: SEPOLIA_ENV, fetchImpl: publicFetch, dnsLookup: dnsPublic });
  assert.equal(ok.type, 'invoke');

  // A streamed oversized response is aborted by the byte cap.
  const bigChunk = new Uint8Array(100 * 1024).fill(0x78); // 'x'
  let pulled = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulled += 1;
      if (pulled > 20) {
        controller.close();
        return;
      }
      controller.enqueue(bigChunk);
    },
  });
  const hugeFetch = (async () => new Response(stream, { status: 200 })) as unknown as typeof fetch;
  await assert.rejects(
    () => buildPaymasterTransaction(req, { env: SEPOLIA_ENV, fetchImpl: hugeFetch }),
    (e: unknown) => e instanceof PaymasterError && e.code === 'PAYMASTER_TOO_LARGE'
  );
  assert.ok(pulled <= 7, `should stop reading soon after 512 KiB (pulled ${pulled} chunks)`);
});

test('execute policy validates signed outside-execution calls against the registry', () => {
  const call = anchorCall();
  const v2TypedData = {
    types: {},
    primaryType: 'OutsideExecution',
    domain: { chainId: STARKNET_CHAIN_IDS.sepolia },
    message: { Calls: [{ To: call.to, Selector: call.selector, Calldata: call.calldata }] },
  };
  assert.deepEqual(validateSignedOutsideExecutionCalls('sepolia', v2TypedData, SEPOLIA_ENV), [call]);

  const v1TypedData = {
    types: {},
    primaryType: 'OutsideExecution',
    domain: { chainId: STARKNET_CHAIN_IDS.sepolia },
    message: { calls: [{ to: call.to, selector: call.selector, calldata: call.calldata }] },
  };
  assert.deepEqual(validateSignedOutsideExecutionCalls('sepolia', v1TypedData, SEPOLIA_ENV), [call]);

  const badTypedData = [
    ['non-registry target', { message: { Calls: [{ To: '0x0badbadbadbadbadbadbadbadbadbadbadbadbadbadbadbadbadbadbadbadbad', Selector: call.selector, Calldata: call.calldata }] } }, 'PAYMASTER_CALL_NOT_ALLOWED'],
    ['wrong selector', { message: { Calls: [{ To: call.to, Selector: '0x1234', Calldata: call.calldata }] } }, 'PAYMASTER_CALL_NOT_ALLOWED'],
    ['wrong calldata', { message: { Calls: [{ To: call.to, Selector: call.selector, Calldata: ['0x0', '0x1'] }] } }, 'INVALID_CALLS'],
    ['missing calls', { message: {} }, 'INVALID_TYPED_DATA'],
    ['empty calls', { message: { Calls: [] } }, 'INVALID_TYPED_DATA'],
  ] as Array<[string, { message: Record<string, unknown> }, string]>;
  for (const [label, messageHolder, code] of badTypedData) {
    assert.throws(
      () => validateSignedOutsideExecutionCalls('sepolia', { ...v2TypedData, message: messageHolder.message }, SEPOLIA_ENV),
      (e: unknown) => e instanceof PaymasterError && e.code === code,
      label
    );
  }

  assert.equal(leafCountToFelt(1), '0x1');
  assert.equal(leafCountToFelt(255), '0xff');
  assert.equal(leafCountToFelt(0xffffffff), '0xffffffff');
  for (const bad of [0, -1, 1.5, 0x100000000, Number.NaN]) {
    assert.throws(() => leafCountToFelt(bad), /leaf_count/i);
  }
});

test('verifyRegistryRoot accepts a hostname-based custom RPC endpoint with query params', async () => {
  const originalFetch = globalThis.fetch;
  const seen: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    seen.push(url);
    const body = JSON.parse(String(init?.body || '{}')) as { params?: { request?: { entry_point_selector?: string } } };
    const selector = body.params?.request?.entry_point_selector;
    const result =
      selector === '0x186f3593cdf6b3ebda2d5af49c7820f212cadc47c1768bdd73951372cc70e60'
        ? ['0x69000000', '0x0']
        : ['0x2'];
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }), { status: 200 });
  }) as typeof fetch;
  try {
    const res = await verifyRegistryRoot({
      network: 'sepolia',
      contractAddress: REGISTRY,
      merkleRoot: '0x' + 'ab'.repeat(32),
      owner: ACCOUNT,
      env: { STARKNET_SEPOLIA_RPC_URL: 'https://custom-rpc.example/api-key?network=sepolia' },
    });
    assert.equal(res.found, true);
    assert.equal(res.leafCount, 2);
    assert.equal(seen.length, 2);
    assert.ok(seen.every((u) => u === 'https://custom-rpc.example/api-key?network=sepolia'), seen.join(','));
  } finally {
    globalThis.fetch = originalFetch;
  }
});
