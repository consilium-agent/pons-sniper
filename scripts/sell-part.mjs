// Sell a share of one open position on its Pons curve, then shrink the position's cost to match.
// Stop the bot first (it rewrites sniper-positions.json). Usage: node scripts/sell-part.mjs <token> <percent>
import fs from "node:fs";
import { createPublicClient, createWalletClient, http, parseAbi, parseEventLogs, formatEther } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const [token, pctArg] = process.argv.slice(2), pct = BigInt(Math.round(Number(pctArg)));
if (!/^0x[0-9a-fA-F]{40}$/.test(token || "") || !(pct > 0n && pct <= 100n)) throw new Error("usage: sell-part.mjs <token> <percent 1-100>");
const cfg = JSON.parse(fs.readFileSync("sniper-config.json", "utf8"));
const positions = JSON.parse(fs.readFileSync("sniper-positions.json", "utf8"));
const pos = positions.find(p => p.token.toLowerCase() === token.toLowerCase());
if (!pos) throw new Error("no open position for " + token);
const chain = { id: 4663, name: "Robinhood Chain", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [cfg.rpcUrl] } } };
const account = privateKeyToAccount(cfg.privateKey);
const pub = createPublicClient({ chain, transport: http(cfg.rpcUrl) });
const wallet = createWalletClient({ chain, transport: http(cfg.rpcUrl), account });
const T = parseAbi(["function balanceOf(address) view returns (uint256)", "function allowance(address,address) view returns (uint256)", "function approve(address,uint256) returns (bool)"]);
const C = parseAbi(["function sell(uint256 tokensIn, uint256 minQuoteOut, address recipient) returns (uint256 quoteOut)", "function graduated() view returns (bool)",
  "event CurveSell(address indexed seller, address indexed recipient, uint256 tokensIn, uint256 quoteOut, uint256 fee, uint256 tax)"]);

const bal = await pub.readContract({ address: pos.token, abi: T, functionName: "balanceOf", args: [account.address] });
if (await pub.readContract({ address: pos.curve, abi: C, functionName: "graduated" })) throw new Error("graduated: sell on the DEX instead");
const amount = bal * pct / 100n;
console.log(`selling ${pct}% of $${pos.symbol}: ${formatEther(amount)} of ${formatEther(bal)} tokens`);
if ((await pub.readContract({ address: pos.token, abi: T, functionName: "allowance", args: [account.address, pos.curve] })) < amount) {
  const h = await wallet.writeContract({ address: pos.token, abi: T, functionName: "approve", args: [pos.curve, bal] });
  await pub.waitForTransactionReceipt({ hash: h });
}
const { result: quote } = await pub.simulateContract({ account, address: pos.curve, abi: C, functionName: "sell", args: [amount, 0n, account.address] });
const min = quote * BigInt(Math.round((100 - cfg.slippagePercent) * 100)) / 10000n;
const hash = await wallet.writeContract({ address: pos.curve, abi: C, functionName: "sell", args: [amount, min, account.address] });
const r = await pub.waitForTransactionReceipt({ hash });
if (r.status !== "success") throw new Error("sell reverted " + hash);
const got = parseEventLogs({ abi: C, eventName: "CurveSell", logs: r.logs }).find(l => l.address.toLowerCase() === pos.curve.toLowerCase())?.args.quoteOut ?? quote;

// the sold share leaves the position: its cost moves to history, the rest keeps managing TP/SL on what is left
const cost = BigInt(pos.costWei), soldCost = cost * pct / 100n;
pos.costWei = (cost - soldCost).toString();
fs.writeFileSync("sniper-positions.json", JSON.stringify(pct === 100n ? positions.filter(p => p !== pos) : positions, null, 2));
const hist = JSON.parse(fs.readFileSync("sniper-history.json", "utf8"));
hist.push({ token: pos.token, symbol: pos.symbol, costWei: soldCost.toString(), receivedWei: got.toString(), boughtAt: pos.boughtAt, closedAt: Date.now(), reason: `manual ${pct}%`, tx: hash });
fs.writeFileSync("sniper-history.json", JSON.stringify(hist, null, 2));
console.log(`SOLD ${pct}% for ${formatEther(got)} ETH (cost ${formatEther(soldCost)}), tx ${hash}`);
console.log(`remaining cost basis ${formatEther(cost - soldCost)} ETH`);
