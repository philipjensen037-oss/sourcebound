// Sourcebound Admin — local dashboard server. No dependencies, Node 18+.
// Binds to 127.0.0.1 only. Never logs or prints the admin password.
// This app never holds, asks for, or uses a private key or seed phrase, and never sends tokens.
import http from "node:http";
import { readFileSync, writeFileSync, existsSync, mkdirSync, appendFileSync } from "node:fs";
import { join, dirname, extname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

const ROOT = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.SB_ADMIN_PORT || 47311);
const HOST = "127.0.0.1";
const ORIGIN = `http://${HOST}:${PORT}`;
const SITE = (process.env.SB_SITE || "https://sourcebound-ten.vercel.app").replace(/\/$/, "");
const DATA = process.env.SB_ADMIN_DATA || join(ROOT, "data");
const IS_WIN = process.platform === "win32";
const NO_BROWSER = process.argv.includes("--no-browser");
const IDLE_EXIT_MS = process.argv.includes("--stay") ? 0 : 5 * 60 * 1000;
mkdirSync(DATA, { recursive: true });

const files = {
  settings: join(DATA, "settings.json"),
  secret: join(DATA, "admin-secret.dpapi"),
  seen: join(DATA, "seen.json"),
  log: join(DATA, "app.log"),
};

function log(msg) {
  try { appendFileSync(files.log, `${new Date().toISOString()} ${msg}\n`); } catch {}
}
function readJsonFile(path, fallback) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return fallback; }
}
function writeJsonFile(path, value) { writeFileSync(path, JSON.stringify(value, null, 2)); }

// ---------- settings ----------
const DEFAULT_SETTINGS = { bountyWallet: "AK7WNQT2QzfgpiwPPaubwidtGZeoUZ6wGRdnXoDdRMZF", tokenMint: "", rpcUrl: "https://api.mainnet-beta.solana.com", notify: true, sound: true };
function getSettings() { return { ...DEFAULT_SETTINGS, ...readJsonFile(files.settings, {}) }; }

// ---------- base58 / solana validation ----------
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function b58len(s) {
  if (typeof s !== "string" || !/^[1-9A-HJ-NP-Za-km-z]+$/.test(s)) return -1;
  let bytes = [0];
  for (const ch of s) {
    let carry = B58.indexOf(ch);
    for (let i = 0; i < bytes.length; i++) { carry += bytes[i] * 58; bytes[i] = carry & 0xff; carry >>= 8; }
    while (carry > 0) { bytes.push(carry & 0xff); carry >>= 8; }
  }
  let zeros = 0; for (const ch of s) { if (ch === "1") zeros++; else break; }
  while (bytes.length > 1 && bytes[bytes.length - 1] === 0) bytes.pop();
  return (bytes.length === 1 && bytes[0] === 0 ? 0 : bytes.length) + zeros;
}
const isAddress = (s) => b58len(String(s || "").trim()) === 32;

// ---------- DPAPI secret storage (Windows, current user) ----------
function runPowerShell(script, stdinText, envExtra = {}) {
  return new Promise((resolve, reject) => {
    const ps = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], {
      windowsHide: true, env: { ...process.env, ...envExtra },
    });
    let out = ""; let err = "";
    ps.stdout.on("data", (d) => (out += d));
    ps.stderr.on("data", (d) => (err += d));
    ps.on("error", reject);
    ps.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`powershell exit ${code}`))));
    if (stdinText != null) ps.stdin.end(stdinText); else ps.stdin.end();
  });
}
const PROTECT_PS = `Add-Type -AssemblyName System.Security; $t=[Console]::In.ReadToEnd(); $b=[Text.Encoding]::UTF8.GetBytes($t); $e=[Text.Encoding]::UTF8.GetBytes('sourcebound-admin'); [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect($b,$e,'CurrentUser'))`;
const UNPROTECT_PS = `Add-Type -AssemblyName System.Security; $t=[Console]::In.ReadToEnd().Trim(); $e=[Text.Encoding]::UTF8.GetBytes('sourcebound-admin'); $b=[Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($t),$e,'CurrentUser'); [Console]::Out.Write([Convert]::ToBase64String($b))`;

