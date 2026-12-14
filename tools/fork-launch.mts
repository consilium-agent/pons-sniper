// Launches one Pons v2 token and one v3 token on the anvil fork (port 8548), for testing the sniper end to end.
import { createPublicClient, createWalletClient, http, parseAbi, toHex, parseEventLogs } from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { robinhoodChain } from "../src/config/chain.ts";
import { PONS_FACTORY_ABI } from "../src/config/abis.ts";
import { CONTRACT_ADDRESSES } from "../src/config/chain.ts";
import { PONS_V3, TOKEN_LAUNCHED_INSTANT } from "../src/ponsV3.ts";

const rpc = http("http://127.0.0.1:8548");
const account = privateKeyToAccount(generatePrivateKey());
const pc = createPublicClient({ chain: robinhoodChain, transport: rpc });
const wc = createWalletClient({ account, chain: robinhoodChain, transport: rpc });
await pc.request({ method: "anvil_setBalance" as any, params: [account.address, "0x8AC7230489E80000"] as any });
const which = process.argv[2] ?? "both";
const socials = { twitter: "", telegram: "", discord: "", website: "", farcaster: "" };
const params = (sym: string) => ({ name: `Fork Test ${sym}`, symbol: sym, logo: "", description: "fork test", socials, creatorFeeRecipient: account.address, creatorTaxBps: 0, buybackEnabled: false, expectedEconomics: "0x" + "0".repeat(64) as `0x${string}`, salt: toHex(crypto.getRandomValues(new Uint8Array(32))) });
const zero = "0x0000000000000000000000000000000000000000";

if (which !== "v3") {
  const fee = await pc.readContract({ address: CONTRACT_ADDRESSES.factory, abi: PONS_FACTORY_ABI, functionName: "launchFee" });
  const h = await wc.writeContract({ address: CONTRACT_ADDRESSES.factory, abi: PONS_FACTORY_ABI, functionName: "launchToken", args: [params("FKV2"), 0n, zero], value: fee });
  const r = await pc.waitForTransactionReceipt({ hash: h });
  const ev = parseEventLogs({ abi: PONS_FACTORY_ABI, eventName: "TokenLaunched", logs: r.logs })[0];
  console.log("v2 launch", r.status, ev?.args.token, "deployer", account.address);
}
if (which !== "v2") {
  const abi = parseAbi([
    "struct Socials { string twitter; string telegram; string discord; string website; string farcaster; }",
    "struct TokenParams { string name; string symbol; string logo; string description; Socials socials; address creatorFeeRecipient; uint16 creatorTaxBps; bool buybackEnabled; bytes32 expectedEconomics; bytes32 salt; }",
    "function launchTokenInstant(TokenParams params, uint256 launchConfigId, address pairToken, uint256 devBuyQuote, uint256 minDevBuyOut) payable returns (address token, uint256 positionId)",
    "function launchFee() view returns (uint256)",
  ]);
  const fee = await pc.readContract({ address: PONS_V3.factory, abi, functionName: "launchFee" });
  const h = await wc.writeContract({ address: PONS_V3.factory, abi, functionName: "launchTokenInstant", args: [params("FKV3"), 0n, zero, 0n, 0n], value: fee });
  const r = await pc.waitForTransactionReceipt({ hash: h });
  const ev = parseEventLogs({ abi: [TOKEN_LAUNCHED_INSTANT], logs: r.logs })[0];
  console.log("v3 launch", r.status, ev?.args.token, "fee", fee);
}
