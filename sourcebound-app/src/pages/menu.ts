import "@fontsource-variable/inter/wght.css";
import "@fontsource-variable/outfit/wght.css";
import "../app.css";
import "../styles.css";
import { mountPaidTicker } from "../paid-ticker.ts";

mountPaidTicker();

const menu = document.querySelector<HTMLDetailsElement>("#mobile-nav");
menu?.querySelectorAll("a").forEach((link) => {
  link.addEventListener("click", () => {
    if (menu) menu.open = false;
  });
});

export class ApiError extends Error {}

export async function api<T>(path: string, init: RequestInit & { admin?: boolean } = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
  if (init.admin) headers.set("x-sourcebound-admin", "1");
  const response = await fetch(path, { ...init, headers, credentials: "same-origin" });
  const data: unknown = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = data && typeof data === "object" && "error" in data && typeof data.error === "string"
      ? data.error
      : "The request failed.";
    throw new ApiError(message);
  }
  return data as T;
}

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | undefined> = {},
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined) continue;
    if (key === "class") node.className = value;
    else node.setAttribute(key, value);
  }
  for (const child of children) node.append(typeof child === "string" ? document.createTextNode(child) : child);
  return node;
}

export function field(label: string, control: HTMLElement): HTMLLabelElement {
  const wrap = el("label", { class: "field" }, el("span", {}, label), control);
  return wrap;
}

export function when(value: string | null, empty = "No deadline"): string {
  if (!value) return empty;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "No deadline";
  return date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}
