import { api, el, when } from "./menu.ts";

type Bounty = {
  id: string;
  title: string;
  brief: string;
  rewardAmount: string;
  unit: string;
  deadline: string | null;
  pastDeadline: boolean;
  status: string;
  maxWinners: number;
  winners: number;
  tokenMint: string | null;
  funding: { status: string; verifiedOnChain: boolean } | null;
};

const root = document.querySelector("#app");
if (root instanceof HTMLElement) void load(root);

async function load(root: HTMLElement): Promise<void> {
  root.replaceChildren(el("p", { class: "kicker" }, el("span", {}, "Board")), el("h1", { class: "page-title" }, "Open bounties"));
  try {
    const data = await api<{ bounties: Bounty[] }>("/api/bounties");
    const intro = el(
      "div",
      {},
      el("p", { class: "lede" }, "Each task asks for sourced research. The reward is in $SOURCE, and only work that passes review is paid."),
      el("p", {}, "Have a factual question about a Solana token? ", el("a", { class: "text-link is-live", href: "/request" }, "Request a check"), " and fund it in $SOURCE."),
      el("p", { class: "note" }, "Feeds: ", el("a", { href: "/api/feed.xml" }, "RSS"), " · ", el("a", { href: "/api/feed.json" }, "JSON Feed")),
    );
    if (data.bounties.length === 0) {
      root.append(
        intro,
        el("div", { class: "card" }, el("h2", {}, "No open bounties yet"), el("p", {}, "Tasks will be listed here when the owner posts them.")),
      );
      return;
    }
    const list = el("div", { class: "board-list" });
    for (const bounty of data.bounties) {
      const deadline = bounty.pastDeadline ? `${when(bounty.deadline)} · past deadline` : when(bounty.deadline);
      list.append(
        el(
          "article",
          { class: "card" },
          el("h3", {}, bounty.title),
          el("p", {}, bounty.brief),
          el(
            "p",
            { class: "meta" },
            el("span", {}, el("strong", {}, `${bounty.rewardAmount} ${bounty.unit}`)),
            el("span", {}, deadline),
            el("span", {}, bounty.status),
            el("span", {}, `${bounty.winners}/${bounty.maxWinners} winner${bounty.maxWinners === 1 ? "" : "s"}`),
            ...(bounty.tokenMint ? [el("span", {}, "Chain facts")] : []),
            ...(bounty.funding ? [el("span", {}, bounty.funding.verifiedOnChain ? "Funded by requester (verified)" : "Funded by requester")] : []),
          ),
          el("a", { class: "text-link is-live", href: `/bounties/${bounty.id}` }, "View bounty"),
        ),
      );
    }
    root.append(intro, list);
  } catch (error) {
    root.append(el("p", { class: "alert", role: "alert" }, error instanceof Error ? error.message : "The board could not be loaded."));
  }
}
