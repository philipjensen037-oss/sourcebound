"use strict";
const $ = (s, r = document) => r.querySelector(s);
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
let S = null; let tab = (location.hash.slice(1) || "inbox"); let lastEventsKey = "";
const SOLSCAN = "https://solscan.io";

async function api(path, body, method) {
  const m = method || (body === undefined ? "GET" : "POST");
  const opts = m === "GET" ? {} : { method: m, headers: { "content-type": "application/json", "x-sb-local": "1" }, body: JSON.stringify(body ?? {}) };
  const res = await fetch(path, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Error ${res.status}`);
  data._status = res.status;
  return data;
}
// Site admin API through the local app (it adds the session; only listed routes are allowed).
const site = (path, body, method) => api(`/local${path}`, body, method);
function flash(msg) { const t = $("#toast"); t.textContent = msg; t.hidden = false; clearTimeout(flash.t); flash.t = setTimeout(() => (t.hidden = true), 2600); }
let lastTicker = null;
function fmtUsd(n) {
  const x = Number(n);
  if (!Number.isFinite(x) || x <= 0) return "";
  const digits = x >= 1 ? 4 : x >= 0.01 ? 6 : 8;
  const min = x >= 0.01 ? 2 : 4;
  return x.toLocaleString("en-US", { style: "currency", currency: "USD", minimumFractionDigits: min, maximumFractionDigits: digits });
}
function renderTicker(t) {
  const el = $("#ticker");
  if (!el) return;
  if (t && t.status === "ok" && t.usdPerToken) lastTicker = { ...t, stale: false };
  else if (t && lastTicker?.usdPerToken && (t.stale || t.status === "unavailable")) lastTicker = { ...lastTicker, stale: true };
  if (!lastTicker?.usdPerToken) {
    el.className = "ticker";
    el.textContent = (t && t.message) || "Price: waiting for launch (Dec 3)";
    return;
  }
  const src = lastTicker;
  const chg = Number.isFinite(Number(src.change24h)) ? Number(src.change24h) : null;
  const chgCls = chg == null ? "" : chg > 0 ? "chg up" : chg < 0 ? "chg down" : "chg";
  const chgTxt = chg == null ? "" : `${chg > 0 ? "+" : ""}${chg.toFixed(1)}%`;
  const when = src.updatedAt ? new Date(src.updatedAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" }) : "";
  el.className = "ticker" + (src.stale ? " stale" : "");
  el.innerHTML = `<b>$SOURCE ${esc(fmtUsd(src.usdPerToken))}</b>${chgTxt ? ` <span class="${chgCls}">${esc(chgTxt)}</span>` : ""}${src.stale ? ' <span class="stale-tag">stale</span>' : ""}${when ? ` · ${esc(when)}` : ""}`;
}
async function tickPrice() {
  try { renderTicker(await api("/local/price")); }
  catch { if (lastTicker?.usdPerToken) renderTicker({ ...lastTicker, stale: true, status: "unavailable" }); }
}
function ago(iso) { if (!iso) return ""; const s = (Date.now() - new Date(iso)) / 1000; if (s < 60) return "just now"; if (s < 3600) return `${Math.floor(s / 60)}m ago`; if (s < 86400) return `${Math.floor(s / 3600)}h ago`; return `${Math.floor(s / 86400)}d ago`; }
function beep() {
  if (!S?.settings?.sound) return;
  try { const a = new AudioContext(); [660, 990].forEach((f, i) => { const o = a.createOscillator(); const g = a.createGain(); o.frequency.value = f; o.connect(g); g.connect(a.destination); g.gain.setValueAtTime(0.15, a.currentTime + i * 0.18); g.gain.exponentialRampToValueAtTime(0.001, a.currentTime + i * 0.18 + 0.25); o.start(a.currentTime + i * 0.18); o.stop(a.currentTime + i * 0.18 + 0.3); }); } catch {}
}
async function copy(text, label) { try { await navigator.clipboard.writeText(text); flash(`📋 Copied ${label}`); } catch { flash("Copy failed"); } }

async function load(refresh) {
  const btn = $("#refresh"); btn.disabled = true;
  try {
    S = await api(`/local/state${refresh ? "?refresh=1" : ""}`);
    if (S.ticker) renderTicker(S.ticker);
    renderPaidTicker();
    const key = (S.events || []).map((e) => e.at).join();
    if (lastEventsKey && key !== lastEventsKey) beep();
    lastEventsKey = key;
    const typing = [...document.querySelectorAll("#main input, #main textarea")].some((i) => i.type !== "checkbox" && (i.value || document.activeElement === i));
    if (!refresh && typing) { renderBadges(); return; }
    render();
  } catch (e) { $("#banner").hidden = false; $("#banner").textContent = `App server not reachable: ${e.message}`; }
  finally { btn.disabled = false; }
}

function paidTickerText() {
  const paid = S?.config?.paidServices;
  const count = paid?.paidCount ?? S?.fees?.fundedChecks ?? 0;
  const amount = paid?.amountSource ?? S?.fees?.feesTotal;
  const open = paid && "fundingOpen" in paid ? paid.fundingOpen : S?.overview?.launch?.fundingOpen;
  const parts = [`Paid checks: ${count}`];
  if (Number(count) > 0 && amount) parts.push(`${amount} $SOURCE`);
  if (!open) parts.push("Opens Dec 3");
  return parts.join(" · ");
}
function renderPaidTicker() {
  const el = $("#paid-ticker");
  if (el) el.textContent = paidTickerText();
}
function renderBadges() {
  $("#updated").textContent = S.updatedAt ? `Updated ${new Date(S.updatedAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}` : "";
  const bad = (S.health || []).filter((h) => !h.ok).length;
  $("#n-inbox").textContent = (S.events || []).some((e) => Date.now() - new Date(e.at) < 3600e3) ? "new" : "";
  $("#n-review").textContent = S.queue?.length || "";
  $("#n-payouts").textContent = S.payouts?.length || "";
  const pendingReq = (S.requests || []).filter((r) => r.status === "pending_review").length;
  $("#n-requests").textContent = pendingReq || "";
  const openDisp = (S.disputes || []).filter((d) => d.status === "open").length;
  $("#n-people").textContent = openDisp || "";
  $("#n-health").textContent = bad ? bad : ""; $("#n-health").className = bad ? "bad" : "";
}
function render() {
  renderBadges();
  renderPaidTicker();
  const b = $("#banner");
  if (S.adminError) { b.hidden = false; b.textContent = `⚠️ ${S.adminError}`; } else b.hidden = true;
  document.querySelectorAll("#tabs button").forEach((x) => x.classList.toggle("on", x.dataset.tab === tab));
  const m = $("#main");
  if (S.needPassword && tab !== "settings") { m.innerHTML = loginView(); bindLogin(); return; }
  m.innerHTML = ({ inbox: inboxView, requests: requestsView, review: reviewView, payouts: payoutsView, people: peopleView, wallet: walletView, health: healthView, settings: settingsView })[tab]();
  bind();
}

function loginView() {
  return `<div class="login card"><img src="logo.png" alt=""><h2 style="justify-content:center">Welcome</h2>
  <p class="meta" style="justify-content:center">Enter your Sourcebound admin password once. It is locked to your Windows account.</p>
  <input id="pw" type="password" autocomplete="current-password" placeholder="Admin password" autofocus>
  <button class="big pri" id="pwgo" style="margin-top:12px;width:100%">🔓 Unlock</button><p id="pwerr" class="meta"></p></div>`;
}
function bindLogin() {
  const go = async () => {
    const pw = $("#pw"); const btn = $("#pwgo"); btn.disabled = true; $("#pwerr").textContent = "";
    try { await api("/local/password", { password: pw.value }); pw.value = ""; flash("✅ Unlocked"); await load(); }
    catch (e) { $("#pwerr").textContent = e.message; } finally { btn.disabled = false; }
  };
  $("#pwgo").onclick = go; $("#pw").onkeydown = (e) => { if (e.key === "Enter") go(); };
}

function inboxView() {
  const open = S.bounties.filter((b) => b.status === "open");
  const events = (S.events || []).slice(0, 3).map((e) => `<div class="ev">🔔 ${esc(e.text)} <span class="meta">${ago(e.at)}</span></div>`).join("");
  const tiles = `<div class="tiles">
    <div class="tile" data-go="inbox"><b>${open.length}</b><span>Open questions</span></div>
    <div class="tile" data-go="requests"><b>${(S.requests || []).filter((r) => r.status === "pending_review").length}</b><span>Requests to decide</span></div>
    <div class="tile" data-go="requests"><b>${esc(S.fees?.feesTotal ?? "0")}</b><span>Fee revenue ($SOURCE)</span></div>
    <div class="tile" data-go="review"><b>${S.queue.length}</b><span>Answers to review</span></div>
    <div class="tile" data-go="payouts"><b>${S.payouts.length}</b><span>Payouts owed</span></div>
    <div class="tile" data-go="wallet"><b>${S.wallet?.sol != null ? S.wallet.sol.toFixed(3) : "—"}</b><span>SOL in wallet</span></div></div>`;
  const recent = [...S.queue].reverse().slice(0, 6).map((s) => `<div class="card"><h3>💬 ${esc(s.handle)}</h3><div class="meta"><span>${esc(s.bountyTitle)}</span><span>${ago(s.createdAt)}</span></div><button class="big pri" data-go="review">Review →</button></div>`).join("");
  const qs = S.bounties.map((b) => `<div class="card"><div class="row" style="justify-content:space-between"><h3>❓ ${esc(b.title)}</h3><span class="pill ${b.status === "open" ? "" : "warn"}">${esc(b.status)}</span></div>
    <div class="meta"><span class="amount" style="font-size:22px">${esc(b.rewardAmount)} $SOURCE</span><span>🏆 ${b.winners ?? 0}/${b.maxWinners ?? 1} winners</span>${b.closedReason ? `<span class="pill warn">${esc(b.closedReason.replace("_", " "))}</span>` : ""}${b.requestId ? '<span class="pill">from request</span>' : ""}<span>${ago(b.createdAt)}</span>${b.deadline ? `<span>Due ${new Date(b.deadline).toLocaleDateString()}</span>` : ""}${b.plantedFake ? '<span class="pill warn">test</span>' : ""}</div>
    <div class="row"><a class="big ghost" target="_blank" href="${esc(S.site)}/bounties/${esc(b.id)}">Open ↗</a>
    ${b.status === "pending" ? '<span class="meta">Waiting for request approval</span>' : `<button class="big ghost" data-bstatus="${esc(b.id)}" data-to="${b.status === "open" ? "closed" : "open"}">${b.status === "open" ? "Close" : "Reopen"}</button>`}
    <input data-maxw="${esc(b.id)}" type="number" min="1" max="50" value="${esc(b.maxWinners ?? 1)}" style="width:80px" title="Max winners"><button class="big ghost" data-setmaxw="${esc(b.id)}">Set max winners</button>
    ${b.tokenMint ? `<button class="big ghost" data-facts="${esc(b.tokenMint)}">⛓ Chain facts</button>` : ""}</div><div data-factsbox="${esc(b.tokenMint || "")}"></div></div>`).join("");
  return `${events ? `<div class="events">${events}</div>` : ""}${tiles}
  ${recent ? `<h2>💬 New answers</h2><div class="grid">${recent}</div>` : ""}
  <h2>❓ Questions & bounties <button class="big pri" id="newq" style="margin-left:auto">＋ New question</button></h2>
  <div id="newform"></div>
  ${qs ? `<div class="grid">${qs}</div>` : `<div class="empty">No questions yet. Tap ＋ New question to post one.</div>`}`;
}
function newQuestionForm() {
  return `<div class="card" style="margin-bottom:16px"><label>Question</label><input id="q-title" maxlength="160" placeholder="e.g. Who controls the mint authority of token X?">
  <label>Brief</label><textarea id="q-brief" rows="3" placeholder="What should researchers find?"></textarea>
  <label>Deliverable</label><input id="q-deliv" placeholder="A short answer with quoted claims">
  <label>Citation rule</label><input id="q-cite" value="Every claim needs a public source URL with the quoted text.">
  <div class="row"><div style="flex:1"><label>Reward ($SOURCE)</label><input id="q-reward" inputmode="numeric" placeholder="1000"></div><div style="flex:1"><label>Deadline (optional)</label><input id="q-dead" type="date"></div></div>
  <div class="row"><div style="flex:1"><label>Max winners</label><input id="q-maxw" type="number" min="1" max="50" value="1"></div><div style="flex:2"><label>Token mint the question is about (optional, shows chain facts)</label><input id="q-mint" placeholder="Solana mint address"></div></div>
  <div class="row" style="margin-top:8px"><button class="big ok" id="q-save">Post question</button><button class="big ghost" id="q-cancel">Cancel</button></div><p id="q-err" class="meta"></p></div>`;
}

function flagPills(flags) { return (flags || []).map((f) => `<span class="pill warn" title="${esc(f.label)}">🚩 ${esc(f.label)}</span>`).join(" "); }
const MATCH = { exact: "✅ exact", normalized: "✅ normalized", close: "🟡 close, needs review", none: "❌ not found", unchecked: "⚪ unchecked" };
function reviewView() {
  if (!S.queue.length) return `<h2>✅ Review</h2><div class="empty">Nothing waiting. New answers show up here and ping you.</div>`;
  return `<h2>✅ Answers waiting <small>${S.queue.length}</small></h2><div class="grid">${S.queue.map((s) => {
    const checks = (s.checks || []).map((c) => { const hits = c.result?.hits || []; const found = hits.filter((h) => h.found).length; let host = c.url; try { host = new URL(c.url).hostname; } catch {}
      return `<div>${c.httpStatus && c.httpStatus < 400 ? "🟢" : "🔴"} <a target="_blank" href="${esc(c.url)}">${esc(host)}</a> ${c.httpStatus ?? esc(c.error || "")}${hits.length ? ` · quotes found ${found}/${hits.length}` : c.result?.searchable === false ? " · not searchable" : ""}${c.changedSinceFirstCheck ? ' <span class="pill warn">page changed since first check</span>' : ""}
      ${c.archive?.url ? ` · <a target="_blank" href="${esc(c.archive.url)}">archived ↗</a>` : c.archive?.status ? ` · archive ${esc(c.archive.status)}` : ""}
      ${hits.length ? `<ul class="meta">${hits.map((h) => `<li>${MATCH[h.match] || ""}${h.similarity != null && h.match === "close" ? ` ${Math.round(h.similarity * 100)}%` : ""}: “${esc(h.claim.slice(0, 140))}”</li>`).join("")}</ul>` : ""}</div>`; }).join("");
    const house = s.isHouse;
    return `<div class="card"><div class="row" style="justify-content:space-between"><h3>${house ? "🏠 Sourcebound house answer" : `💬 ${esc(s.handle)}`}</h3>${s.plantedFake ? '<span class="pill warn">planted test</span>' : ""}${house ? '<span class="pill">not paid · approve = publish</span>' : ""}</div>
    <div class="meta"><span>❓ ${esc(s.bountyTitle)}</span><span>${ago(s.createdAt)}</span>${s.checkRun > 1 ? `<span>check run ${s.checkRun}</span>` : ""}</div>
    ${flagPills(s.flags)}
    <div class="answer">${esc(s.answer)}</div>
    ${s.claims?.length ? `<details><summary>Quoted claims (${s.claims.length})</summary><ul>${s.claims.map((c) => `<li>${esc(c)}</li>`).join("")}</ul></details>` : ""}
    <div class="checks">${checks || '<span class="meta">No source checks</span>'}</div>
    <div class="row"><button class="big ghost" data-recheck="${esc(s.id)}">🔁 Re-check sources</button><button class="big ghost" data-archive="${esc(s.id)}">🗄 Archive sources</button></div>
    <input data-notes="${esc(s.id)}" placeholder="Note (optional${house ? "" : ", shown to the submitter on reject"})">
    <div class="row"><button class="big ok" data-review="${esc(s.id)}" data-d="pass" ${s.plantedFake ? "disabled title='Planted tests are never paid'" : ""} style="flex:1">${house ? "✔ Publish" : "✔ Approve"}</button>
    <button class="big no" data-review="${esc(s.id)}" data-d="fail" style="flex:1">✖ ${house ? "Don't publish" : "Reject"}</button></div></div>`; }).join("")}</div>`;
}

function payoutsView() {
  const wallet = S.wallet || {};
  const total = S.payouts.filter((p) => !p.pendingTxSignature).reduce((n, p) => n + Number(p.amount || 0), 0);
  const bal = wallet.sourceNum;
  const enough = bal == null ? null : bal >= total;
  const lines = S.payouts.filter((p) => !p.pendingTxSignature).map((p) => `${p.payoutAddress},${p.amount}`).join("\n");
  const owed = S.payouts.map((p) => {
    const pc = p.paymentCheck;
    const pending = p.pendingTxSignature ? `<div class="ev">⏳ Waiting for on-chain verification of <a target="_blank" href="${SOLSCAN}/tx/${esc(p.pendingTxSignature)}">${esc(p.pendingTxSignature.slice(0, 16))}…</a>${pc ? ` · ${esc(pc.status)}: ${esc(pc.detail)}` : ""}
      <div class="row"><button class="big ok" data-retry="${esc(p.id)}">🔁 Check again</button><button class="big ghost" data-clearpay="${esc(p.id)}">Clear (wrong tx)</button></div></div>` : "";
    return `<div class="card"><div class="row" style="justify-content:space-between"><h3>💸 ${esc(p.handle)}</h3><span class="meta">${esc(p.bountyTitle)}</span></div>
    ${flagPills(p.flags)}
    <div class="row"><span class="amount">${esc(p.amount)}</span><span>$SOURCE</span><button class="big ghost" data-copy="${esc(p.amount)}" data-label="amount">📋 Amount</button></div>
    <div class="row"><span class="mono">${esc(p.payoutAddress)}</span><button class="big ghost" data-copy="${esc(p.payoutAddress)}" data-label="wallet address">📋 Address</button></div>
    <div class="row"><a class="big ghost" target="_blank" href="${SOLSCAN}/account/${esc(p.payoutAddress)}">🔎 Solscan</a></div>
    ${pending || `<label>After you send it in Phantom, paste the transaction signature or Solscan link. It is checked on Solana (amount, from the bounty wallet, to this address) before it counts as paid.</label>
    <div class="row"><input data-sig="${esc(p.id)}" placeholder="Transaction signature" style="flex:1"><button class="big ok" data-paid="${esc(p.id)}">Verify &amp; mark paid</button></div>`}</div>`; }).join("");
  const paid = (S.paid || []).slice(0, 15).map((p) => `<tr><td>${esc(p.handle)}</td><td>${esc(p.amount)} $SOURCE</td><td>${esc(p.bountyTitle)}</td><td>${p.paidAt ? new Date(p.paidAt).toLocaleDateString() : ""}</td><td>${p.verifiedOnChain ? "✅ verified" : ""}</td><td>${p.txSignature ? `<a target="_blank" href="${SOLSCAN}/tx/${esc(p.txSignature)}">tx ↗</a>` : ""}</td></tr>`).join("");
  const batch = S.payouts.length ? `<div class="card" style="margin-bottom:16px"><h3>📦 Batch</h3>
    <div class="tiles"><div class="tile"><b>${S.payouts.length}</b><span>payouts owed</span></div><div class="tile"><b>${total.toLocaleString()}</b><span>$SOURCE still to send</span></div>
    <div class="tile"><b>${bal == null ? "—" : bal.toLocaleString()}</b><span>$SOURCE in bounty wallet</span></div></div>
    ${enough === false ? '<div class="ev">⚠️ The bounty wallet holds less $SOURCE than the batch needs.</div>' : ""}
    ${S.verification && S.verification !== "on" ? `<div class="ev">ℹ️ Payment verification is ${esc(S.verification)}. Marked payments wait until it is on.</div>` : ""}
    <div class="row"><button class="big ghost" data-copy="${esc(lines)}" data-label="address,amount list">📋 Copy all (address,amount)</button><a class="big ghost" target="_blank" href="${esc(S.site)}/api/admin/payouts.csv">⬇ CSV (web admin login)</a></div></div>` : "";
  return `<h2>💸 Payouts owed <small>Send by hand in Phantom. This app never sends tokens.</small></h2>${batch}
  ${owed ? `<div class="grid">${owed}</div>` : `<div class="empty">No payouts owed. Approved answers land here.</div>`}
  <h2 style="margin-top:28px">🧾 Paid</h2>${paid ? `<div class="card"><table>${paid}</table></div>` : `<div class="empty">No payments recorded yet.</div>`}`;
}

const STEP = { done: "✅", running: "⏳", waiting: "▫️", stopped: "⛔" };
function requestsView() {
  const f = S.fees || {};
  const jobs = S.jobs || {};
  const txs = (f.transactions || f.recent || []).map((row) => {
    const when = row.paidAt || row.fundedAt ? new Date(row.paidAt || row.fundedAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short", timeZoneName: "short" }) : "";
    const amount = row.amountSource || row.fee || "";
    const status = row.status ? (row.status === "verified" ? "Verified on-chain" : "Recorded by you") : (row.verified ? "Verified on-chain" : "Recorded by you");
    const wallet = row.payerWallet || "—";
    const url = row.txUrl || (row.txSignature ? `${SOLSCAN}/tx/${row.txSignature}` : "");
    const service = row.service || "Token Check Desk fee";
    const id = row.code || row.requestId || "";
    return `<tr><td>${esc(when)}</td><td>${esc(service)}</td><td>${esc(amount)} $SOURCE</td><td class="mono" style="background:none">${esc(wallet)}</td><td>${url ? `<a target="_blank" href="${esc(url)}">Solscan ↗</a>` : ""}</td><td>${esc(status)}</td><td>${esc(id)}</td></tr>`;
  }).join("");
  const head = `<h2>🧾 Check requests <button class="big ghost" id="scanfund" style="margin-left:auto">🔎 Scan for memo payments now</button></h2>
  <div class="tiles"><div class="tile"><b>${esc(f.feesTotal ?? "0")}</b><span>Fee revenue, $SOURCE (${esc(f.fundedChecks ?? 0)} paid checks)</span></div>
  <div class="tile"><b>${esc(f.feesVerified ?? "0")}</b><span>Verified on-chain</span></div><div class="tile"><b>${esc(f.feesOwnerRecorded ?? "0")}</b><span>Recorded by you, not verified</span></div></div>
  <div class="card" style="margin-bottom:16px"><h3>Paid transaction ledger</h3>
    <div class="row"><button class="big ghost" id="tx-csv">⬇ Download CSV (Excel)</button></div>
    ${txs ? `<div style="overflow-x:auto"><table><tr><th>Date and time</th><th>Service</th><th>$SOURCE amount</th><th>Payer wallet</th><th>Solscan</th><th>Status</th><th>Request</th></tr>${txs}</table></div>` : `<div class="empty">No paid service transactions yet. This stays at 0 until a check is paid or verified.</div>`}</div>
  <p class="meta">Auto: memo scan ${esc(jobs.scan?.detail || jobs.scan?.error || "—")} · house drafts ${jobs.house?.ran ?? esc(jobs.house?.error || "—")} · ${jobs.at ? ago(jobs.at) : ""}</p>`;
  const rows = (S.requests || []).map((r) => {
    const h = r.house || {};
    const tl = (r.timeline || []).map((t) => `<li>${STEP[t.state] || ""} ${esc(t.label)} <span class="meta">${t.at ? ago(t.at) : ""}</span></li>`).join("");
    const funded = r.funding?.status === "funded";
    const decide = r.status === "pending_review" ? `<div class="row"><label style="margin:0">Max winners <input data-rmaxw="${esc(r.id)}" type="number" min="1" max="50" value="1" style="width:70px"></label>
      ${funded ? "" : `<label style="margin:0"><input type="checkbox" data-unfunded="${esc(r.id)}" style="width:auto"> Approve unpaid (owner-funded)</label>`}</div>
      <input data-rnotes="${esc(r.id)}" placeholder="Note to requester (optional; shown if declined)">
      <div class="row"><button class="big ok" data-approve="${esc(r.id)}" style="flex:1">✔ Approve${Number(r.rewardAmount) > 0 ? " & post to board" : ""}</button><button class="big no" data-reject="${esc(r.id)}" style="flex:1">✖ Decline</button></div>` : "";
    const match = !funded && r.status !== "rejected" ? `<details><summary>Match a payment by hand</summary><div class="row"><input data-msig="${esc(r.id)}" placeholder="Transaction signature or Solscan link" style="flex:1">
      <label style="margin:0"><input type="checkbox" data-force="${esc(r.id)}" style="width:auto"> Record even if it can't be verified yet</label><button class="big ok" data-match="${esc(r.id)}">Match</button></div></details>` : "";
    return `<div class="card"><div class="row" style="justify-content:space-between"><h3>🧾 ${esc(r.code)}</h3><span class="pill ${r.status === "rejected" ? "warn" : ""}">${esc(r.status.replace("_", " "))}</span></div>
    <div class="answer">${esc(r.question)}${r.details ? `\n\n${esc(r.details)}` : ""}</div>
    <div class="meta"><span class="mono">${esc(r.tokenMint)}</span><span>${r.requesterHandle ? esc(r.requesterHandle) : "anonymous"}</span><span>${ago(r.createdAt)}</span>${r.ownerNotes?.startsWith("Flag") ? `<span class="pill warn">🚩 ${esc(r.ownerNotes)}</span>` : ""}</div>
    <div class="meta"><span>Fee ${esc(r.fee?.amount)} $SOURCE (${esc(r.feeQuote?.source || "flat")})</span><span>Reward ${esc(r.rewardAmount)}</span><span><b>Total ${esc(r.totalAmount)}</b></span>
      <span>${funded ? `💰 paid ${esc(r.funding.amount)} ${r.funding.verifiedOnChain ? "✅ verified" : "(recorded by you)"}` : "unpaid"}</span>${r.funding?.txUrl ? `<a target="_blank" href="${esc(r.funding.txUrl)}">tx ↗</a>` : ""}</div>
    <div class="ev">🏠 House answer: <b>${esc(h.status)}</b> ${h.detail ? `· ${esc(h.detail)}` : ""} ${h.costUsd != null ? `· cost $${Number(h.costUsd).toFixed(4)}` : ""} · ${esc(h.mode || "")}
      ${h.status === "drafted" ? '<button class="big pri" data-go="review">Review →</button>' : ""}${r.bountyId && r.status !== "rejected" && !["running", "published"].includes(h.status) ? `<button class="big ghost" data-house="${esc(r.id)}">${h.submissionId ? "🔁 Redo" : "▶ Draft now"}</button>` : ""}</div>
    <details><summary>Timeline</summary><ul>${tl}</ul></details>
    <div class="row"><button class="big ghost" data-facts="${esc(r.tokenMint)}">⛓ Chain facts</button><a class="big ghost" target="_blank" href="${esc(S.site)}/request/${esc(r.code)}">Requester page ↗</a>${r.factsSnapshotUrl ? `<a class="big ghost" target="_blank" href="${esc(r.factsSnapshotUrl)}">Evidence ↗</a>` : ""}</div>
    <div data-factsbox="${esc(r.tokenMint)}"></div>${match}${decide}</div>`; }).join("");
  return `${head}${rows ? `<div class="grid">${rows}</div>` : '<div class="empty">No requests yet. They come from the public /request page.</div>'}`;
}

