import { api, el, field, when } from "./menu.ts";

type QueueItem = {
  id: string;
  bountyId: string;
  bountyTitle: string;
  handle: string;
  payoutAddress: string;
  answer: string;
  sourceUrls: string[];
  claims: string[];
  plantedFake: boolean;
  status: string;
  checks: {
    url: string;
    httpStatus: number | null;
    error: string | null;
    result: { hits: { claim: string; found: boolean | null; reason: string }[] };
  }[];
};

type Ready = { id: string; bountyTitle: string; handle: string; payoutAddress: string; amount: string; unit: string };

type Bounty = {
  id: string;
  title: string;
  rewardAmount: string;
  unit: string;
  status: string;
  plantedFake: boolean;
  deadline: string | null;
};

type KeyRow = { id: string; handle: string; prefix: string; revokedAt: string | null };

type LedgerRow = {
  requestId: string;
  code: string;
  service: string;
  amountSource: string;
  unit: string;
  paidAt: string | null;
  payerWallet: string | null;
  txUrl: string | null;
  status: string;
  requestStatus: string;
};

const root = document.querySelector("#app");
if (root instanceof HTMLElement) void boot(root);

async function boot(root: HTMLElement): Promise<void> {
  const session = await fetch("/api/admin/session", { credentials: "same-origin" });
  const body = (await session.json().catch(() => ({ ok: false }))) as { ok?: boolean };
  if (body.ok) renderDesk(root);
  else renderLogin(root);
}

function renderLogin(root: HTMLElement): void {
  const password = el("input", { type: "password", name: "password", autocomplete: "current-password", required: "true" });
  const error = el("p", { class: "alert", role: "alert" });
  error.hidden = true;
  const submit = el("button", { class: "btn btn-primary", type: "submit" }, "Sign in");
  const form = el(
    "form",
    { class: "card form-grid" },
    el("h1", { class: "page-title" }, "Owner sign in"),
    el("p", {}, "This page is for the person who posts bounties and records payouts. It does not connect a wallet."),
    field("Password", password),
    error,
    el("div", { class: "actions" }, submit),
  );
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    submit.setAttribute("disabled", "true");
    void api("/api/admin/login", { method: "POST", body: JSON.stringify({ password: password.value }) })
      .then(() => renderDesk(root))
      .catch((reason: unknown) => {
        error.hidden = false;
        error.textContent = reason instanceof Error ? reason.message : "Sign-in failed.";
        submit.removeAttribute("disabled");
      });
  });
  root.replaceChildren(form);
}

function renderDesk(root: HTMLElement): void {
  const queue = el("div", { class: "queue" });
  const payouts = el("div", { class: "queue" });
  const ledger = el("div", { class: "queue" });
  const bounties = el("div", { class: "queue" });
  const keys = el("div", { class: "queue" });
  const notice = el("p", { class: "alert", role: "status" });
  notice.hidden = true;
  root.replaceChildren(
    el("p", { class: "kicker" }, el("span", {}, "Owner")),
    el("h1", { class: "page-title" }, "Review, then pay by hand"),
    el("p", { class: "lede" }, "Automatic checks only record what the cited pages returned. You mark pass or fail. Nothing here can send $SOURCE."),
    notice,
    el("section", { class: "panel", id: "queue" }, el("h2", {}, "Review queue"), queue),
    el("section", { class: "panel" }, el("h2", {}, "Ready to pay"), payouts),
    el("section", { class: "panel" }, el("h2", {}, "Paid transactions"), ledger),
    el("section", { class: "panel" }, el("h2", {}, "Bounties"), bountyForm(notice, () => refresh()), bounties),
    el("section", { class: "panel" }, el("h2", {}, "API keys"), keyForm(notice, () => refresh()), keys),
    el("div", { class: "actions" }, el("button", { class: "btn btn-secondary", type: "button", id: "sign-out" }, "Sign out")),
  );
  document.querySelector("#sign-out")?.addEventListener("click", () => {
    void api("/api/admin/logout", { method: "POST", admin: true }).finally(() => renderLogin(root));
  });

  function refresh(): void {
    void loadQueue(queue, notice, refresh);
    void loadPayouts(payouts, notice, refresh);
    void loadLedger(ledger);
    void loadBounties(bounties, notice, refresh);
    void loadKeys(keys, notice, refresh);
  }
  refresh();
}

async function loadQueue(host: HTMLElement, notice: HTMLElement, refresh: () => void): Promise<void> {
  try {
    const data = await api<{ submissions: QueueItem[] }>("/api/admin/queue");
    host.replaceChildren();
    if (data.submissions.length === 0) {
      host.append(el("p", {}, "Nothing is waiting for review."));
      return;
    }
    for (const item of data.submissions) host.append(queueCard(item, notice, refresh));
  } catch (error) {
    host.replaceChildren(el("p", { class: "alert" }, error instanceof Error ? error.message : "The queue could not be loaded."));
  }
}

