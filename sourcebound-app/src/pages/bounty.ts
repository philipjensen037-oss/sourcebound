import { api, el, field, when } from "./menu.ts";

type Bounty = {
  id: string;
  title: string;
  brief: string;
  deliverable: string;
  citationStandard: string;
  rewardAmount: string;
  unit: string;
  deadline: string | null;
  pastDeadline: boolean;
  status: string;
  closedReason: string | null;
  maxWinners: number;
  winners: number;
  tokenMint: string | null;
  tokenUrl: string | null;
  funding: { status: string; amount: string | null; txUrl: string | null; verifiedOnChain: boolean } | null;
  houseAnswer: HouseAnswer | null;
};

type HouseAnswer = {
  label: string;
  answer: string;
  sourceUrls: string[];
  claims: string[];
  quotesMatched: number;
  quotesTotal: number;
  publishedAt: string | null;
};

type Fact = { key: string; label: string; value: string; note?: string; address?: string };
type Holder = { rank: number; tokenAccount: string; holder: string | null; holderType: string; amount: string; shareOfSupply: string };
type FactsResponse = {
  report: { mint: string; fetchedAt: string; source: string; facts: Fact[]; largestAccounts: Holder[]; notes: string[] } | null;
  cached: boolean;
  error: string | null;
  stale?: boolean;
};

type SubmissionStatus = {
  id: string;
  bountyId: string;
  handle: string;
  status: string;
  reviewNotes: string;
  txUrl: string | null;
  createdAt: string | null;
  canDispute: boolean;
  disputes: { status: string; createdAt: string | null; resolvedAt: string | null }[];
};

const root = document.querySelector("#app");
const match = location.pathname.match(/^\/bounties\/([^/]+)\/?$/);
const params = new URLSearchParams(location.search);
const id = match?.[1] ?? params.get("id");
const submissionId = params.get("submission");

if (root instanceof HTMLElement) {
  if (!id) root.replaceChildren(el("p", { class: "alert" }, "This bounty link is missing an id."));
  else void load(root, decodeURIComponent(id));
}

function external(href: string, text: string): HTMLAnchorElement {
  return el("a", { href, target: "_blank", rel: "noopener noreferrer" }, text, el("span", { class: "sr-only" }, " (opens in a new tab)"));
}

async function load(root: HTMLElement, bountyId: string): Promise<void> {
  try {
    const data = await api<{ bounty: Bounty }>(`/api/bounties/${encodeURIComponent(bountyId)}`);
    const bounty = data.bounty;
    document.title = `${bounty.title} — Sourcebound`;
    const deadline = bounty.pastDeadline ? `${when(bounty.deadline)} (past deadline)` : when(bounty.deadline);
    const meta = el(
      "p",
      { class: "meta" },
      el("span", {}, el("strong", {}, `${bounty.rewardAmount} ${bounty.unit}`)),
      el("span", {}, deadline),
      el("span", {}, bounty.status),
      el("span", {}, `${bounty.winners} of ${bounty.maxWinners} winner${bounty.maxWinners === 1 ? "" : "s"} paid or approved`),
    );
    if (bounty.funding) {
      meta.append(
        el(
          "span",
          {},
          bounty.funding.status === "funded"
            ? bounty.funding.verifiedOnChain
              ? "Requester funding verified on-chain"
              : "Funding recorded by the owner"
            : "Owner-funded",
        ),
      );
    }
    root.replaceChildren(
      el("p", { class: "kicker" }, el("a", { href: "/board" }, "Board")),
      el("h1", { class: "page-title" }, bounty.title),
      meta,
      el("h2", {}, "Brief"),
      el("p", { class: "lede" }, bounty.brief),
      el("h2", {}, "Deliverable"),
      el("p", {}, bounty.deliverable),
      el("h2", {}, "Citation standard"),
      el("p", {}, bounty.citationStandard),
      el(
        "p",
        { class: "note" },
        "The automatic check fetches each cited URL and looks for the quoted claims. It does not decide payment. The owner reviews every submission and pays passing work by hand from the bounty wallet.",
      ),
    );
    if (submissionId) root.append(await statusCard(submissionId));
    if (bounty.tokenMint) root.append(factsBox(bounty));
    if (bounty.houseAnswer) root.append(houseCard(bounty.houseAnswer));
    if (bounty.status !== "open") {
      root.append(
        el(
          "p",
          { class: "alert" },
          bounty.closedReason === "winners_reached"
            ? "This bounty has all its winners. New submissions are not accepted."
            : "This bounty is closed. New submissions are not accepted.",
        ),
      );
      return;
    }
    root.append(form(bounty.id));
  } catch (error) {
    root.replaceChildren(el("p", { class: "alert", role: "alert" }, error instanceof Error ? error.message : "This bounty could not be loaded."));
  }
}