function factsHtml(data) {
  const r = data.report;
  if (!r) return `<div class="ev">⚠️ ${esc(data.error || "Chain facts unavailable.")}</div>`;
  return `<div class="card"><div class="meta"><span>Read ${new Date(r.fetchedAt).toLocaleString()}</span><span>${esc(r.source)}</span>${data.stale ? "<span>older copy</span>" : ""}</div>
  <table>${r.facts.map((f) => `<tr><td><b>${esc(f.label)}</b></td><td class="mono" style="background:none">${esc(f.value)}</td><td class="meta">${esc(f.note || "")}</td></tr>`).join("")}</table>
  ${r.largestAccounts?.length ? `<details><summary>Largest accounts (${r.largestAccounts.length})</summary><table>${r.largestAccounts.map((h) => `<tr><td>${h.rank}</td><td class="mono" style="background:none">${esc((h.holder || "?").slice(0, 8))}…</td><td>${esc(h.holderType)}</td><td>${esc(h.shareOfSupply)}</td></tr>`).join("")}</table></details>` : ""}
  ${r.notes.map((n) => `<p class="meta">${esc(n)}</p>`).join("")}</div>`;
}

function peopleView() {
  const disputes = (S.disputes || []).map((d) => `<div class="card"><div class="row" style="justify-content:space-between"><h3>⚖️ ${esc(d.handle)}</h3><span class="pill ${d.status === "open" ? "warn" : ""}">${esc(d.status)}</span></div>
    <div class="meta"><span>${esc(d.bountyTitle)}</span><span>${ago(d.createdAt)}</span></div>
    <p><b>Their reason:</b> ${esc(d.reason)}</p><p class="meta">Your rejection note: ${esc(d.reviewNotes || "—")}</p>
    ${d.status === "open" ? `<input data-dnotes="${esc(d.id)}" placeholder="Note (optional)"><div class="row"><button class="big ok" data-dispute="${esc(d.id)}" data-d="reopen" style="flex:1">🔁 Re-open for review</button><button class="big no" data-dispute="${esc(d.id)}" data-d="uphold" style="flex:1">Keep rejection</button></div>` : `<p class="meta">${esc(d.ownerNotes || "")}</p>`}</div>`).join("");
  const agents = (S.agents || []).map((a) => `<tr><td><b>${esc(a.handle)}</b>${a.hasApiKey ? " 🔑" : ""}</td><td>${a.submitted}</td><td>${a.inReview}</td><td>${a.passed}</td><td>${a.failed}</td><td>${a.paid} (${esc(a.paidTotal)} $SOURCE)</td><td>${a.quotesMatched}/${a.quotesChecked}${a.quotesCloseMatch ? ` · ${a.quotesCloseMatch} close` : ""}</td></tr>`).join("");
  return `<h2>⚖️ Disputes</h2>${disputes ? `<div class="grid">${disputes}</div>` : '<div class="empty">No disputes.</div>'}
  <h2 style="margin-top:28px">👥 Researchers & agents <small>plain counts, no scores</small></h2>
  ${agents ? `<div class="card"><table><tr><th>Handle</th><th>Sent</th><th>In review</th><th>Passed</th><th>Failed</th><th>Paid</th><th>Quotes matched</th></tr>${agents}</table></div>` : '<div class="empty">No submissions yet.</div>'}`;
}

