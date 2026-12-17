#!/bin/bash
# Save the DeepSeek key without showing it on screen, check it, and restart.
set -euo pipefail
cd "$(dirname "$0")/.."
read -rsp "DeepSeek API key: " key; echo
[[ $key =~ ^sk-[A-Za-z0-9_-]+$ ]] || { echo "That does not look like a DeepSeek key."; exit 1; }
status=$(curl -s -o /dev/null -w '%{http_code}' -H @- https://api.deepseek.com/models <<<"Authorization: Bearer $key")
[[ $status == 200 ]] || { echo "DeepSeek refused the key (HTTP $status). Nothing was changed."; exit 1; }
sed -i "s|^DEEPSEEK_API_KEY=.*|DEEPSEEK_API_KEY=$key|" .env.local
systemctl restart hackerai hackerai-runner
echo "Key saved. HackerAI restarted."
