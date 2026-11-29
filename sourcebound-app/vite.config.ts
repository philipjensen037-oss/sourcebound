import { resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";
import type { Connect } from "vite";
import { site } from "./src/site.config.ts";

function siteOrigin(): Plugin {
  return {
    name: "site-origin",
    transformIndexHtml(html) {
      const origin = site.url.replace(/\/$/, "");
      const withOrigin = html.replaceAll("__SITE_ORIGIN__", origin);
      if (!origin) return withOrigin.replace(/\s*<!--canonical-->/, "");
      return withOrigin.replace(
        "<!--canonical-->",
        `    <link rel="canonical" href="${origin}/" />`,
      );
    },
  };
}

function appRoutes(): Plugin {
  return {
    name: "app-routes",
    enforce: "pre",
    configureServer(server) {
      server.middlewares.use(rewriteRequest);
    },
    configurePreviewServer(server) {
      server.middlewares.use(rewriteRequest);
    },
  };
}

function rewriteRequest(req: Connect.IncomingMessage, _res: unknown, next: Connect.NextFunction): void {
  const url = req.url ?? "";
  const path = url.split("?")[0] ?? "";
  const query = url.includes("?") ? url.slice(url.indexOf("?")) : "";
  const pages: Record<string, string> = {
    "/board": "/board/index.html",
    "/board/": "/board/index.html",
    "/payouts": "/payouts/index.html",
    "/payouts/": "/payouts/index.html",
    "/agents": "/agents/index.html",
    "/agents/": "/agents/index.html",
    "/docs": "/agents/index.html",
    "/docs/": "/agents/index.html",
    "/request": "/request/index.html",
    "/request/": "/request/index.html",
    "/admin": "/admin/index.html",
    "/admin/": "/admin/index.html",
  };
  if (pages[path]) req.url = pages[path] + query;
  else if (/^\/bounties\/[^/]+\/?$/.test(path)) req.url = `/bounty/index.html${query}`;
  else if (/^\/request\/[^/]+\/?$/.test(path)) req.url = `/request/index.html${query}`;
  next();
}

export default defineConfig({
  plugins: [appRoutes(), siteOrigin()],
  build: {
    rollupOptions: {
      input: {
        main: resolve("index.html"),
        board: resolve("board/index.html"),
        bounty: resolve("bounty/index.html"),
        payouts: resolve("payouts/index.html"),
        agents: resolve("agents/index.html"),
        admin: resolve("admin/index.html"),
        request: resolve("request/index.html"),
      },
    },
  },
  server: {
    host: "0.0.0.0",
    port: 4731,
    strictPort: true,
    proxy: {
      "/api": "http://127.0.0.1:4732",
    },
  },
  preview: {
    host: "0.0.0.0",
    port: 4731,
    strictPort: true,
  },
});