function walletView() {
  const w = S.wallet || {};
  const tokenBlock = w.mint ? `<div class="tile"><b>${w.source ?? "—"}</b><span>$SOURCE</span></div>` : `<div class="tile"><b style="font-size:24px">Not live until Dec 3</b><span>$SOURCE balance (add token mint in ⚙️)</span></div>`;
  if (!w.wallet) return `<h2>👛 Bounty wallet</h2><div class="notlive">Not live until Dec 3<small>Add the bounty wallet address in ⚙️ Settings.</small></div>`;
  const txs = (w.txs || []).map((t) => `<tr><td>${t.ok ? "🟢" : "🔴"}</td><td class="mono" style="background:none">${esc(t.signature.slice(0, 20))}…</td><td>${t.time ? new Date(t.time).toLocaleString() : ""}</td><td><a target="_blank" href="${SOLSCAN}/tx/${esc(t.signature)}">Solscan ↗</a></td></tr>`).join("");
  return `<h2>👛 Bounty wallet <small>read-only</small></h2>
  <div class="row" style="margin-bottom:14px"><span class="mono">${esc(w.wallet)}</span><button class="big ghost" data-copy="${esc(w.wallet)}" data-label="wallet">📋 Copy</button>
  <a class="big pri" target="_blank" href="${SOLSCAN}/account/${esc(w.wallet)}">🔎 Open in Solscan</a>
  <a class="big ghost" target="_blank" href="https://phantom.app/ul/browse/${encodeURIComponent(`${SOLSCAN}/account/${w.wallet}`)}?ref=${encodeURIComponent("https://solscan.io")}">👻 Open in Phantom</a></div>
  ${w.error ? `<div class="ev">⚠️ ${esc(w.error)}</div>` : ""}
  <div class="tiles"><div class="tile"><b>${w.sol != null ? w.sol.toFixed(4) : "—"}</b><span>SOL</span></div>${tokenBlock}
  ${w.mint ? `<a class="tile" style="text-decoration:none;color:inherit" target="_blank" href="${SOLSCAN}/token/${esc(w.mint)}"><b style="font-size:24px">Token ↗</b><span>${esc(w.mint.slice(0, 12))}…</span></a>` : ""}</div>
  <h2>Recent transactions</h2>${txs ? `<div class="card"><table>${txs}</table></div>` : `<div class="empty">No transactions yet.</div>`}`;
}

