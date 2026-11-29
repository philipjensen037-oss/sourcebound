import { spawn } from "node:child_process";

const api = spawn("npx", ["tsx", "src/server/local.ts"], { stdio: "inherit", env: process.env });

for (let attempt = 0; attempt < 50; attempt += 1) {
  try {
    const response = await fetch("http://127.0.0.1:4732/api/health");
    if (response.ok) break;
  } catch {
    // The API process is still starting.
  }
  if (attempt === 49) {
    api.kill("SIGTERM");
    throw new Error("The API did not start.");
  }
  await new Promise((resolve) => setTimeout(resolve, 200));
}

const web = spawn("npx", ["vite", "--host", "0.0.0.0", "--port", "4731", "--strictPort"], {
  stdio: "inherit",
  env: process.env,
});

function stop() {
  api.kill("SIGTERM");
  web.kill("SIGTERM");
}

process.on("SIGINT", () => {
  stop();
  process.exit(0);
});
process.on("SIGTERM", () => {
  stop();
  process.exit(0);
});

api.on("exit", (code) => {
  if (code) {
    web.kill("SIGTERM");
    process.exit(code);
  }
});