let cachedPassword = null;
async function savePassword(pw) {
  if (!IS_WIN) throw new Error("DPAPI storage needs Windows.");
  const blob = (await runPowerShell(PROTECT_PS, pw)).trim();
  if (!blob) throw new Error("Could not protect the password.");
  writeFileSync(files.secret, blob);
  cachedPassword = pw;
}
async function loadPassword() {
  if (cachedPassword) return cachedPassword;
  if (process.env.SB_ADMIN_PASSWORD_FOR_TEST) return (cachedPassword = process.env.SB_ADMIN_PASSWORD_FOR_TEST);
  if (!existsSync(files.secret) || !IS_WIN) return null;
  try {
    const b64 = (await runPowerShell(UNPROTECT_PS, readFileSync(files.secret, "utf8"))).trim();
    cachedPassword = Buffer.from(b64, "base64").toString("utf8");
    return cachedPassword;
  } catch { log("could not unprotect stored secret"); return null; }
}
function hasPassword() { return Boolean(cachedPassword || process.env.SB_ADMIN_PASSWORD_FOR_TEST || existsSync(files.secret)); }

// ---------- Sourcebound admin API client ----------
let sessionCookie = null;
let loginBlockedUntil = 0;
async function login(pw) {
  const res = await fetch(`${SITE}/api/admin/login`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: pw }),
  });
  if (!res.ok) {
    if (res.status === 429) loginBlockedUntil = Date.now() + 15 * 60 * 1000;
    const body = await res.json().catch(() => ({}));
    return { ok: false, status: res.status, error: body.error || `Login failed (${res.status})` };
  }
  const setCookie = res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get("set-cookie") || ""];
  const c = setCookie.map((v) => v.split(";")[0]).find((v) => v.startsWith("sb_session="));
  if (!c) return { ok: false, status: 500, error: "No session returned." };
  sessionCookie = c;
  return { ok: true };
}
class NeedPassword extends Error {}
async function admin(path, opts = {}, retried = false) {
  if (!sessionCookie) {
    const pw = await loadPassword();
    if (!pw) throw new NeedPassword("Admin password not set.");
    if (Date.now() < loginBlockedUntil) throw new Error("Too many sign-in attempts. Wait 15 minutes.");
    const r = await login(pw);
    if (!r.ok) { if (r.status === 401) { cachedPassword = null; throw new NeedPassword("Stored password was rejected."); } throw new Error(r.error); }
  }
  const headers = { cookie: sessionCookie, ...(opts.body ? { "content-type": "application/json" } : {}) };
  if (opts.method && opts.method !== "GET") headers["x-sourcebound-admin"] = "1";
  const res = await fetch(`${SITE}${path}`, { method: opts.method || "GET", headers, body: opts.body ? JSON.stringify(opts.body) : undefined });
  if (res.status === 401 && !retried) { sessionCookie = null; return admin(path, opts, true); }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error(body.error || `Request failed (${res.status})`); e.status = res.status; e.body = body; throw e; }
  if (body && typeof body === "object" && !Array.isArray(body)) Object.defineProperty(body, "_status", { value: res.status, enumerable: false });
  return body;
}
async function adminCsv(path, retried = false) {
  if (!sessionCookie) {
    const pw = await loadPassword();
    if (!pw) throw new NeedPassword("Admin password not set.");
    if (Date.now() < loginBlockedUntil) throw new Error("Too many sign-in attempts. Wait 15 minutes.");
    const r = await login(pw);
    if (!r.ok) { if (r.status === 401) { cachedPassword = null; throw new NeedPassword("Stored password was rejected."); } throw new Error(r.error); }
  }
  const res = await fetch(`${SITE}${path}`, { headers: { cookie: sessionCookie } });
  if (res.status === 401 && !retried) { sessionCookie = null; return adminCsv(path, true); }
  const body = await res.text();
  if (!res.ok) {
    let error = `Request failed (${res.status})`;
    try { error = JSON.parse(body).error || error; } catch {}
    const e = new Error(error);
    e.status = res.status;
    throw e;
  }
  return {
    body,
    type: res.headers.get("content-type") || "text/csv; charset=utf-8",
    disposition: res.headers.get("content-disposition") || "attachment; filename=sourcebound-transactions.csv",
  };
}