function healthView() {
  const rows = (S.health || []).map((h) => `<a class="hrow" target="_blank" href="${esc(h.url)}"><span><span class="dot ${h.ok ? "g" : "r"}"></span>${esc(h.path)}</span><span class="meta">${h.status ?? esc(h.error || "down")} · ${h.ms}ms</span></a>`).join("");
  const x = S.x || {}; const lp = x.latest;
  return `<h2>📡 Site health <small>${esc(S.site)}</small></h2><div class="health">${rows}</div>
  <div class="row" style="margin-top:14px"><a class="big ghost" target="_blank" href="${esc(S.site)}">🌐 Open site</a><a class="big ghost" target="_blank" href="${esc(S.site)}/admin">🔐 Web admin</a><a class="big ghost" target="_blank" href="https://pump.fun/profile/SourceBoundHQ">🚀 pump.fun</a></div>
  <h2 style="margin-top:28px">𝕏 @sourceboundHQ</h2><div class="card">${lp ? `<div class="answer">${esc(lp.text)}</div><div class="meta">${ago(lp.time)}</div><div class="row"><a class="big ghost" target="_blank" href="${esc(lp.url)}">Open post ↗</a>` : `<div class="meta">Latest post isn't readable without signing in. Open X to see it.</div><div class="row">`}
  <a class="big pri" target="_blank" href="${esc(x.url || "https://x.com/sourceboundHQ")}">Open @sourceboundHQ ↗</a></div></div>`;
}

