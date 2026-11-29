export type PaidServices = {
  paidCount: number;
  amountSource: string;
  unit: string;
  fundingOpen: boolean;
};

export function formatPaidTicker(paid: PaidServices | null | undefined): string {
  const count = typeof paid?.paidCount === "number" && Number.isFinite(paid.paidCount) && paid.paidCount >= 0 ? paid.paidCount : 0;
  const parts = [`Paid checks: ${count}`];
  if (count > 0 && paid?.amountSource) parts.push(`${paid.amountSource} ${paid.unit || "$SOURCE"}`);
  if (!paid?.fundingOpen) parts.push("Opens Dec 3");
  return parts.join(" · ");
}

export function applyPaidTicker(paid: PaidServices | null | undefined): void {
  ensureTickerEls();
  const text = formatPaidTicker(paid);
  document.querySelectorAll<HTMLElement>("[data-slot='paid-ticker']").forEach((el) => {
    el.textContent = text;
  });
}

export function mountPaidTicker(): void {
  ensureTickerEls();
  void refreshPaidTicker();
  window.setInterval(() => void refreshPaidTicker(), 30_000);
}

function ensureTickerEls(): void {
  if (document.querySelector("[data-slot='paid-ticker']")) return;
  const header = document.querySelector(".site-header");
  if (!header) return;
  const bar = document.createElement("div");
  bar.className = "paid-ticker-bar";
  bar.innerHTML =
    '<div class="wrap"><p class="paid-ticker" data-slot="paid-ticker" role="status">Paid checks: 0 · Opens Dec 3</p></div>';
  header.insertAdjacentElement("afterend", bar);
}

async function refreshPaidTicker(): Promise<void> {
  try {
    const response = await fetch("/api/public-config");
    if (!response.ok) return;
    const data: unknown = await response.json();
    const paid =
      data && typeof data === "object" && "paidServices" in data
        ? (data as { paidServices: PaidServices }).paidServices
        : null;
    applyPaidTicker(paid);
  } catch {
    // Keep the last honest value on screen.
  }
}