function queueCard(item: QueueItem, notice: HTMLElement, refresh: () => void): HTMLElement {
  const notes = el("textarea", { name: "notes" });
  const card = el(
    "article",
    { class: "card" },
    el("h3", {}, item.bountyTitle || "Bounty"),
    el(
      "p",
      { class: "meta" },
      el("span", {}, el("strong", {}, item.handle)),
      el("span", {}, item.payoutAddress),
      item.plantedFake ? el("span", {}, "Planted fake") : el("span", {}, "Submission"),
    ),
    el("p", { class: "answer" }, item.answer),
  );
  for (const check of item.checks) {
    const lines = check.result.hits.map((hit) => `${hit.found === true ? "Found" : hit.found === false ? "Not found" : "Not checked"}: ${hit.reason}`);
    card.append(
      el(
        "div",
        { class: "check" },
        el("p", {}, el("a", { href: check.url, target: "_blank", rel: "noopener noreferrer" }, check.url)),
        el("p", {}, check.httpStatus ? `HTTP ${check.httpStatus}` : (check.error ?? "No status")),
        el("p", {}, lines.join(" ") || "No quoted claims were submitted."),
      ),
    );
  }
  const pass = el("button", { class: "btn btn-primary", type: "button" }, "Pass");
  const fail = el("button", { class: "btn btn-secondary", type: "button" }, "Fail");
  pass.addEventListener("click", () => void review(item.id, "pass", notes.value, notice, refresh));
  fail.addEventListener("click", () => void review(item.id, "fail", notes.value, notice, refresh));
  card.append(field("Notes", notes), el("div", { class: "actions" }, pass, fail));
  return card;
}

async function review(id: string, decision: "pass" | "fail", notes: string, notice: HTMLElement, refresh: () => void): Promise<void> {
  try {
    await api(`/api/admin/submissions/${id}/review`, { method: "POST", admin: true, body: JSON.stringify({ decision, notes }) });
    notice.hidden = false;
    notice.textContent = decision === "pass" ? "Marked ready to pay. Send $SOURCE yourself, then paste the signature." : "Marked failed. It will not be paid.";
    refresh();
  } catch (error) {
    notice.hidden = false;
    notice.textContent = error instanceof Error ? error.message : "The review was not saved.";
  }
}

function formatWhen(value: string | null): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short", timeZoneName: "short" });
}

function downloadCsv(path: string, filename: string): void {
  void fetch(path, { credentials: "same-origin" })
    .then((response) => {
      if (!response.ok) throw new Error("The file could not be downloaded.");
      return response.blob();
    })
    .then((blob) => {
      const url = URL.createObjectURL(blob);
      const link = el("a", { href: url, download: filename });
      link.click();
      URL.revokeObjectURL(url);
    });
}

async function loadLedger(host: HTMLElement): Promise<void> {
  try {
    const data = await api<{
      fundedChecks: number;
      feesTotal: string;
      feesVerified: string;
      feesOwnerRecorded: string;
      unit: string;
      transactions: LedgerRow[];
    }>("/api/admin/fees");
    const download = el("a", { class: "btn btn-secondary", href: "/api/admin/transactions.csv" }, "Download CSV");
    download.addEventListener("click", (event) => {
      event.preventDefault();
      downloadCsv("/api/admin/transactions.csv", "sourcebound-transactions.csv");
    });
    const intro = el(
      "p",
      {},
      `${data.fundedChecks} paid ${data.fundedChecks === 1 ? "check" : "checks"} recorded · ${data.feesTotal} ${data.unit} fees (${data.feesVerified} verified on-chain, ${data.feesOwnerRecorded} recorded by you).`,
    );
    host.replaceChildren(intro, el("div", { class: "actions" }, download));
    if (data.transactions.length === 0) {
      host.append(el("p", {}, "No paid service transactions yet. This stays at 0 until a check is paid or verified."));
      return;
    }
    const table = el("table", { class: "holder-table" });
    const head = document.createElement("thead");
    const hr = document.createElement("tr");
    for (const label of ["Date and time", "Service", "$SOURCE amount", "Payer wallet", "Solscan", "Status", "Request"]) {
      hr.append(el("th", {}, label));
    }
    head.append(hr);
    table.append(head);
    const body = document.createElement("tbody");
    for (const row of data.transactions) {
      const tr = document.createElement("tr");
      const solscan = row.txUrl
        ? el("a", { href: row.txUrl, target: "_blank", rel: "noopener noreferrer" }, "View transaction")
        : null;
      const txCell = el("td", {});
      if (solscan) txCell.append(solscan);
      tr.append(
        el("td", {}, formatWhen(row.paidAt)),
        el("td", {}, row.service),
        el("td", {}, `${row.amountSource} ${row.unit}`),
        el("td", {}, row.payerWallet || "—"),
        txCell,
        el("td", {}, row.status === "verified" ? "Verified on-chain" : "Recorded by you"),
        el("td", {}, row.code || row.requestId),
      );
      body.append(tr);
    }
    table.append(body);
    const scroller = el("div", { class: "table-scroll" });
    scroller.append(table);
    host.append(scroller);
  } catch (error) {
    host.replaceChildren(el("p", { class: "alert" }, error instanceof Error ? error.message : "The transaction ledger could not be loaded."));
  }
}