// Admin calls the window may make through /local/api/... (anything else is refused).
const ADMIN_ALLOW = [
  ["GET", /^\/api\/admin\/(requests|agents|disputes|fees|settings|overview|webhooks|payouts|queue|bounties|price)$/],
  ["GET", /^\/api\/admin\/bounties\/[\w-]{1,64}$/],
  ["GET", /^\/api\/admin\/chain-facts\/[1-9A-HJ-NP-Za-km-z]{32,44}$/],
  ["POST", /^\/api\/admin\/requests\/[\w-]{1,64}\/(approve|reject|match-funding|house)$/],
  ["POST", /^\/api\/admin\/requests\/scan-funding$/],
  ["POST", /^\/api\/admin\/(house|archive)\/run-pending$/],
  ["POST", /^\/api\/admin\/submissions\/[\w-]{1,64}\/(review|recheck|archive|payment|payment\/retry|payment\/clear)$/],
  ["POST", /^\/api\/admin\/disputes\/[\w-]{1,64}\/resolve$/],
  ["POST", /^\/api\/admin\/bounties(\/[\w-]{1,64}\/chain-facts)?$/],
  ["PATCH", /^\/api\/admin\/(settings|bounties\/[\w-]{1,64})$/],
];
function allowedAdmin(method, path) { return ADMIN_ALLOW.some(([m, re]) => m === method && re.test(path)); }
async function publicGet(path) {
  const res = await fetch(`${SITE}${path}`);
  if (!res.ok) throw new Error(`${path} ${res.status}`);
  return res.json();
}

