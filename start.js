import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const binDir = path.join(__dirname, "bin");
const binPath = path.join(binDir, "goferry");
const vipsShimPath = path.join(binDir, "vips");

fs.chmodSync(binPath, 0o755);
if (fs.existsSync(vipsShimPath)) {
  fs.chmodSync(vipsShimPath, 0o755);
}

const child = spawn(binPath, [], {
  cwd: __dirname,
  stdio: "inherit",
  env: {
    GOMEMLIMIT: "256MiB",
    GOMAXPROCS: "1",
    ...process.env,
    PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
  },
});

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    if (!child.killed) {
      child.kill(sig);
    }
  });
}

child.on("error", (err) => {
  console.error(`ERROR Failed to start GoFerry binary: ${err.message}`);
  process.exit(1);
});

child.on("exit", (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 0);
});