function settingsView() {
  const s = S.settings;
  return `<h2>⚙️ Settings</h2><div class="card" style="max-width:760px">
  <label>Bounty wallet (public address)</label><input id="s-wallet" value="${esc(s.bountyWallet)}" placeholder="${esc(S.config?.bountyWallet || "Solana address")}">
  <label>$SOURCE token mint (fill in on Dec 3)</label><input id="s-mint" value="${esc(s.tokenMint)}" placeholder="${esc(S.config?.contractAddress || "Not live until Dec 3")}">
  <label>Solana RPC</label><input id="s-rpc" value="${esc(s.rpcUrl)}">
  <div class="row" style="margin-top:10px"><label style="margin:0"><input type="checkbox" id="s-notify" style="width:auto" ${s.notify ? "checked" : ""}> Windows notifications</label>
  <label style="margin:0"><input type="checkbox" id="s-sound" style="width:auto" ${s.sound ? "checked" : ""}> Sound</label></div>
  <div class="row" style="margin-top:10px"><button class="big ok" id="s-save">Save</button><button class="big ghost" id="s-test">🔔 Test sound</button></div><p id="s-err" class="meta"></p>
  <p class="meta">Public addresses only. Never enter a private key or seed phrase here.</p></div>
  <div class="card" style="max-width:760px;margin-top:16px"><h3>🧾 Check fee & automation (saved on the site)</h3>
  <div class="row"><div style="flex:1"><label>Fee in USD (paid in $SOURCE)</label><input id="f-usd" value="${esc(S.overview?.settings?.feeUsd ?? "0.50")}"></div>
  <div style="flex:1"><label>Flat fee in $SOURCE when no quote is available</label><input id="f-flat" value="${esc(S.overview?.settings?.feeFlatSource ?? "")}"></div></div>
  <label style="margin-top:8px"><input type="checkbox" id="f-auto" style="width:auto" ${S.overview?.settings?.autoPublishFacts ? "checked" : ""}> Publish raw chain facts to the requester as soon as the fee arrives (the written answer still waits for you)</label>
  <div class="row" style="margin-top:8px"><button class="big ok" id="f-save">Save fee settings</button></div><p id="f-err" class="meta"></p>
  <p class="meta">Before launch there is no public quote, so the flat amount is used. Site status: ${esc(S.overview?.launch?.payoutVerification || "")} · house answers: ${esc(S.overview?.launch?.houseAnswerMode || "")}</p></div>
  <div class="card" style="max-width:760px;margin-top:16px"><h3>🔐 Admin password</h3><p class="meta">${S.hasPassword ? "Saved, locked to your Windows account (DPAPI)." : "Not saved yet."}</p>
  <div class="row"><button class="big ghost" id="s-forget">Change password</button><button class="big no" id="s-quit">⏻ Quit app</button></div></div>`;
}

