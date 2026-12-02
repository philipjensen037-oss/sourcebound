# Sourcebound Admin (desktop)

Local dashboard for the Sourcebound backend (https://sourcebound-ten.vercel.app). Node 18+, no npm dependencies.

- `server.mjs` — local server on http://127.0.0.1:47311 (loopback only). Talks to the site's existing `/api/admin/*` endpoints with a session cookie, polls every 60 s, shows Windows toasts on new questions/answers, reads the bounty wallet from a public Solana RPC. Exits ~5 min after the window closes.
- `public/` — the UI (index.html, app.js, app.css, logo.png).
- `Sourcebound Admin.vbs` — hidden launcher; `install.ps1` — makes Desktop + Start Menu shortcuts.
- Data: `data\settings.json` (public addresses, RPC), `data\admin-secret.dpapi` (admin password encrypted with Windows DPAPI, current user), `data\seen.json`, `data\app.log` (never contains the password).

Header: a private $SOURCE price ticker (USD, 24h change when available, last update) that refreshes every 30 seconds, shows “Price: waiting for launch (Dec 3)” until a mint is set, and keeps the last price marked stale if a fetch fails. Never shown on the public site. Next to it, a live paid-check counter (real counts only; “Paid checks: 0 · Opens Dec 3” until a check is paid or verified).

Tabs: Incoming (tiles incl. fee revenue), Requests (check requests: fee/reward/total, paid transaction ledger with Download CSV for Excel, memo scan, match a payment by hand with optional force, approve/decline, max winners, approve unpaid, house answer status + redo, chain facts, requester page, timeline), Review (house answers labeled, flags, exact/normalized/close quote matches, re-check, archive), Payouts (batch total vs bounty wallet $SOURCE, copy all, verify & mark paid, check again, clear), Agents (disputes, plain counts per handle), Wallet, Status, Settings (check fee in USD, flat $SOURCE fee, auto-publish chain facts).

Every 60 s while running it also asks the site to: scan the bounty wallet for memo payments, draft queued house answers, and archive new sources. Toasts: new request, request paid, house answer ready, new answer, new question.

The window can only call the admin routes listed in `ADMIN_ALLOW` in server.mjs (no API-key creation from the app).

Never holds or asks for a private key or seed phrase and never sends tokens. Payouts are sent by hand in Phantom, then marked paid with the tx signature.

Install on PC: copy this folder to `C:\Users\YourName\SourceboundAdmin`, run `powershell -ExecutionPolicy Bypass -File install.ps1`.
