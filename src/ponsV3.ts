/**
 * Pons v3 on Robinhood Chain: no bonding curve. Each launch gets its own Uniswap v4 pool (pool fee 0, the Pons hook
 * takes its fee on the ETH side), so buying and selling go through Uniswap's UniversalRouter and quoting through the
 * v4 Quoter. Reference: https://docs.ponsfamily.com/v3 (addresses from /v3/contracts and /developers/contracts).
 */
import { encodeAbiParameters, encodeFunctionData, keccak256, maxUint160, maxUint256, parseAbi, parseAbiItem, type Hex, type PublicClient, type WalletClient } from "viem";

export const PONS_V3 = {
  factory: "0x134216dE473810945cD63d6c874e7a5c42E64ced",
  quoter: "0xe202BB8dd524eE9C5E679e5B5809f7A373a982Ef",
  universalRouter: "0x8876789976dEcBfCbBbe364623C63652db8C0904",
  permit2: "0x000000000022D473030F116dDEE9F6B43aC78BA3",
} as const;

export const TOKEN_LAUNCHED_INSTANT = parseAbiItem(
  "event TokenLaunchedInstant(address indexed token, address indexed deployer, address indexed pairToken, uint256 launchConfigId, uint256 positionId, int24 startTick)"
);

const FACTORY_ABI = parseAbi([
  "struct LaunchedToken { address token; address curve; address deployer; address creatorFeeRecipient; address pairToken; uint256 graduationThreshold; uint24 poolFee; int24 tickSpacing; uint16 creatorTaxBps; bool buybackEnabled; uint8 phase; uint256 sweptQuote; uint256 sweptTokens; uint256 sweptAt; bool exists; }",
  "function getLaunchedToken(address token) view returns (LaunchedToken)",
  "function hookOf(address token) view returns (address)",
  "function launchEnabled() view returns (bool)",
]);

const HOOK_ABI = parseAbi([
  "function launches(bytes32 poolId) view returns (bool registered, bool memecoinIsCurrency0, address memecoin, address quoteToken, address creator, address buybackCreatorRecipient, uint16 creatorTaxBps, uint16 protocolFeeShareBps, uint16 buybackBurnBps, uint16 hookFeeBps, uint16 maxInternalPriceImpactBps, bool buybackEnabled, uint64 buybackVestingSeconds)",
  "function currentSnipeTaxBps(bytes32 poolId, bool zeroForOne) view returns (uint256)",
]);

const QUOTER_ABI = parseAbi([
  "struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }",
  "struct QuoteExactSingleParams { PoolKey poolKey; bool zeroForOne; uint128 exactAmount; bytes hookData; }",
  "function quoteExactInputSingle(QuoteExactSingleParams params) returns (uint256 amountOut, uint256 gasEstimate)",
]);

const ROUTER_ABI = parseAbi(["function execute(bytes commands, bytes[] inputs, uint256 deadline) payable"]);
const ERC20_ABI = parseAbi(["function allowance(address owner, address spender) view returns (uint256)", "function approve(address spender, uint256 amount) returns (bool)"]);
const PERMIT2_ABI = parseAbi([
  "function allowance(address owner, address token, address spender) view returns (uint160 amount, uint48 expiration, uint48 nonce)",
  "function approve(address token, address spender, uint160 amount, uint48 expiration)",
]);

// UniversalRouter command V4_SWAP and the v4 actions it runs
const V4_SWAP = "0x10";
const SWAP_EXACT_IN_SINGLE_SETTLE_TAKE = "0x060c0f"; // SWAP_EXACT_IN_SINGLE, SETTLE_ALL, TAKE_ALL
const DEADLINE_SECONDS = 120n;
const PERMIT2_EXPIRY_SECONDS = 30 * 24 * 3600;

export type PoolKey = { currency0: `0x${string}`; currency1: `0x${string}`; fee: number; tickSpacing: number; hooks: `0x${string}` };

export interface V3Pool {
  token: `0x${string}`;
  pairToken: `0x${string}`;
  key: PoolKey;
  poolId: Hex;
  /** true when the pair token is currency0, i.e. buying swaps currency0 -> currency1 (always true for ETH pairs) */
  buyZeroForOne: boolean;
  creatorTaxBps: number;
  hookFeeBps: number;
}

const POOL_KEY_TUPLE = {
  type: "tuple",
  components: [
    { name: "currency0", type: "address" },
    { name: "currency1", type: "address" },
    { name: "fee", type: "uint24" },
    { name: "tickSpacing", type: "int24" },
    { name: "hooks", type: "address" },
  ],
} as const;

