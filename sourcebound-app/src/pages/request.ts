import { api, el, field, when } from "./menu.ts";

type Step = { key: string; label: string; at: string | null; state: string; detail: string };
type Fact = { key: string; label: string; value: string; note?: string };
type Request = {
  code: string;
  tokenMint: string;
  question: string;
  rewardAmount: string;
  fee: { amount: string; label: string; heldUntil: string | null; quoted: boolean };
  totalAmount: string;
  status: string;
  bountyId: string | null;
  funding: { status: string; amount: string | null; txUrl: string | null; verifiedOnChain: boolean };
  fundingInstructions: { open: boolean; bountyWallet: string | null; tokenMint: string | null; amount: string; memo: string; note: string };
  timeline: Step[];
  chainFacts: { snapshotUrl: string; publishedAt: string | null; report: { fetchedAt: string; source: string; facts: Fact[]; notes: string[] } | null } | null;
  houseAnswer: { label: string; answer: string; sourceUrls: string[]; quotesMatched: number; quotesTotal: number } | null;
};
type Config = { fundingOpen: boolean; checkFee: { flatAmount: string; quoted: boolean; note: string } };

const root = document.querySelector("#app");
const fromPath = location.pathname.match(/^\/request\/([^/]+)\/?$/)?.[1];
const code = fromPath ?? new URLSearchParams(location.search).get("code");

if (root instanceof HTMLElement) void (code ? showRequest(root, decodeURIComponent(code)) : showForm(root));

function external(href: string, text: string): HTMLAnchorElement {
  return el("a", { href, target: "_blank", rel: "noopener noreferrer" }, text, el("span", { class: "sr-only" }, " (opens in a new tab)"));
}

async function showForm(root: HTMLElement): Promise<void> {
  const config = await api<Config>("/api/public-config").catch(() => null);
  const mint = el("input", { name: "tokenMint", required: "true", spellcheck: "false", autocapitalize: "off" });
  const question = el("input", { name: "question", required: "true", minlength: "10", maxlength: "300" });
  const details = el("textarea", { name: "details", maxlength: "3000" });
  const reward = el("input", { name: "rewardAmount", inputmode: "decimal", placeholder: "Optional" });
  const handle = el("input", { name: "handle", maxlength: "32", autocomplete: "nickname", placeholder: "Optional" });
  const trap = el("input", { name: "website", tabindex: "-1", autocomplete: "off" });
  const error = el("p", { class: "alert", role: "alert", hidden: "hidden" });
  const submit = el("button", { class: "btn btn-primary", type: "submit" }, "Send request");
  const form = el(
    "form",
    { class: "card form-grid" },
    field("Token mint address (Solana)", mint),
    field("Your question (facts a source can show)", question),
    field("Details or links (optional)", details),
    field("Reward for outside researchers, in $SOURCE (optional)", reward),
    field("Your handle (optional)", handle),
    el("div", { class: "sr-only", "aria-hidden": "true" }, el("label", {}, "Leave this empty ", trap)),
    el(
      "p",
      { class: "note" },
      `Every check has a small fee paid in $SOURCE${config && !config.checkFee.quoted ? ` (${config.checkFee.flatAmount} $SOURCE right now)` : ""}. Your request page shows the exact amount and where to send it. Add a reward if you also want outside researchers to answer.`,
    ),
    el("p", { class: "note" }, "We do not take questions asking whether a token is safe, a scam, a buy, or where its price is going. Ask for facts instead: who holds the mint authority, what the largest accounts hold, whether the team's claims match on-chain records."),
    error,
    el("div", { class: "actions" }, submit),
  ) as HTMLFormElement;
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    error.hidden = true;
    submit.setAttribute("disabled", "true");
    void api<{ request: Request }>("/api/requests", {
      method: "POST",
      body: JSON.stringify({ tokenMint: mint.value.trim(), question: question.value, details: details.value, rewardAmount: reward.value.trim(), handle: handle.value.trim(), website: trap.value }),
    })
      .then((data) => {
        history.replaceState(null, "", `/request/${data.request.code}`);
        void showRequest(root, data.request.code);
      })
      .catch((reason: unknown) => {
        error.hidden = false;
        error.textContent = reason instanceof Error ? reason.message : "The request was not accepted.";
        submit.removeAttribute("disabled");
      });
  });
  root.replaceChildren(
    el("p", { class: "kicker" }, el("span", {}, "Request a check")),
    el("h1", { class: "page-title" }, "Ask a factual question about a Solana token"),
    el("p", { class: "lede" }, "Once the fee arrives, Sourcebound reads the token's on-chain facts and drafts a cited first answer within minutes. The owner approves it before it is shown."),
    form,
  );
}

