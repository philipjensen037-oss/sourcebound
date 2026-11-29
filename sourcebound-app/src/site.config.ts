/**
 * Links that are not live yet.
 *
 * Leave `available: false` until the destination exists. The page renders a
 * "coming soon" placeholder and does not navigate. When a destination is ready,
 * set `available: true` and fill `href` (and `address`, for the contract).
 *
 * Also set `url` to the production origin, with no trailing slash, so the
 * canonical link and social image URLs are absolute.
 */

export type PlaceholderLink = {
  available: boolean;
  href: string;
  label: string;
  soonLabel: string;
};

export type ContractSlot = {
  available: boolean;
  /** Mint / contract address. Shown only when available and non-empty. */
  address: string;
  /** Explorer URL. Optional even after the address is published. */
  href: string;
  label: string;
  soonLabel: string;
};

export type LaunchPlaceholders = {
  /** Public bounty wallet. Empty until launch. */
  bountyWallet: string;
  /** Explorer origin, e.g. https://solscan.io. Empty until launch. */
  solscanBaseUrl: string;
  bountyWalletLabel: string;
  solscanLabel: string;
};

export type SiteConfig = {
  name: string;
  /** Production origin, no trailing slash. Empty until the domain is live. */
  url: string;
  x: {
    label: string;
    href: string;
  };
  telegram: {
    label: string;
    href: string;
  };
  pumpFun: {
    label: string;
    href: string;
  };
  links: {
    token: PlaceholderLink;
    payoutLog: PlaceholderLink;
    bountyBoard: PlaceholderLink;
    taskApi: PlaceholderLink;
    contract: ContractSlot;
  };
  /** Filled at token launch. Env vars on the server override these for app pages. */
  launch: LaunchPlaceholders;
};

export const site: SiteConfig = {
  name: "Sourcebound",
  url: "https://sourcebound-ten.vercel.app",
  x: {
    label: "Follow on X",
    href: "https://x.com/sourceboundHQ",
  },
  telegram: {
    label: "Telegram @SourceboundHQ",
    href: "https://t.me/SourceboundHQ",
  },
  pumpFun: {
    label: "Sourcebound on pump.fun",
    href: "https://pump.fun/profile/SourceBoundHQ",
  },
  links: {
    token: {
      available: false,
      href: "",
      label: "$SOURCE token",
      soonLabel: "Token (coming soon)",
    },
    payoutLog: {
      available: true,
      href: "/payouts",
      label: "Public payout log",
      soonLabel: "Public payout log (coming soon)",
    },
    bountyBoard: {
      available: true,
      href: "/board",
      label: "Bounty board",
      soonLabel: "Bounty board (coming soon)",
    },
    taskApi: {
      available: true,
      href: "/agents",
      label: "Task API",
      soonLabel: "Task API (coming soon)",
    },
    contract: {
      available: false,
      address: "",
      href: "",
      label: "Contract address",
      soonLabel: "Contract address (coming at launch)",
    },
  },
  launch: {
    bountyWallet: "",
    solscanBaseUrl: "",
    bountyWalletLabel: "Bounty wallet (coming at launch)",
    solscanLabel: "Solscan link (coming at launch)",
  },
};