/** Rebuilds a v3 launch's pool key from the factory record and the coin's hook (the factory does not store it). */
export async function loadV3Pool(client: PublicClient, token: `0x${string}`): Promise<V3Pool> {
  const [launch, hook] = await Promise.all([
    client.readContract({ address: PONS_V3.factory, abi: FACTORY_ABI, functionName: "getLaunchedToken", args: [token] }),
    client.readContract({ address: PONS_V3.factory, abi: FACTORY_ABI, functionName: "hookOf", args: [token] }),
  ]);
  if (!launch.exists) throw new Error(`${token} is not a Pons v3 launch`);
  const pairFirst = BigInt(launch.pairToken) < BigInt(token);
  const key: PoolKey = {
    currency0: pairFirst ? launch.pairToken : token,
    currency1: pairFirst ? token : launch.pairToken,
    fee: launch.poolFee,
    tickSpacing: launch.tickSpacing,
    hooks: hook,
  };
  const poolId = keccak256(
    encodeAbiParameters(
      [{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }],
      [key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks]
    )
  );
  // Fee rates live on the hook's record for this pool (fixed at launch)
  const record = await client.readContract({ address: hook, abi: HOOK_ABI, functionName: "launches", args: [poolId] });
  return { token, pairToken: launch.pairToken, key, poolId, buyZeroForOne: pairFirst, creatorTaxBps: record[6], hookFeeBps: record[9] };
}

/** Snipe tax a buy would pay right now, before the hook's clamp (99% at launch, ~0 after 3 s). */
export async function v3SnipeTaxBps(client: PublicClient, pool: V3Pool): Promise<number> {
  const bps = await client.readContract({ address: pool.key.hooks, abi: HOOK_ABI, functionName: "currentSnipeTaxBps", args: [pool.poolId, pool.buyZeroForOne] });
  return Number(bps);
}

/** Exact-input quote through the v4 Quoter; it runs the real swap, so the hook fee, creator tax and snipe tax are included. */
async function quote(client: PublicClient, pool: V3Pool, zeroForOne: boolean, amountIn: bigint): Promise<bigint> {
  const { result } = await client.simulateContract({
    address: PONS_V3.quoter,
    abi: QUOTER_ABI,
    functionName: "quoteExactInputSingle",
    args: [{ poolKey: pool.key, zeroForOne, exactAmount: amountIn, hookData: "0x" }],
  });
  return result[0];
}

export const quoteV3Buy = (client: PublicClient, pool: V3Pool, quoteIn: bigint) => quote(client, pool, pool.buyZeroForOne, quoteIn);
export const quoteV3Sell = (client: PublicClient, pool: V3Pool, tokensIn: bigint) => quote(client, pool, !pool.buyZeroForOne, tokensIn);

/** Calldata for one exact-input single-pool swap on the UniversalRouter. */
function swapCall(pool: V3Pool, zeroForOne: boolean, amountIn: bigint, minOut: bigint, nowSeconds: bigint) {
  const swap = encodeAbiParameters(
    [
      {
        type: "tuple",
        components: [
          { ...POOL_KEY_TUPLE, name: "poolKey" },
          { name: "zeroForOne", type: "bool" },
          { name: "amountIn", type: "uint128" },
          { name: "amountOutMinimum", type: "uint128" },
          { name: "hookData", type: "bytes" },
        ],
      },
    ],
    [{ poolKey: pool.key, zeroForOne, amountIn, amountOutMinimum: minOut, hookData: "0x" }]
  );
  const [currencyIn, currencyOut] = zeroForOne ? [pool.key.currency0, pool.key.currency1] : [pool.key.currency1, pool.key.currency0];
  const settle = encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [currencyIn, amountIn]);
  const take = encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [currencyOut, minOut]);
  const input = encodeAbiParameters([{ type: "bytes" }, { type: "bytes[]" }], [SWAP_EXACT_IN_SINGLE_SETTLE_TAKE, [swap, settle, take]]);
  return encodeFunctionData({ abi: ROUTER_ABI, functionName: "execute", args: [V4_SWAP, [input], nowSeconds + DEADLINE_SECONDS] });
}

const isNative = (address: string) => BigInt(address) === 0n;

/** Transaction for buying with the pair token (ETH pairs: `value` carries the ETH). */
export function v3BuyTx(pool: V3Pool, quoteIn: bigint, minTokensOut: bigint, nowSeconds: bigint) {
  return {
    to: PONS_V3.universalRouter as `0x${string}`,
    data: swapCall(pool, pool.buyZeroForOne, quoteIn, minTokensOut, nowSeconds),
    value: isNative(pool.pairToken) ? quoteIn : 0n,
  };
}