async function showRequest(root: HTMLElement, requestCode: string): Promise<void> {
  try {
    const { request } = await api<{ request: Request }>(`/api/requests/${encodeURIComponent(requestCode)}`);
    document.title = `${request.code} — Sourcebound`;
    const parts: HTMLElement[] = [
      el("p", { class: "kicker" }, el("a", { href: "/request" }, "Request a check")),
      el("h1", { class: "page-title" }, request.question),
      el("p", { class: "meta" }, el("span", {}, el("strong", {}, request.code)), el("span", {}, "Token ", el("code", {}, request.tokenMint)), el("span", {}, request.status.replace("_", " "))),
      el("p", { class: "note" }, "Save this page. It is the only way to follow this request."),
      timeline(request.timeline),
    ];
    if (request.funding.status !== "funded" && request.status !== "rejected") parts.push(fundingCard(root, request));
    else if (request.funding.txUrl) parts.push(el("p", {}, external(request.funding.txUrl, "View the funding transfer on Solscan")));
    if (request.chainFacts) parts.push(factsCard(request.chainFacts));
    if (request.houseAnswer) {
      const sources = el("ul");
      for (const url of request.houseAnswer.sourceUrls) sources.append(el("li", {}, external(url, url)));
      parts.push(
        el(
          "section",
          { class: "card house-answer" },
          el("p", { class: "kicker" }, el("span", {}, request.houseAnswer.label)),
          el("pre", { class: "answer" }, request.houseAnswer.answer),
          el("p", { class: "meta" }, el("span", {}, `${request.houseAnswer.quotesMatched} of ${request.houseAnswer.quotesTotal} quotes found in their sources`)),
          sources,
        ),
      );
    }
    if (request.bountyId && request.status === "approved" && Number(request.rewardAmount) > 0) {
      parts.push(el("p", {}, el("a", { class: "text-link is-live", href: `/bounties/${request.bountyId}` }, "Open the bounty for outside researchers")));
    }
    root.replaceChildren(...parts);
  } catch (error) {
    root.replaceChildren(el("p", { class: "alert", role: "alert" }, error instanceof Error ? error.message : "This request could not be loaded."));
  }
}

function timeline(steps: Step[]): HTMLElement {
  const list = el("ol", { class: "timeline" });
  for (const step of steps) {
    list.append(
      el(
        "li",
        { class: `step-${step.state}` },
        el("strong", {}, step.label),
        el("span", { class: "note" }, ` · ${step.state === "done" ? when(step.at, "done") : step.state}`),
        step.detail ? el("p", {}, step.detail) : "",
      ),
    );
  }
  return el("section", { class: "card" }, el("h2", {}, "Status"), list);
}

function fundingCard(root: HTMLElement, request: Request): HTMLElement {
  const info = request.fundingInstructions;
  const card = el("section", { class: "card" }, el("h2", {}, "Pay the fee"));
  card.append(
    el(
      "p",
      { class: "meta" },
      el("span", {}, `${request.fee.label}: ${request.fee.amount} $SOURCE`),
      ...(Number(request.rewardAmount) > 0 ? [el("span", {}, `Reward: ${request.rewardAmount} $SOURCE`)] : []),
      el("span", {}, el("strong", {}, `Send: ${info.amount} $SOURCE`)),
      ...(request.fee.heldUntil ? [el("span", {}, `Amount held until ${when(request.fee.heldUntil, "")}`)] : []),
    ),
  );
  if (!info.open) {
    card.append(el("p", { class: "note" }, info.note));
    return card;
  }
  card.append(
    el("p", {}, "Bounty wallet: ", el("code", {}, info.bountyWallet ?? "")),
    el("p", {}, "Memo: ", el("code", {}, info.memo)),
    el("p", { class: "note" }, info.note),
  );
  const sig = el("input", { name: "txSignature", spellcheck: "false", autocapitalize: "off", placeholder: "Transaction signature or Solscan link" });
  const message = el("p", { role: "status" });
  const button = el("button", { class: "btn btn-secondary", type: "submit" }, "I sent it: check now");
  const form = el("form", { class: "form-grid" }, field("No memo? Paste the transaction", sig), message, el("div", { class: "actions" }, button)) as HTMLFormElement;
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    button.setAttribute("disabled", "true");
    message.textContent = "Checking Solana…";
    void api<{ detail?: string }>(`/api/requests/${request.code}/funding`, { method: "POST", body: JSON.stringify({ txSignature: sig.value.trim() }) })
      .then((data) => {
        message.textContent = data.detail ?? "Checked.";
        void showRequest(root, request.code);
      })
      .catch((error: unknown) => {
        message.textContent = error instanceof Error ? error.message : "The transfer could not be checked.";
        button.removeAttribute("disabled");
      });
  });
  card.append(form);
  return card;
}

function factsCard(data: NonNullable<Request["chainFacts"]>): HTMLElement {
  const card = el("section", { class: "card facts-box" }, el("h2", {}, "Chain facts"), el("p", { class: "note" }, "Raw on-chain data with labels and the time it was read. Not a rating."));
  if (data.report) {
    const list = el("dl", { class: "fact-list" });
    for (const fact of data.report.facts) list.append(el("dt", {}, fact.label), el("dd", {}, fact.value, fact.note ? el("span", { class: "note" }, ` ${fact.note}`) : ""));
    card.append(el("p", { class: "meta" }, el("span", {}, `Read ${when(data.report.fetchedAt, "")}`), el("span", {}, data.report.source)), list);
    for (const note of data.report.notes) card.append(el("p", { class: "note" }, note));
  }
  card.append(el("p", {}, external(data.snapshotUrl, "Saved evidence snapshot")));
  return card;
}
