// Dedicated RPC lane for the sniper: http://127.0.0.1:8547 -> drpc first (fast, getLogs up to 100 blocks, no archive
// limit), then the official Robinhood Chain RPC (shared with our local sites, so it often answers 429), then publicnode
// (rejects getLogs older than ~80 blocks, which is what made the bot fall behind).
// The official host is blocked by some Indonesian ISPs, so its IP is resolved over DNS-over-HTTPS and pinned (SNI keeps
// the real name).
//   node tools/rpc-lane.mjs [port]
import http from "node:http";
import https from "node:https";

const PORT = Number(process.argv[2] || 8547);
const OFFICIAL = "rpc.mainnet.chain.robinhood.com";
const LANES = ["robinhood.drpc.org", OFFICIAL, "robinhood-rpc.publicnode.com"];
const MAX_BODY = 1 << 20, TIMEOUT_MS = 10_000, RESOLVE_EVERY_MS = 30 * 60e3;
const agent = new https.Agent({ keepAlive: true, maxSockets: 16 });
let officialIp = "172.66.147.70";
const stats = Object.fromEntries([...LANES.map((h) => [h, 0]), ["failed", 0]]);

async function resolveOfficial() {
  try {
    const r = await fetch(`https://cloudflare-dns.com/dns-query?name=${OFFICIAL}&type=A`, { headers: { accept: "application/dns-json" }, signal: AbortSignal.timeout(8000) });
    officialIp = (await r.json()).Answer?.find((x) => x.type === 1)?.data || officialIp;
  } catch (e) { console.warn(`[rpc-lane] DNS lookup failed, keeping ${officialIp}: ${e.message}`); }
}

function forward(body, name) {
  const addr = name === OFFICIAL ? officialIp : name;
  return new Promise((ok, bad) => {
    const req = https.request({ host: addr, servername: name, port: 443, path: "/", method: "POST", agent, timeout: TIMEOUT_MS,
      headers: { host: name, "content-type": "application/json", "content-length": body.length } }, (res) => {
      const parts = []; res.on("data", (d) => parts.push(d)); res.on("end", () => ok({ status: res.statusCode, body: Buffer.concat(parts) }));
    });
    req.on("timeout", () => req.destroy(new Error("timeout"))); req.on("error", bad); req.end(body);
  });
}

// A lane counts as failed on a non-200 status or a JSON-RPC error that is about the provider (rate limit, range cap,
// archive), so the next lane gets the request. A real chain error (e.g. execution reverted) is returned as is.
const PROVIDER_ERROR = /too many requests|rate limit|ranges over|archive|free plan|personal token|specify an address/i;

function providerRefused(r) {
  if (r.status !== 200) return true;
  try {
    const j = JSON.parse(r.body.toString("utf8"));
    return [].concat(j).some((x) => x?.error && (x.error.code === 429 || PROVIDER_ERROR.test(x.error.message || "")));
  } catch { return true; }
}

async function relay(body) {
  let last;
  for (const lane of LANES) {
    try {
      const r = await forward(body, lane);
      if (!providerRefused(r)) { stats[lane]++; return r; }
      last = r;
    } catch (e) { console.warn(`[rpc-lane] ${lane} failed: ${e.message}`); }
  }
  if (last) return last;
  throw new Error("all lanes failed");
}

const server = http.createServer((req, res) => {
  if (req.method === "GET") { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify({ officialIp, ...stats })); }
  if (req.method !== "POST") { res.writeHead(405); return res.end(); }
  const parts = []; let size = 0;
  req.on("data", (d) => { size += d.length; if (size > MAX_BODY) req.destroy(); else parts.push(d); });
  req.on("end", async () => {
    try {
      const r = await relay(Buffer.concat(parts));
      res.writeHead(r.status, { "content-type": "application/json" }); res.end(r.body);
    } catch (e) {
      stats.failed++;
      res.writeHead(502, { "content-type": "application/json" }); res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32603, message: `rpc-lane: ${e.message}` } }));
    }
  });
});

await resolveOfficial();
setInterval(resolveOfficial, RESOLVE_EVERY_MS).unref();
server.listen(PORT, "127.0.0.1", () => console.log(`[rpc-lane] http://127.0.0.1:${PORT} -> ${LANES.join(" > ")} (official ${officialIp})`));
