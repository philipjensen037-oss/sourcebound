import "@fontsource-variable/inter/wght.css";
import "@fontsource-variable/outfit/wght.css";
import "./styles.css";
import { site, type ContractSlot, type PlaceholderLink } from "./site.config.ts";
import { mountPaidTicker } from "./paid-ticker.ts";

const external = /^https?:\/\//i;

function isLive(flag: boolean, value: string): boolean {
  return flag && value.trim().length > 0;
}

function setHref(el: HTMLAnchorElement, href: string): void {
  el.href = href;
  if (external.test(href)) {
    el.target = "_blank";
    el.rel = "noopener noreferrer";
    if (!el.querySelector(".js-newtab")) {
      const note = document.createElement("span");
      note.className = "sr-only js-newtab";
      note.textContent = " (opens in a new tab)";
      el.append(note);
    }
  } else {
    el.removeAttribute("target");
    el.removeAttribute("rel");
    el.querySelector(".js-newtab")?.remove();
  }
}

function applyLink(slot: string, link: PlaceholderLink): void {
  const live = isLive(link.available, link.href);
  document.querySelectorAll<HTMLElement>(`[data-slot="${slot}"]`).forEach((el) => {
    if (!(el instanceof HTMLAnchorElement)) return;
    el.textContent = live ? link.label : link.soonLabel;
    el.classList.toggle("is-soon", !live);
    el.classList.toggle("is-live", live);
    if (el.classList.contains("btn") || el.classList.contains("btn-soon") || el.classList.contains("btn-secondary")) {
      el.classList.toggle("btn-soon", !live);
      el.classList.toggle("btn-secondary", live);
    }
    if (live) {
      setHref(el, link.href);
      el.removeAttribute("aria-disabled");
      el.removeAttribute("role");
      el.removeAttribute("tabindex");
    } else {
      el.removeAttribute("href");
      el.setAttribute("role", "link");
      el.setAttribute("aria-disabled", "true");
      el.tabIndex = 0;
    }
  });
  document.querySelectorAll<HTMLElement>(`[data-soon-for="${slot}"]`).forEach((chip) => {
    chip.hidden = live;
  });
}

function renderContract(root: HTMLElement, contract: ContractSlot): void {
  const live = isLive(contract.available, contract.address);
  root.replaceChildren();
  if (!live) {
    const p = document.createElement("p");
    p.className = "soon-value";
    p.textContent = contract.soonLabel;
    root.append(p);
    return;
  }

  const code = document.createElement("code");
  code.textContent = contract.address.trim();
  const href = contract.href.trim();
  if (href) {
    const a = document.createElement("a");
    a.className = "is-live";
    a.append(code);
    setHref(a, href);
    root.append(a);
  } else {
    root.append(code);
  }

  const button = document.createElement("button");
  button.type = "button";
  button.className = "copy";
  button.textContent = "Copy";
  button.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(contract.address.trim());
      button.textContent = "Copied";
    } catch {
      button.textContent = "Select to copy";
    }
    window.setTimeout(() => {
      button.textContent = "Copy";
    }, 1800);
  });
  root.append(button);
}

document.querySelectorAll<HTMLAnchorElement>("a.js-x").forEach((el) => {
  setHref(el, site.x.href);
});

document.querySelectorAll<HTMLAnchorElement>("a.js-pump").forEach((el) => {
  setHref(el, site.pumpFun.href);
});

document.querySelectorAll<HTMLAnchorElement>("a.js-tg").forEach((el) => {
  setHref(el, site.telegram.href);
});

applyLink("token", site.links.token);
applyLink("payoutLog", site.links.payoutLog);
applyLink("bountyBoard", site.links.bountyBoard);
applyLink("taskApi", site.links.taskApi);

function showContract(contract: ContractSlot): void {
  document.querySelectorAll<HTMLElement>('[data-slot="contract"]').forEach((el) => {
    renderContract(el, contract);
  });
  document.querySelectorAll<HTMLElement>('[data-soon-for="contract"]').forEach((chip) => {
    chip.hidden = isLive(contract.available, contract.address);
  });
}

showContract(site.links.contract);

function showBountyWallet(address: string, href = ""): void {
  document.querySelectorAll<HTMLElement>('[data-slot="bountyWallet"]').forEach((el) => {
    renderContract(el, {
      available: address.trim().length > 0,
      address: address.trim(),
      href: href.trim(),
      label: "Bounty wallet",
      soonLabel: "Bounty wallet posted Dec 3",
    });
  });
}

showBountyWallet(site.launch.bountyWallet, `${site.launch.solscanBaseUrl}/account/${site.launch.bountyWallet}`);

void (async () => {
  try {
    const response = await fetch("/api/public-config");
    if (!response.ok) return;
    const data: unknown = await response.json();
    if (!data || typeof data !== "object") return;
    const address = "contractAddress" in data ? data.contractAddress : "";
    if (typeof address === "string" && address.trim() !== "") {
      showContract({
        available: true,
        address: address.trim(),
        href: "",
        label: site.links.contract.label,
        soonLabel: site.links.contract.soonLabel,
      });
    }
    const wallet = "bountyWallet" in data ? data.bountyWallet : "";
    if (typeof wallet === "string" && wallet.trim() !== "") {
      showBountyWallet(wallet, `${site.launch.solscanBaseUrl}/account/${wallet.trim()}`);
    }
  } catch {
    // The static placeholder stays in place when the API is not running.
  }
})();

document.addEventListener("click", (event) => {
  const target = event.target;
  if (!(target instanceof Element)) return;
  const disabled = target.closest("[aria-disabled='true']");
  if (disabled) event.preventDefault();
});

document.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" && event.key !== " ") return;
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;
  if (target.getAttribute("aria-disabled") === "true") event.preventDefault();
});

const menu = document.querySelector<HTMLDetailsElement>("#mobile-nav");
menu?.querySelectorAll("a[href^='#']").forEach((link) => {
  link.addEventListener("click", () => {
    menu.open = false;
  });
});

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && menu?.open) {
    menu.open = false;
    menu.querySelector("summary")?.focus();
  }
});

mountPaidTicker();
