import { site } from "../site.config.ts";
import { api, el, when } from "./menu.ts";

type Payout = {
  id: string;
  bountyTitle: string;
  handle: string;
  amount: string;
  unit: string;
  txSignature: string | null;
  txUrl: string | null;
  paidAt: string | null;
  checkResult: string;
  verifiedOnChain: boolean;
};

type PublicConfig = {
  bountyWallet: string | null;
  contractAddress: string | null;
};

const root = document.querySelector("#app");
if (root instanceof HTMLElement) void load(root);

async function load(root: HTMLElement): Promise<void> {
  root.replaceChildren(
    el("p", { class: "kicker" }, el("span", {}, "Payouts")),
    el("h1", { class: "page-title" }, "Public payout log"),
    el("p", { class: "lede" }, "Payments for work that passed review. Each one is listed only after the transfer from the bounty wallet is verified on Solana. The list stays empty until that happens."),
  );
  try {
    const [log, config] = await Promise.all([
      api<{ payouts: Payout[] }>("/api/payouts"),
      api<PublicConfig>("/api/public-config").catch(() => ({ bountyWallet: null, contractAddress: null })),
    ]);
    root.append(walletLine(config));
    if (log.payouts.length === 0) {
      root.append(
        el("div", { class: "card" }, el("h2", {}, "No payouts yet"), el("p", {}, "Paid work will be listed here after the owner records a transaction.")),
      );
      return;
    }
    const list = el("div", { class: "log-list" });
    for (const payout of log.payouts) {
      const tx = payout.txUrl
        ? el("a", { href: payout.txUrl, target: "_blank", rel: "noopener noreferrer" }, "View on Solscan", el("span", { class: "sr-only" }, " (opens in a new tab)"))
        : el("span", {}, payout.txSignature ? `${payout.txSignature.slice(0, 8)}… · ${site.launch.solscanLabel}` : site.launch.solscanLabel);
      list.append(
        el(
          "article",
          { class: "card" },
          el("h3", {}, payout.bountyTitle),
          el(
            "p",
            { class: "meta" },
            el("span", {}, el("strong", {}, payout.handle)),
            el("span", {}, `${payout.amount} ${payout.unit}`),
            el("span", {}, when(payout.paidAt, "Date not recorded")),
            el("span", {}, payout.checkResult),
          ),
          el("p", {}, tx),
        ),
      );
    }
    root.append(list);
  } catch (error) {
    root.append(el("p", { class: "alert", role: "alert" }, error instanceof Error ? error.message : "The payout log could not be loaded."));
  }
}

function walletLine(config: PublicConfig): HTMLElement {
  if (config.bountyWallet) {
    return el("p", {}, "Bounty wallet: ", el("code", {}, config.bountyWallet), ". Tokens are sent from this wallet by the owner, by hand.");
  }
  return el("p", { class: "note" }, site.launch.bountyWalletLabel);
}