async function loadPayouts(host: HTMLElement, notice: HTMLElement, refresh: () => void): Promise<void> {
  try {
    const data = await api<{ payouts: Ready[] }>("/api/admin/payouts");
    const download = el("a", { class: "btn btn-secondary", href: "/api/admin/payouts.csv" }, "Download CSV");
    download.addEventListener("click", (event) => {
      event.preventDefault();
      downloadCsv("/api/admin/payouts.csv", "sourcebound-payouts.csv");
    });
    host.replaceChildren(el("p", {}, "Pay these addresses from the public bounty wallet, then paste each transaction signature."), download);
    if (data.payouts.length === 0) {
      host.append(el("p", {}, "Nothing is ready to pay."));
      return;
    }
    for (const payout of data.payouts) {
      const signature = el("input", { name: "tx", spellcheck: "false", placeholder: "Transaction signature" });
      const button = el("button", { class: "btn btn-primary", type: "button" }, "Mark paid");
      button.addEventListener("click", () => {
        void api(`/api/admin/submissions/${payout.id}/payment`, {
          method: "POST",
          admin: true,
          body: JSON.stringify({ txSignature: signature.value }),
        })
          .then(() => {
            notice.hidden = false;
            notice.textContent = "Recorded as paid. It is now on the public payout log.";
            refresh();
          })
          .catch((error: unknown) => {
            notice.hidden = false;
            notice.textContent = error instanceof Error ? error.message : "The payment was not recorded.";
          });
      });
      host.append(
        el(
          "article",
          { class: "card" },
          el("h3", {}, payout.bountyTitle),
          el("p", { class: "meta" }, el("span", {}, payout.handle), el("span", {}, `${payout.amount} ${payout.unit}`)),
          el("p", {}, el("code", {}, payout.payoutAddress)),
          field("Transaction signature", signature),
          el("div", { class: "actions" }, button),
        ),
      );
    }
  } catch (error) {
    host.replaceChildren(el("p", { class: "alert" }, error instanceof Error ? error.message : "Payouts could not be loaded."));
  }
}

function bountyForm(notice: HTMLElement, refresh: () => void): HTMLFormElement {
  const title = el("input", { required: "true" });
  const brief = el("textarea", { required: "true" });
  const deliverable = el("input", { required: "true" });
  const citation = el("textarea", { required: "true" });
  const reward = el("input", { required: "true", inputmode: "decimal" });
  const deadline = el("input", { type: "datetime-local" });
  const planted = el("input", { type: "checkbox" });
  const form = el(
    "form",
    { class: "form-grid" },
    field("Title", title),
    field("Brief", brief),
    field("Deliverable", deliverable),
    field("Citation standard", citation),
    field("Reward in $SOURCE", reward),
    field("Deadline", deadline),
    el("label", { class: "checkline" }, planted, "Planted fake, hidden from the public board"),
    el("div", { class: "actions" }, el("button", { class: "btn btn-primary", type: "submit" }, "Post bounty")),
  ) as HTMLFormElement;
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void api("/api/admin/bounties", {
      method: "POST",
      admin: true,
      body: JSON.stringify({
        title: title.value,
        brief: brief.value,
        deliverable: deliverable.value,
        citationStandard: citation.value,
        rewardAmount: reward.value,
        deadline: deadline.value ? new Date(deadline.value).toISOString() : null,
        plantedFake: planted.checked,
      }),
    })
      .then(() => {
        form.reset();
        notice.hidden = false;
        notice.textContent = planted.checked ? "Planted fake saved. It is not on the public board." : "Bounty posted.";
        refresh();
      })
      .catch((error: unknown) => {
        notice.hidden = false;
        notice.textContent = error instanceof Error ? error.message : "The bounty was not saved.";
      });
  });
  return form;
}

