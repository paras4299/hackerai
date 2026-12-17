// Gives the sandbox container its connection token. Run after Convex is
// deployed: node --env-file=.env.local selfhost/setup-sandbox.mjs
import { execFileSync } from "node:child_process";
import fs from "node:fs";

// The only account of selfhost/auth-server.mjs.
const OWNER_ID = "user_local_owner";
// `user` inside the sandbox image; the client insists on owning its token.
const SANDBOX_UID = 1000;

const { token } = JSON.parse(
  execFileSync(
    "pnpm",
    [
      "exec",
      "convex",
      "run",
      "localSandbox:ensureTokenForServer",
      JSON.stringify({ userId: OWNER_ID }),
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
  ),
);
fs.mkdirSync("/var/lib/hackerai-sandbox", { recursive: true, mode: 0o700 });
fs.writeFileSync("/var/lib/hackerai-sandbox/token", token, { mode: 0o600 });
fs.chownSync("/var/lib/hackerai-sandbox/token", SANDBOX_UID, SANDBOX_UID);
fs.mkdirSync("/var/lib/hackerai-workspace", { recursive: true });
fs.chownSync("/var/lib/hackerai-workspace", SANDBOX_UID, SANDBOX_UID);
console.log("Sandbox token is ready.");