// ---------- Solana (read-only public RPC) ----------
async function rpc(method, params) {
  const { rpcUrl } = getSettings();
  const res = await fetch(rpcUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const body = await res.json();
  if (body.error) throw new Error(body.error.message || "RPC error");
  return body.result;
}
async function walletInfo(cfg) {
  const s = getSettings();
  const wallet = (s.bountyWallet || cfg.bountyWallet || "").trim();
  const mint = (s.tokenMint || cfg.contractAddress || "").trim();
  const out = { live: false, wallet: wallet || null, mint: mint || null, sol: null, source: null, txs: [], error: null,
    walletFrom: s.bountyWallet ? "settings" : cfg.bountyWallet ? "site" : null, mintFrom: s.tokenMint ? "settings" : cfg.contractAddress ? "site" : null };
  if (!wallet || !isAddress(wallet)) return out;
  out.live = true;
  try {
    const [bal, sigs] = await Promise.all([
      rpc("getBalance", [wallet]),
      rpc("getSignaturesForAddress", [wallet, { limit: 10 }]),
    ]);
    out.sol = bal.value / 1e9;
    out.txs = sigs.map((x) => ({ signature: x.signature, time: x.blockTime ? new Date(x.blockTime * 1000).toISOString() : null, ok: !x.err, memo: x.memo || null }));
    if (mint && isAddress(mint)) {
      const accts = await rpc("getTokenAccountsByOwner", [wallet, { mint }, { encoding: "jsonParsed" }]);
      let total = 0; let str = "0";
      for (const a of accts.value) { const ta = a.account.data.parsed.info.tokenAmount; total += Number(ta.uiAmountString || ta.uiAmount || 0); }
      str = total.toLocaleString("en-US", { maximumFractionDigits: 6 }); out.sourceNum = total;
      out.source = str;
    }
  } catch (e) { out.error = `Solana RPC: ${e.message}`; }
  return out;
}

// ---------- site health & X ----------
const PAGES = ["/", "/board", "/request", "/payouts", "/agents", "/admin", "/api/health", "/api/bounties", "/api/feed.xml", "/skill.md", "/llms.txt", "/api/openapi.json"];
async function health() {
  return Promise.all(PAGES.map(async (p) => {
    const t = Date.now();
    try {
      const ctrl = new AbortController(); const timer = setTimeout(() => ctrl.abort(), 10000);
      const res = await fetch(`${SITE}${p}`, { signal: ctrl.signal, redirect: "follow" }); clearTimeout(timer);
      await res.arrayBuffer();
      return { path: p, url: `${SITE}${p}`, status: res.status, ok: res.ok, ms: Date.now() - t };
    } catch (e) { return { path: p, url: `${SITE}${p}`, status: null, ok: false, ms: Date.now() - t, error: e.name === "AbortError" ? "timeout" : e.message }; }
  }));
}
let xCache = { at: 0, data: null };
async function xStatus() {
  const base = { handle: "sourceboundHQ", url: "https://x.com/sourceboundHQ", latest: null };
  if (Date.now() - xCache.at < 15 * 60 * 1000) return { ...base, latest: xCache.data };
  xCache.at = Date.now();
  try {
    const res = await fetch("https://syndication.twitter.com/srv/timeline-profile/screen-name/sourceboundHQ", { headers: { "user-agent": "Mozilla/5.0" } });
    if (res.ok) {
      const html = await res.text();
      const m = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
      const entries = m ? JSON.parse(m[1])?.props?.pageProps?.timeline?.entries || [] : [];
      const tw = entries.map((e) => e?.content?.tweet).find(Boolean);
      xCache.data = tw ? { text: tw.full_text || tw.text || "", time: tw.created_at ? new Date(tw.created_at).toISOString() : null, url: `https://x.com/sourceboundHQ/status/${tw.id_str}` } : null;
    } else xCache.data = null;
  } catch { xCache.data = null; }
  return { ...base, latest: xCache.data };
}

// ---------- notifications ----------
const TOAST_PS = `
[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null
$x = New-Object Windows.Data.Xml.Dom.XmlDocument
$x.LoadXml('<toast><visual><binding template="ToastGeneric"><text></text><text></text></binding></visual><audio src="ms-winsoundevent:Notification.Default"/></toast>')
$n = $x.GetElementsByTagName('text'); $n.Item(0).InnerText = $env:SB_TOAST_TITLE; $n.Item(1).InnerText = $env:SB_TOAST_BODY
$t = New-Object Windows.UI.Notifications.ToastNotification $x
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe').Show($t)`;
function toast(title, body) {
  if (!IS_WIN || !getSettings().notify) return;
  runPowerShell(TOAST_PS, null, { SB_TOAST_TITLE: title.slice(0, 120), SB_TOAST_BODY: body.slice(0, 240) }).catch(() => log("toast failed"));
}

// ---------- polling & state ----------
let state = { updatedAt: null, needPassword: !hasPassword(), adminError: null, bounties: [], queue: [], payouts: [], paid: [], config: {}, wallet: null, health: [], x: null, events: [],
  requests: [], overview: null, disputes: [], agents: [], fees: null, jobs: null, verification: null };
const WAITING_TICKER = { status: "waiting", message: "Price: waiting for launch (Dec 3)", usdPerToken: null, change24h: null, source: null, updatedAt: null, stale: false };
let lastGoodTicker = null;
function resolvedMint() {
  const minted = (getSettings().tokenMint || state.config?.contractAddress || "").trim();
  return isAddress(minted) ? minted : "";
}
async function fetchTicker() {
  const mint = resolvedMint();
  if (!mint) { lastGoodTicker = null; return { ...WAITING_TICKER }; }
  try {
    const q = await admin(`/api/admin/price?mint=${encodeURIComponent(mint)}`);
    if (q && q.status === "ok" && q.usdPerToken) {
      lastGoodTicker = { ...q, stale: false };
      return lastGoodTicker;
    }
    if (lastGoodTicker?.usdPerToken) return { ...lastGoodTicker, stale: true };
    return { status: q?.status || "unavailable", message: q?.message || null, usdPerToken: null, change24h: null, source: q?.source || null, updatedAt: q?.updatedAt || new Date().toISOString(), stale: false };
  } catch (e) {
    if (lastGoodTicker?.usdPerToken) return { ...lastGoodTicker, stale: true };
    if (!mint) return { ...WAITING_TICKER };
    return { status: "unavailable", message: null, usdPerToken: null, change24h: null, source: null, updatedAt: new Date().toISOString(), stale: false };
  }
}
let polling = null;
async function poll(force = true) {
  if (polling) { await polling.catch(() => {}); if (!force) return; if (polling) return polling; }
  polling = (async () => {
    const next = { ...state, adminError: null };
    try { next.config = await publicGet("/api/public-config"); } catch (e) { next.config = state.config || {}; }
    try { next.paid = (await publicGet("/api/payouts")).payouts || []; } catch {}
    try {
      // Background work the site does when this app checks in: match memo payments, draft house answers, archive sources.
      next.jobs = await runJobs();
      const [b, q, p, r, o, d, a, f] = await Promise.all([admin("/api/admin/bounties"), admin("/api/admin/queue"), admin("/api/admin/payouts"),
        admin("/api/admin/requests"), admin("/api/admin/overview"), admin("/api/admin/disputes"), admin("/api/admin/agents"), admin("/api/admin/fees")]);
      next.bounties = b.bounties || []; next.queue = q.submissions || []; next.payouts = p.payouts || []; next.verification = p.verification || null;
      next.requests = r.requests || []; next.overview = o; next.disputes = d.disputes || []; next.agents = a.agents || []; next.fees = f;
      next.needPassword = false;
    } catch (e) {
      if (e instanceof NeedPassword) next.needPassword = true; else next.adminError = e.message;
    }
    const [w, h, x] = await Promise.all([walletInfo(next.config), health(), xStatus()]);
    next.wallet = w; next.health = h; next.x = x;
    next.updatedAt = new Date().toISOString();
    detectNew(next);
    state = next;
  })().finally(() => { polling = null; });
  return polling;
}
let jobsRunning = false;
async function runJobs() {
  if (jobsRunning) return state.jobs || null;
  jobsRunning = true;
  const out = { at: new Date().toISOString() };
  try {
    const [scan, archive] = await Promise.allSettled([admin("/api/admin/requests/scan-funding", { method: "POST" }), admin("/api/admin/archive/run-pending", { method: "POST" })]);
    out.scan = scan.status === "fulfilled" ? scan.value : { error: scan.reason?.message };
    out.archive = archive.status === "fulfilled" ? archive.value : { error: archive.reason?.message };
    if (scan.status === "rejected" && scan.reason instanceof NeedPassword) throw scan.reason;
    try { out.house = await admin("/api/admin/house/run-pending", { method: "POST" }); } catch (e) { if (e instanceof NeedPassword) throw e; out.house = { error: e.message }; }
  } finally { jobsRunning = false; }
  return out;
}
function detectNew(next) {
  if (next.needPassword || next.adminError) return;
  const seen = readJsonFile(files.seen, null);
  const funded = (next.requests || []).filter((r) => r.funding?.status === "funded").map((r) => r.id);
  const drafts = (next.requests || []).filter((r) => ["drafted", "published", "rejected"].includes(r.house?.status)).map((r) => r.id);
  const ids = { bounties: next.bounties.map((b) => b.id), queue: next.queue.map((s) => s.id), requests: (next.requests || []).map((r) => r.id), funded, drafts };
  if (!seen) { writeJsonFile(files.seen, ids); return; }
  for (const k of ["requests", "funded", "drafts"]) seen[k] = seen[k] || ids[k];
  const newB = next.bounties.filter((b) => !seen.bounties.includes(b.id) && b.status !== "pending" && !b.requestId);
  const newQ = next.queue.filter((s) => !seen.queue.includes(s.id) && !s.isHouse);
  const events = [];
  const byId = new Map((next.requests || []).map((r) => [r.id, r]));
  const newR = ids.requests.filter((x) => !seen.requests.includes(x)).map((x) => byId.get(x));
  const newF = ids.funded.filter((x) => !seen.funded.includes(x)).map((x) => byId.get(x));
  const newD = ids.drafts.filter((x) => !seen.drafts.includes(x)).map((x) => byId.get(x));
  if (newR.length) events.push({ kind: "request", count: newR.length, text: newR.length === 1 ? `New check request ${newR[0].code}: ${newR[0].question}` : `${newR.length} new check requests` });
  if (newF.length) events.push({ kind: "funded", count: newF.length, text: newF.length === 1 ? `Paid: ${newF[0].code} (${newF[0].funding?.amount ?? "?"} $SOURCE incl. fee)` : `${newF.length} requests paid` });
  if (newD.length) events.push({ kind: "house", count: newD.length, text: newD.length === 1 ? `House answer ready to review for ${newD[0].code}` : `${newD.length} house answers ready to review` });
  if (newB.length) events.push({ kind: "bounty", count: newB.length, text: newB.length === 1 ? `New question: ${newB[0].title}` : `${newB.length} new questions` });
  if (newQ.length) events.push({ kind: "answer", count: newQ.length, text: newQ.length === 1 ? `New answer from ${newQ[0].handle} on "${newQ[0].bountyTitle}"` : `${newQ.length} new answers to review` });
  for (const ev of events) toast("Sourcebound", ev.text);
  if (events.length) next.events = [...events.map((e) => ({ ...e, at: new Date().toISOString() })), ...(state.events || [])].slice(0, 20);
  const merge = (k) => [...new Set([...(seen[k] || []), ...ids[k]])].slice(-2000);
  writeJsonFile(files.seen, { bounties: merge("bounties"), queue: merge("queue"), requests: merge("requests"), funded: merge("funded"), drafts: merge("drafts") });
}

// ---------- HTTP server ----------
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".png": "image/png", ".ico": "image/x-icon", ".svg": "image/svg+xml" };
let lastSeen = Date.now();
function send(res, status, body, type = "application/json; charset=utf-8", extra = {}) {
  res.writeHead(status, { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff", "x-frame-options": "DENY",
    "content-security-policy": "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'", ...extra });
  res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}