/** Transaction for selling tokens back to the pair token (needs ensureV3SellApproval first). */
export function v3SellTx(pool: V3Pool, tokensIn: bigint, minQuoteOut: bigint, nowSeconds: bigint) {
  return { to: PONS_V3.universalRouter as `0x${string}`, data: swapCall(pool, !pool.buyZeroForOne, tokensIn, minQuoteOut, nowSeconds), value: 0n };
}

/**
 * The UniversalRouter pulls tokens through Permit2: token -> Permit2 (ERC-20 approve) and Permit2 -> router
 * (Permit2 allowance with an expiry). Sends whichever of the two is missing and waits for it.
 */
export async function ensureV3SellApproval(client: PublicClient, wallet: WalletClient, token: `0x${string}`, amount: bigint) {
  const owner = wallet.account!.address;
  const erc20Allowance = await client.readContract({ address: token, abi: ERC20_ABI, functionName: "allowance", args: [owner, PONS_V3.permit2] });
  if (erc20Allowance < amount) {
    const hash = await wallet.writeContract({ account: wallet.account!, chain: wallet.chain, address: token, abi: ERC20_ABI, functionName: "approve", args: [PONS_V3.permit2, maxUint256] });
    await client.waitForTransactionReceipt({ hash });
  }
  const [permitted, expiration] = await client.readContract({ address: PONS_V3.permit2, abi: PERMIT2_ABI, functionName: "allowance", args: [owner, token, PONS_V3.universalRouter] });
  const now = Math.floor(Date.now() / 1000);
  if (permitted < amount || expiration <= now + 60) {
    const hash = await wallet.writeContract({
      account: wallet.account!,
      chain: wallet.chain,
      address: PONS_V3.permit2,
      abi: PERMIT2_ABI,
      functionName: "approve",
      args: [token, PONS_V3.universalRouter, maxUint160, now + PERMIT2_EXPIRY_SECONDS],
    });
    await client.waitForTransactionReceipt({ hash });
  }
}

/** true when the token was launched by the v3 factory. */
export async function isV3Launch(client: PublicClient, token: `0x${string}`): Promise<boolean> {
  const launch = await client.readContract({ address: PONS_V3.factory, abi: FACTORY_ABI, functionName: "getLaunchedToken", args: [token] });
  return launch.exists;
}

const withSlippage = (amount: bigint, slippagePercent: number) => (amount * BigInt(Math.round((100 - slippagePercent) * 100))) / 10000n;

/**
 * Buys `quoteIn` worth of the token. The gas estimate inside sendTransaction runs the swap first, so a revert
 * (e.g. the price ran past the slippage limit) throws before anything is broadcast.
 */
export async function buyV3(client: PublicClient, wallet: WalletClient, pool: V3Pool, quoteIn: bigint, slippagePercent: number) {
  const [tokensOut, { timestamp }] = await Promise.all([quoteV3Buy(client, pool, quoteIn), client.getBlock()]);
  const hash = await wallet.sendTransaction({ account: wallet.account!, chain: wallet.chain, ...v3BuyTx(pool, quoteIn, withSlippage(tokensOut, slippagePercent), timestamp) });
  return { hash, tokensOut };
}

/** Sells `tokensIn` for ETH. `received` is what actually reached the wallet (balance change plus the gas paid). */
export async function sellV3(client: PublicClient, wallet: WalletClient, pool: V3Pool, tokensIn: bigint, slippagePercent: number) {
  const owner = wallet.account!.address;
  await ensureV3SellApproval(client, wallet, pool.token, tokensIn);
  const quoteOut = await quoteV3Sell(client, pool, tokensIn);
  const [{ timestamp }, before] = await Promise.all([client.getBlock(), client.getBalance({ address: owner })]);
  const hash = await wallet.sendTransaction({ account: wallet.account!, chain: wallet.chain, ...v3SellTx(pool, tokensIn, withSlippage(quoteOut, slippagePercent), timestamp) });
  const receipt = await client.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") return { hash, receipt, received: null, quoteOut };
  const after = await client.getBalance({ address: owner, blockNumber: receipt.blockNumber });
  return { hash, receipt, received: after - before + receipt.gasUsed * receipt.effectiveGasPrice, quoteOut };
}

export async function v3LaunchEnabled(client: PublicClient) {
  return client.readContract({ address: PONS_V3.factory, abi: FACTORY_ABI, functionName: "launchEnabled" });
}