function factsBox(bounty: Bounty): HTMLElement {
  const box = el(
    "section",
    { class: "card facts-box", "aria-live": "polite" },
    el("h2", {}, "Chain facts"),
    el("p", { class: "note" }, "Raw on-chain data for the token in this question. Facts with labels and the time they were read. Not a rating."),
    el("p", {}, "Token: ", bounty.tokenUrl ? external(bounty.tokenUrl, bounty.tokenMint ?? "") : el("code", {}, bounty.tokenMint ?? "")),
    el("p", { class: "note" }, "Reading Solana…"),
  );
  void api<FactsResponse>(`/api/bounties/${encodeURIComponent(bounty.id)}/chain-facts`)
    .then((data) => renderFacts(box, data))
    .catch((error: unknown) => {
      box.lastElementChild?.replaceWith(el("p", { class: "alert" }, error instanceof Error ? error.message : "Chain facts could not be read right now."));
    });
  return box;
}

function renderFacts(box: HTMLElement, data: FactsResponse): void {
  const report = data.report;
  const last = box.lastElementChild;
  if (!report) {
    last?.replaceWith(el("p", { class: "alert" }, data.error ?? "Chain facts could not be read right now."));
    return;
  }
  const rows = el("dl", { class: "fact-list" });
  for (const fact of report.facts) {
    rows.append(el("dt", {}, fact.label), el("dd", {}, fact.value, fact.note ? el("span", { class: "note" }, ` ${fact.note}`) : ""));
  }
  const holders = el("table", { class: "holder-table" });
  holders.append(
    el("thead", {}, el("tr", {}, el("th", {}, "#"), el("th", {}, "Holder"), el("th", {}, "Holder type"), el("th", {}, "Amount"), el("th", {}, "Share"))),
  );
  const body = el("tbody");
  for (const row of report.largestAccounts) {
    body.append(
      el(
        "tr",
        {},
        el("td", {}, String(row.rank)),
        el("td", {}, el("code", {}, row.holder ? `${row.holder.slice(0, 4)}…${row.holder.slice(-4)}` : "Unknown")),
        el("td", {}, row.holderType),
        el("td", {}, row.amount),
        el("td", {}, row.shareOfSupply),
      ),
    );
  }
  holders.append(body);
  const parts: HTMLElement[] = [
    el("p", { class: "meta" }, el("span", {}, `Read ${when(report.fetchedAt, "time unknown")}`), el("span", {}, report.source), el("span", {}, data.stale ? "Older copy (refresh failed)" : data.cached ? "Cached" : "Fresh")),
    rows,
  ];
  if (report.largestAccounts.length) parts.push(el("h3", {}, "Largest token accounts"), holders);
  for (const note of report.notes) parts.push(el("p", { class: "note" }, note));
  last?.replaceWith(...parts);
}

function houseCard(house: HouseAnswer): HTMLElement {
  const sources = el("ul");
  for (const url of house.sourceUrls) sources.append(el("li", {}, external(url, url)));
  return el(
    "section",
    { class: "card house-answer" },
    el("p", { class: "kicker" }, el("span", {}, house.label)),
    el("h2", {}, "First answer from Sourcebound"),
    el("p", { class: "note" }, "Written automatically from public sources, checked by the same quote check, and approved by the owner before it was shown. It is not paid from this bounty, so outside researchers can still win it."),
    el("pre", { class: "answer" }, house.answer),
    el("p", { class: "meta" }, el("span", {}, `${house.quotesMatched} of ${house.quotesTotal} quotes found in their sources`), el("span", {}, `Published ${when(house.publishedAt, "")}`)),
    el("h3", {}, "Sources"),
    sources,
  );
}

const STATUS_TEXT: Record<string, string> = {
  in_review: "Waiting for the owner's review.",
  passed: "Passed review. The owner sends $SOURCE by hand from the bounty wallet; it shows in the payout log once the transfer is verified.",
  paid: "Paid. The transfer is in the public payout log.",
  failed: "Did not pass review.",
};