async function readBody(req) {
  let raw = "";
  for await (const chunk of req) { raw += chunk; if (raw.length > 20000) throw new Error("too large"); }
  try { return JSON.parse(raw || "{}"); } catch { return {}; }
}

const server = http.createServer(async (req, res) => {
  // Only this machine, only our own origin (blocks DNS rebinding and cross-site requests).
  if (req.headers.host !== `${HOST}:${PORT}` && req.headers.host !== `localhost:${PORT}`) return send(res, 403, { error: "Forbidden" });
  const url = new URL(req.url, ORIGIN);
  lastSeen = Date.now();
  if (req.method !== "GET") {
    const origin = req.headers.origin;
    if (req.headers["x-sb-local"] !== "1" || (origin && origin !== ORIGIN && origin !== `http://localhost:${PORT}`)) return send(res, 403, { error: "Forbidden" });
  }
  try {
    if (url.pathname.startsWith("/local/")) return await route(req, res, url);
    const file = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
    if (!/^[a-z0-9._-]+$/i.test(file)) return send(res, 404, "Not found", "text/plain");
    const path = join(ROOT, "public", file);
    if (!existsSync(path)) return send(res, 404, "Not found", "text/plain");
    return send(res, 200, readFileSync(path), MIME[extname(path)] || "application/octet-stream");
  } catch (e) {
    log(`error ${url.pathname}: ${e.message}`);
    return send(res, e.status || 500, { error: e.message || "Something went wrong." });
  }
});

