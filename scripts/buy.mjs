// Buy a Pons coin on its curve from the bot wallet and hand the position to the bot (TP/SL from sniper-config.json).
// Stop the bot first (it rewrites sniper-positions.json). Usage: node scripts/buy.mjs <token> <ethAmount>
import fs from "node:fs";
import { createPublicClient, createWalletClient, http, parseAbi, parseEther, parseEventLogs, formatEther } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const [token, ethArg] = process.argv.slice(2);
if (!/^0x[0-9a-fA-F]{40}$/.test(token || "") || !(Number(ethArg) > 0)) throw new Error("usage: buy.mjs <token> <eth>");
const cfg = JSON.parse(fs.readFileSync("sniper-config.json", "utf8"));
const chain = { id: 4663, name: "Robinhood Chain", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [cfg.rpcUrl] } } };
const account = privateKeyToAccount(cfg.privateKey);
const pub = createPublicClient({ chain, transport: http(cfg.rpcUrl) });
const wallet = createWalletClient({ chain, transport: http(cfg.rpcUrl), account });
const F = parseAbi(["function getLaunchedToken(address token) view returns ((address token, address curve, address deployer, address creatorFeeRecipient, address pairToken, uint256 graduationThreshold, uint256 initialLiquidity, uint24 poolFee, int24 tickSpacing, uint16 creatorTaxBps, bool buybackEnabled, uint8 phase, uint256 sweptQuote, uint256 sweptTokens, bool exists))"]);
const C = parseAbi(["function buy(uint256 quoteIn, uint256 minTokensOut, address recipient) payable returns (uint256 tokensOut)", "function graduated() view returns (bool)",
  "event CurveBuy(address indexed buyer, address indexed recipient, uint256 quoteIn, uint256 tokensOut, uint256 fee, uint256 tax)"]);
const T = parseAbi(["function symbol() view returns (string)", "function allowance(address,address) view returns (uint256)", "function approve(address,uint256) returns (bool)"]);

const lt = await pub.readContract({ address: "0x7eD598BcEf8bd9Edd8C97A195C6d13f40801EC7e", abi: F, functionName: "getLaunchedToken", args: [token] });
if (!lt.exists) throw new Error("not a Pons coin");
if (await pub.readContract({ address: lt.curve, abi: C, functionName: "graduated" })) throw new Error("graduated: buy on the DEX instead");
const symbol = await pub.readContract({ address: token, abi: T, functionName: "symbol" });
const value = parseEther(ethArg), bal = await pub.getBalance({ address: account.address });
if (bal < value + parseEther(cfg.gasReserveEth)) throw new Error(`balance ${formatEther(bal)} ETH is short for ${ethArg} + gas reserve`);
const { result: quote } = await pub.simulateContract({ account, address: lt.curve, abi: C, functionName: "buy", args: [value, 0n, account.address], value });
const min = quote * BigInt(Math.round((100 - cfg.slippagePercent) * 100)) / 10000n;
const hash = await wallet.writeContract({ address: lt.curve, abi: C, functionName: "buy", args: [value, min, account.address], value });
const r = await pub.waitForTransactionReceipt({ hash });
if (r.status !== "success") throw new Error("buy reverted " + hash);
const got = parseEventLogs({ abi: C, eventName: "CurveBuy", logs: r.logs }).find(l => l.address.toLowerCase() === lt.curve.toLowerCase())?.args.tokensOut ?? quote;

// approve the curve now so the bot's exit is one transaction (skipped when it already is; a failed approve is retried
// by the bot before it sells), then let the bot manage it
const allowance = await pub.readContract({ address: token, abi: T, functionName: "allowance", args: [account.address, lt.curve] });
if (allowance < got) await wallet.writeContract({ address: token, abi: T, functionName: "approve", args: [lt.curve, 2n ** 256n - 1n] })
  .then(h => pub.waitForTransactionReceipt({ hash: h })).catch(e => console.log("approve skipped:", e.shortMessage || e.message));
const positions = JSON.parse(fs.readFileSync("sniper-positions.json", "utf8"));
const pos = positions.find(p => p.token.toLowerCase() === token.toLowerCase());
if (pos) pos.costWei = (BigInt(pos.costWei) + value).toString();
else positions.push({ token, curve: lt.curve, symbol, costWei: value.toString(), boughtAt: Date.now(), buyTx: hash });
fs.writeFileSync("sniper-positions.json", JSON.stringify(positions, null, 2));
console.log(`BOUGHT ${formatEther(got)} $${symbol} for ${ethArg} ETH, tx ${hash}`);
