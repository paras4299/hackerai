#!/bin/bash
# Run after changing code or any NEXT_PUBLIC_ setting in .env.local.
set -euo pipefail
cd "$(dirname "$0")/.."
compose="docker compose -f selfhost/docker-compose.yml"
pnpm install --frozen-lockfile
$compose up -d storage database relay web
$compose restart web
node --env-file=.env.local selfhost/setup-backend.mjs
pnpm exec convex deploy -y
node --env-file=.env.local selfhost/setup-sandbox.mjs
$compose up -d --build sandbox
node scripts/build.mjs
node selfhost/agent-runner/build.mjs
install -d -o hackerai -g hackerai .next/cache
chmod -R go+rX .next .agent-runner
systemctl restart hackerai-auth hackerai-runner hackerai
