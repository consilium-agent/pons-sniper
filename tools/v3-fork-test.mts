// Round trip on an anvil fork of Robinhood Chain: v3 buy -> slippage guard -> Permit2 approve -> sell.
// Start the fork first: anvil --fork-url https://robinhood.drpc.org --port 8548
import { createPublicClient, createWalletClient, http, parseEther, formatEther, parseAbi } from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { robinhoodChain } from "../src/config/chain.ts";
import { loadV3Pool, quoteV3Buy, quoteV3Sell, v3BuyTx, v3SellTx, ensureV3SellApproval, v3SnipeTaxBps } from "../src/ponsV3.ts";

const token = process.argv[2] as `0x${string}`;
const rpc = http("http://127.0.0.1:8548");
// Fresh key: anvil's default accounts carry EIP-7702 sweeper code on mainnet and forward any ETH they receive
const account = privateKeyToAccount(generatePrivateKey());
const pc = createPublicClient({ chain: robinhoodChain, transport: rpc });
const wc = createWalletClient({ account, chain: robinhoodChain, transport: rpc });
const erc20 = parseAbi(["function balanceOf(address) view returns (uint256)"]);
await pc.request({ method: "anvil_setBalance" as any, params: [account.address, "0x8AC7230489E80000"] as any });
const now = async () => (await pc.getBlock()).timestamp;

const pool = await loadV3Pool(pc, token);
console.log("pool", pool.poolId, "hookFee", pool.hookFeeBps, "creatorTax", pool.creatorTaxBps, "snipeTax", await v3SnipeTaxBps(pc, pool));
const ethIn = parseEther("0.01");
const q = await quoteV3Buy(pc, pool, ethIn);
console.log("quote buy", formatEther(q));

// 1) minOut above the quote must revert, which proves amountOutMinimum is decoded where we put it
let guarded = false;
try { await pc.call({ account, ...v3BuyTx(pool, ethIn, q * 2n, await now()) }); } catch { guarded = true; }
console.log("slippage guard reverts:", guarded);
if (!guarded) process.exit(1);

// 2) real buy
const ethBefore = await pc.getBalance({ address: account.address });
const buyHash = await wc.sendTransaction(v3BuyTx(pool, ethIn, (q * 95n) / 100n, await now()));
const buyRcpt = await pc.waitForTransactionReceipt({ hash: buyHash });
const bal = await pc.readContract({ address: token, abi: erc20, functionName: "balanceOf", args: [account.address] });
console.log("buy", buyRcpt.status, "tokens", formatEther(bal), "matches quote:", bal === q);

// 3) sell everything
await ensureV3SellApproval(pc, wc, token, bal);
const sq = await quoteV3Sell(pc, pool, bal);
const beforeSell = await pc.getBalance({ address: account.address });
const sellHash = await wc.sendTransaction(v3SellTx(pool, bal, (sq * 95n) / 100n, await now()));
const sellRcpt = await pc.waitForTransactionReceipt({ hash: sellHash });
const afterSell = await pc.getBalance({ address: account.address });
const gas = sellRcpt.gasUsed * sellRcpt.effectiveGasPrice;
const left = await pc.readContract({ address: token, abi: erc20, functionName: "balanceOf", args: [account.address] });
console.log("sell", sellRcpt.status, "quote", formatEther(sq), "received", formatEther(afterSell - beforeSell + gas), "tokens left", left.toString());
console.log("round trip: 0.01 ETH ->", formatEther(afterSell - beforeSell + gas), "ETH; total spent incl gas", formatEther(ethBefore - afterSell));