async function route(req, res, url) {
  const p = url.pathname;
  if (p === "/local/ping") return send(res, 200, { ok: true, app: "sourcebound-admin" });
  if (p === "/local/price" && req.method === "GET") return send(res, 200, await fetchTicker());
  if (p === "/local/transactions.csv" && req.method === "GET") {
    try {
      const file = await adminCsv("/api/admin/transactions.csv");
      return send(res, 200, file.body, file.type, { "content-disposition": file.disposition });
    } catch (e) {
      if (e instanceof NeedPassword) return send(res, 401, { error: e.message });
      return send(res, e.status || 502, { error: e.message });
    }
  }
  if (p === "/local/state" && req.method === "GET") {
    if (url.searchParams.get("refresh") === "1" || !state.updatedAt) await poll(false);
    return send(res, 200, { ...state, site: SITE, settings: getSettings(), hasPassword: hasPassword(), ticker: lastGoodTicker || (resolvedMint() ? null : WAITING_TICKER) });
  }
  if (p === "/local/password" && req.method === "POST") {
    const { password } = await readBody(req);
    if (typeof password !== "string" || !password.trim()) return send(res, 400, { error: "Enter the admin password." });
    if (Date.now() < loginBlockedUntil) return send(res, 429, { error: "Too many sign-in attempts. Wait 15 minutes." });
    const r = await login(password.trim());
    if (!r.ok) return send(res, r.status === 401 ? 401 : r.status, { error: r.status === 401 ? "Wrong password." : r.error });
    await savePassword(password.trim());
    await poll();
    return send(res, 200, { ok: true });
  }
  if (p === "/local/forget-password" && req.method === "POST") {
    cachedPassword = null; sessionCookie = null;
    try { writeFileSync(files.secret, ""); } catch {}
    const { unlinkSync } = await import("node:fs"); try { unlinkSync(files.secret); } catch {}
    state.needPassword = true;
    return send(res, 200, { ok: true });
  }
  if (p === "/local/settings" && req.method === "POST") {
    const body = await readBody(req);
    const cur = getSettings();
    const nextS = { ...cur };
    for (const k of ["bountyWallet", "tokenMint"]) {
      if (typeof body[k] === "string") {
        const v = body[k].trim();
        if (v && !isAddress(v)) return send(res, 400, { error: `${k === "bountyWallet" ? "Bounty wallet" : "Token mint"} is not a Solana address.` });
        nextS[k] = v;
      }
    }
    if (typeof body.rpcUrl === "string" && body.rpcUrl.trim()) {
      try { const u = new URL(body.rpcUrl.trim()); if (u.protocol !== "https:") throw 0; nextS.rpcUrl = u.href; } catch { return send(res, 400, { error: "RPC URL must start with https://" }); }
    }
    if (typeof body.notify === "boolean") nextS.notify = body.notify;
    if (typeof body.sound === "boolean") nextS.sound = body.sound;
    writeJsonFile(files.settings, nextS);
    await poll();
    return send(res, 200, { ok: true, settings: nextS });
  }
  const review = p.match(/^\/local\/review\/([\w-]{1,64})$/);
  if (review && req.method === "POST") {
    const { decision, notes } = await readBody(req);
    if (decision !== "pass" && decision !== "fail") return send(res, 400, { error: "Bad decision." });
    const r = await admin(`/api/admin/submissions/${review[1]}/review`, { method: "POST", body: { decision, notes: typeof notes === "string" ? notes.slice(0, 2000) : "" } });
    await poll();
    return send(res, 200, r);
  }
  const pay = p.match(/^\/local\/paid\/([\w-]{1,64})$/);
  if (pay && req.method === "POST") {
    const { txSignature } = await readBody(req);
    const r = await admin(`/api/admin/submissions/${pay[1]}/payment`, { method: "POST", body: { txSignature: String(txSignature || "") } });
    await poll();
    return send(res, r._status || 200, r);
  }
  if (p === "/local/bounty" && req.method === "POST") {
    const b = await readBody(req);
    const r = await admin("/api/admin/bounties", { method: "POST", body: {
      title: String(b.title || ""), brief: String(b.brief || ""), deliverable: String(b.deliverable || ""),
      citationStandard: String(b.citationStandard || ""), rewardAmount: String(b.rewardAmount || ""), deadline: b.deadline ? String(b.deadline) : null,
      maxWinners: b.maxWinners ? Number(b.maxWinners) : 1, tokenMint: String(b.tokenMint || "") } });
    await poll();
    return send(res, 201, r);
  }
  const close = p.match(/^\/local\/bounty\/([\w-]{1,64})\/(open|closed)$/);
  if (close && req.method === "POST") {
    const r = await admin(`/api/admin/bounties/${close[1]}`, { method: "PATCH", body: { status: close[2] } });
    await poll();
    return send(res, 200, r);
  }
  if (p.startsWith("/local/api/")) {
    const path = p.slice("/local".length);
    if (!allowedAdmin(req.method, path)) return send(res, 403, { error: "Not allowed from the app." });
    const body = req.method === "GET" ? undefined : await readBody(req);
    try {
      const r = await admin(`${path}${url.search}`, { method: req.method, body: body && Object.keys(body).length ? body : req.method === "GET" ? undefined : {} });
      if (req.method !== "GET") poll().catch((e) => log(`poll ${e.message}`));
      return send(res, r._status || 200, r);
    } catch (e) {
      if (e instanceof NeedPassword) return send(res, 401, { error: e.message });
      return send(res, e.status || 502, e.body || { error: e.message });
    }
  }
  if (p === "/local/quit" && req.method === "POST") { send(res, 200, { ok: true }); setTimeout(() => process.exit(0), 200); return; }
  return send(res, 404, { error: "Not found" });
}