function bind() {
  document.querySelectorAll("[data-go]").forEach((el) => (el.onclick = () => { tab = el.dataset.go; render(); }));
  document.querySelectorAll("[data-copy]").forEach((el) => (el.onclick = () => copy(el.dataset.copy, el.dataset.label)));
  document.querySelectorAll("[data-review]").forEach((el) => (el.onclick = async () => {
    const id = el.dataset.review; const d = el.dataset.d; el.disabled = true;
    try { await api(`/local/review/${id}`, { decision: d, notes: document.querySelector(`[data-notes="${id}"]`)?.value || "" }); flash(d === "pass" ? "✅ Approved — now in Payouts" : "✖ Rejected"); await load(); }
    catch (e) { flash(`⚠️ ${e.message}`); el.disabled = false; }
  }));
  document.querySelectorAll("[data-paid]").forEach((el) => (el.onclick = async () => {
    const id = el.dataset.paid; const sig = document.querySelector(`[data-sig="${id}"]`).value.trim();
    if (!sig) return flash("Paste the transaction signature first");
    el.disabled = true;
    try { const r = await api(`/local/paid/${id}`, { txSignature: sig }); flash(r._status === 202 ? `⏳ Saved. ${r.verification?.detail || "Waiting for on-chain verification."}` : "✅ Verified on-chain and marked paid"); await load(); } catch (e) { flash(`⚠️ ${e.message}`); el.disabled = false; }
  }));
  document.querySelectorAll("[data-bstatus]").forEach((el) => (el.onclick = async () => {
    el.disabled = true; try { await api(`/local/bounty/${el.dataset.bstatus}/${el.dataset.to}`, {}); flash("Saved"); await load(); } catch (e) { flash(`⚠️ ${e.message}`); el.disabled = false; }
  }));
  const act = (sel, fn) => document.querySelectorAll(sel).forEach((el) => (el.onclick = async () => { el.disabled = true; try { await fn(el); } catch (e) { flash(`⚠️ ${e.message}`); } finally { el.disabled = false; } }));
  const val = (attr, id) => document.querySelector(`[${attr}="${id}"]`);
  act("[data-approve]", async (el) => { const id = el.dataset.approve; const r = await site(`/api/admin/requests/${id}/approve`, { maxWinners: Number(val("data-rmaxw", id)?.value || 1), allowUnfunded: Boolean(val("data-unfunded", id)?.checked), notes: val("data-rnotes", id)?.value || undefined }); flash(`✅ Approved${r.house ? ` · house answer ${r.house.status}` : ""}`); await load(true); });
  act("[data-reject]", async (el) => { const id = el.dataset.reject; if (!confirm("Decline this request? If it was paid, refund the $SOURCE by hand.")) return; await site(`/api/admin/requests/${id}/reject`, { notes: val("data-rnotes", id)?.value || "" }); flash("Declined"); await load(true); });
  act("[data-match]", async (el) => { const id = el.dataset.match; const r = await site(`/api/admin/requests/${id}/match-funding`, { txSignature: val("data-msig", id)?.value.trim(), force: Boolean(val("data-force", id)?.checked) }); flash(r._status === 202 ? `⏳ ${r.detail}` : `✅ ${r.detail}`); await load(true); });
  act("[data-house]", async (el) => { flash("🏠 Drafting… (up to a minute)"); const r = await site(`/api/admin/requests/${el.dataset.house}/house`, {}); flash(`🏠 ${r.house?.status}: ${r.house?.detail || ""}`); await load(true); });
  act("#scanfund", async () => { const r = await site("/api/admin/requests/scan-funding", {}); flash(r.matched?.length ? `💰 Matched ${r.matched.length}` : `🔎 ${r.detail}`); await load(true); });
  act("[data-facts]", async (el) => { const mint = el.dataset.facts; const box = document.querySelector(`[data-factsbox="${mint}"]`); box.innerHTML = '<p class="meta">Reading Solana…</p>'; const d = await site(`/api/admin/chain-facts/${mint}?refresh=1`).catch((e) => ({ error: e.message })); box.innerHTML = factsHtml(d); });
  act("[data-setmaxw]", async (el) => { const id = el.dataset.setmaxw; await site(`/api/admin/bounties/${id}`, { maxWinners: Number(val("data-maxw", id).value) }, "PATCH"); flash("✅ Max winners saved"); await load(true); });
  act("[data-recheck]", async (el) => { await site(`/api/admin/submissions/${el.dataset.recheck}/recheck`, {}); flash("🔁 Re-checked"); await load(true); });
  act("[data-archive]", async (el) => { const r = await site(`/api/admin/submissions/${el.dataset.archive}/archive`, {}); flash(`🗄 Archived ${r.archived}`); await load(true); });
  act("[data-retry]", async (el) => { const r = await site(`/api/admin/submissions/${el.dataset.retry}/payment/retry`, {}); flash(r._status === 202 ? `⏳ ${r.verification?.detail || "Still waiting"}` : "✅ Verified and paid"); await load(true); });
  act("[data-clearpay]", async (el) => { await site(`/api/admin/submissions/${el.dataset.clearpay}/payment/clear`, {}); flash("Cleared"); await load(true); });
  act("[data-dispute]", async (el) => { const id = el.dataset.dispute; await site(`/api/admin/disputes/${id}/resolve`, { decision: el.dataset.d, notes: val("data-dnotes", id)?.value || "" }); flash("Saved"); await load(true); });
  act("#tx-csv", async () => {
    try {
      const res = await fetch("/local/transactions.csv");
      if (!res.ok) { const data = await res.json().catch(() => ({})); throw new Error(data.error || `Error ${res.status}`); }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a"); a.href = url; a.download = "sourcebound-transactions.csv"; a.click();
      URL.revokeObjectURL(url);
      flash("✅ CSV downloaded");
    } catch (e) { flash(e.message || "CSV download failed"); }
  });
  act("#f-save", async () => { $("#f-err").textContent = ""; try { await site("/api/admin/settings", { feeUsd: $("#f-usd").value.trim(), feeFlatSource: $("#f-flat").value.trim(), autoPublishFacts: $("#f-auto").checked }, "PATCH"); flash("✅ Fee settings saved"); await load(true); } catch (e) { $("#f-err").textContent = e.message; } });
  const nq = $("#newq"); if (nq) nq.onclick = () => {
    $("#newform").innerHTML = newQuestionForm();
    $("#q-cancel").onclick = () => ($("#newform").innerHTML = "");
    $("#q-save").onclick = async () => {
      const btn = $("#q-save"); btn.disabled = true;
      try { await api("/local/bounty", { title: $("#q-title").value, brief: $("#q-brief").value, deliverable: $("#q-deliv").value, citationStandard: $("#q-cite").value, rewardAmount: $("#q-reward").value, maxWinners: $("#q-maxw").value, tokenMint: $("#q-mint").value.trim(), deadline: $("#q-dead").value ? new Date($("#q-dead").value + "T23:59:00").toISOString() : "" }); flash("✅ Question posted"); await load(); }
      catch (e) { $("#q-err").textContent = e.message; btn.disabled = false; }
    };
  };
  const ss = $("#s-save"); if (ss) {
    ss.onclick = async () => { try { await api("/local/settings", { bountyWallet: $("#s-wallet").value, tokenMint: $("#s-mint").value, rpcUrl: $("#s-rpc").value, notify: $("#s-notify").checked, sound: $("#s-sound").checked }); flash("✅ Saved"); await load(); await tickPrice(); } catch (e) { $("#s-err").textContent = e.message; } };
    $("#s-test").onclick = () => { const o = S.settings.sound; S.settings.sound = true; beep(); S.settings.sound = o; };
    $("#s-forget").onclick = async () => { await api("/local/forget-password", {}); tab = "inbox"; await load(); };
    $("#s-quit").onclick = async () => { await api("/local/quit", {}).catch(() => {}); window.close(); };
  }
}

document.querySelectorAll("#tabs button").forEach((b) => (b.onclick = () => { tab = b.dataset.tab; render(); }));
$("#refresh").onclick = () => load(true);
load();
tickPrice();
setInterval(() => load(), 60 * 1000);           // auto-refresh every minute
setInterval(() => tickPrice(), 30 * 1000);      // $SOURCE ticker
setInterval(() => fetch("/local/ping").catch(() => {}), 30 * 1000); // keep-alive while the window is open