async function statusCard(subId: string): Promise<HTMLElement> {
  try {
    const { submission } = await api<{ submission: SubmissionStatus }>(`/api/submissions/${encodeURIComponent(subId)}`);
    const card = el(
      "section",
      { class: "card" },
      el("h2", {}, "Your submission"),
      el("p", { class: "meta" }, el("span", {}, el("strong", {}, submission.handle)), el("span", {}, submission.status), el("span", {}, when(submission.createdAt, ""))),
      el("p", {}, STATUS_TEXT[submission.status] ?? submission.status),
    );
    if (submission.reviewNotes) card.append(el("p", {}, "Owner's note: ", submission.reviewNotes));
    if (submission.txUrl) card.append(el("p", {}, external(submission.txUrl, "View the payment on Solscan")));
    for (const dispute of submission.disputes) {
      card.append(el("p", { class: "note" }, `Dispute ${dispute.status}, opened ${when(dispute.createdAt, "")}${dispute.resolvedAt ? `, resolved ${when(dispute.resolvedAt, "")}` : ""}.`));
    }
    if (submission.canDispute) card.append(disputeForm(submission.id));
    return card;
  } catch (error) {
    return el("p", { class: "alert" }, error instanceof Error ? error.message : "That submission could not be found.");
  }
}

function disputeForm(subId: string): HTMLFormElement {
  const payout = el("input", { name: "payoutAddress", required: "true", spellcheck: "false", autocapitalize: "off" });
  const reason = el("textarea", { name: "reason", required: "true", minlength: "20", maxlength: "4000" });
  const message = el("p", { role: "status" });
  const submit = el("button", { class: "btn btn-secondary", type: "submit" }, "Ask the owner to look again");
  const node = el(
    "form",
    { class: "form-grid" },
    el("h3", {}, "Dispute this decision"),
    el("p", { class: "note" }, "Within 14 days of the decision. Enter the payout address you submitted with, so we know it is yours."),
    field("Payout address on the submission", payout),
    field("What did the review miss?", reason),
    message,
    el("div", { class: "actions" }, submit),
  ) as HTMLFormElement;
  node.addEventListener("submit", (event) => {
    event.preventDefault();
    submit.setAttribute("disabled", "true");
    void api("/api/disputes", { method: "POST", body: JSON.stringify({ submissionId: subId, payoutAddress: payout.value.trim(), reason: reason.value }) })
      .then(() => node.replaceWith(el("p", {}, "Dispute sent. The owner will review it and the status above will change.")))
      .catch((error: unknown) => {
        message.textContent = error instanceof Error ? error.message : "The dispute was not accepted.";
        message.className = "alert";
        submit.removeAttribute("disabled");
      });
  });
  return node;
}

function form(bountyId: string): HTMLFormElement {
  const handle = el("input", { name: "handle", autocomplete: "nickname", required: "true", maxlength: "32" });
  const payout = el("input", { name: "payoutAddress", required: "true", spellcheck: "false", autocapitalize: "off" });
  const answer = el("textarea", { name: "answer", required: "true", maxlength: "20000" });
  const sources = el("textarea", { name: "sourceUrls", required: "true" });
  const claims = el("textarea", { name: "claims" });
  const trap = el("input", { name: "website", tabindex: "-1", autocomplete: "off" });
  const error = el("p", { class: "alert", role: "alert", hidden: "hidden" });
  const submit = el("button", { class: "btn btn-primary", type: "submit" }, "Submit for review");
  const node = el(
    "form",
    { class: "card form-grid" },
    el("h2", {}, "Submit sourced work"),
    field("Handle", handle),
    field("Solana payout address", payout),
    field("Answer", answer),
    field("Source URLs, one per line", sources),
    field("Quoted claims, one per line (copy them word for word from the source)", claims),
    el("div", { class: "sr-only", "aria-hidden": "true" }, el("label", {}, "Leave this empty ", trap)),
    el("p", { class: "note" }, "No wallet connection. Paste the address that should receive $SOURCE if this passes review."),
    error,
    el("div", { class: "actions" }, submit),
  ) as HTMLFormElement;
  node.addEventListener("submit", (event) => {
    event.preventDefault();
    error.hidden = true;
    submit.setAttribute("disabled", "true");
    void api<{ submission: { id: string } }>("/api/submissions", {
      method: "POST",
      body: JSON.stringify({
        bountyId,
        handle: handle.value,
        payoutAddress: payout.value,
        answer: answer.value,
        sourceUrls: lines(sources.value),
        claims: lines(claims.value),
        website: trap.value,
      }),
    })
      .then((data) => {
        const link = `/bounties/${encodeURIComponent(bountyId)}?submission=${encodeURIComponent(data.submission.id)}`;
        node.replaceWith(
          el(
            "div",
            { class: "card" },
            el("h2", {}, "Submitted"),
            el("p", {}, "The sources were checked automatically. The submission is waiting for the owner to review it. Nothing has been paid."),
            el("p", {}, "Save this link to follow the status: ", el("a", { href: link }, "submission status")),
          ),
        );
      })
      .catch((reason: unknown) => {
        error.hidden = false;
        error.textContent = reason instanceof Error ? reason.message : "The submission was not accepted.";
        submit.removeAttribute("disabled");
      });
  });
  return node;
}

function lines(value: string): string[] {
  return value
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}