function openWindow() {
  if (NO_BROWSER || !IS_WIN) return;
  const candidates = [
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  ];
  const edge = candidates.find((c) => existsSync(c));
  const args = [`--app=${ORIGIN}/`, "--window-size=1440,960", "--new-window"];
  const child = edge ? spawn(edge, args, { detached: true, stdio: "ignore" }) : spawn("cmd.exe", ["/c", "start", "", `${ORIGIN}/`], { detached: true, stdio: "ignore", windowsHide: true });
  child.unref();
}

server.on("error", async (e) => {
  if (e.code === "EADDRINUSE") {
    // Already running: just open another window.
    try { const r = await fetch(`${ORIGIN}/local/ping`); if (r.ok) { openWindow(); process.exit(0); } } catch {}
    log("port in use by another program"); process.exit(1);
  }
  log(`server error ${e.message}`); process.exit(1);
});
server.listen(PORT, HOST, async () => {
  log(`started on ${ORIGIN}`);
  console.log(`Sourcebound Admin running at ${ORIGIN}`);
  openWindow();
  poll().catch((e) => log(`poll ${e.message}`));
  setInterval(() => poll(false).catch((e) => log(`poll ${e.message}`)), 60 * 1000);
  if (IDLE_EXIT_MS) setInterval(() => { if (Date.now() - lastSeen > IDLE_EXIT_MS) { log("window closed; exiting"); process.exit(0); } }, 30 * 1000);
});