async function loadBounties(host: HTMLElement, notice: HTMLElement, refresh: () => void): Promise<void> {
  try {
    const data = await api<{ bounties: Bounty[] }>("/api/admin/bounties");
    host.replaceChildren();
    if (data.bounties.length === 0) {
      host.append(el("p", {}, "No bounties yet."));
      return;
    }
    for (const bounty of data.bounties) {
      const toggle = el("button", { class: "btn btn-secondary", type: "button" }, bounty.status === "open" ? "Close" : "Reopen");
      const compare = el("button", { class: "btn btn-secondary", type: "button" }, "Compare submissions");
      compare.addEventListener("click", () => {
        void api<{ comparison: { a: string; b: string; sharedUrls: string[]; wordOverlap: number }[]; submissions: { id: string }[] }>(
          `/api/admin/bounties/${bounty.id}`,
        )
          .then((data) => {
            notice.hidden = false;
            notice.textContent =
              data.submissions.length < 2
                ? "This bounty has fewer than two submissions."
                : data.comparison
                    .map(
                      (row) =>
                        `${row.a.slice(0, 8)} and ${row.b.slice(0, 8)} share ${row.sharedUrls.length} source${row.sharedUrls.length === 1 ? "" : "s"}, word overlap ${row.wordOverlap}.`,
                    )
                    .join(" ");
          })
          .catch((error: unknown) => {
            notice.hidden = false;
            notice.textContent = error instanceof Error ? error.message : "The comparison could not be loaded.";
          });
      });
      toggle.addEventListener("click", () => {
        void api(`/api/admin/bounties/${bounty.id}`, {
          method: "PATCH",
          admin: true,
          body: JSON.stringify({ status: bounty.status === "open" ? "closed" : "open" }),
        })
          .then(() => refresh())
          .catch((error: unknown) => {
            notice.hidden = false;
            notice.textContent = error instanceof Error ? error.message : "The bounty was not updated.";
          });
      });
      host.append(
        el(
          "article",
          { class: "card" },
          el("h3", {}, bounty.title),
          el(
            "p",
            { class: "meta" },
            el("span", {}, `${bounty.rewardAmount} ${bounty.unit}`),
            el("span", {}, bounty.status),
            el("span", {}, bounty.plantedFake ? "Planted fake" : "Public"),
            el("span", {}, when(bounty.deadline)),
          ),
          el("div", { class: "actions" }, toggle, compare),
        ),
      );
    }
  } catch (error) {
    host.replaceChildren(el("p", { class: "alert" }, error instanceof Error ? error.message : "Bounties could not be loaded."));
  }
}

function keyForm(notice: HTMLElement, refresh: () => void): HTMLFormElement {
  const handle = el("input", { required: "true", maxlength: "32" });
  const form = el(
    "form",
    { class: "form-grid" },
    field("Handle for the key", handle),
    el("div", { class: "actions" }, el("button", { class: "btn btn-primary", type: "submit" }, "Create API key")),
  ) as HTMLFormElement;
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void api<{ token: string }>("/api/admin/api-keys", {
      method: "POST",
      admin: true,
      body: JSON.stringify({ handle: handle.value }),
    })
      .then((data) => {
        notice.hidden = false;
        notice.textContent = `Copy this key now. It will not be shown again: ${data.token}`;
        form.reset();
        refresh();
      })
      .catch((error: unknown) => {
        notice.hidden = false;
        notice.textContent = error instanceof Error ? error.message : "The key was not created.";
      });
  });
  return form;
}

async function loadKeys(host: HTMLElement, notice: HTMLElement, refresh: () => void): Promise<void> {
  try {
    const data = await api<{ keys: KeyRow[] }>("/api/admin/api-keys");
    host.replaceChildren();
    if (data.keys.length === 0) {
      host.append(el("p", {}, "No API keys yet."));
      return;
    }
    for (const key of data.keys) {
      const revoke = el("button", { class: "btn btn-secondary", type: "button" }, "Revoke");
      revoke.disabled = Boolean(key.revokedAt);
      revoke.addEventListener("click", () => {
        void api(`/api/admin/api-keys/${key.id}/revoke`, { method: "POST", admin: true, body: "{}" })
          .then(() => refresh())
          .catch((error: unknown) => {
            notice.hidden = false;
            notice.textContent = error instanceof Error ? error.message : "The key was not revoked.";
          });
      });
      host.append(
        el(
          "article",
          { class: "card" },
          el("h3", {}, key.handle),
          el("p", { class: "meta" }, el("span", {}, key.prefix), el("span", {}, key.revokedAt ? "Revoked" : "Active")),
          el("div", { class: "actions" }, revoke),
        ),
      );
    }
  } catch (error) {
    host.replaceChildren(el("p", { class: "alert" }, error instanceof Error ? error.message : "Keys could not be loaded."));
  }
}
