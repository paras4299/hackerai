#!/bin/bash
# File links and the database address say "localhost", so the same ports must
# exist in here. Nothing else on the server is reachable this way.
set -u
socat TCP-LISTEN:9000,bind=127.0.0.1,fork,reuseaddr TCP:storage:9000 &
socat TCP-LISTEN:3210,bind=127.0.0.1,fork,reuseaddr TCP:storage:3210 &
socat TCP-LISTEN:18000,bind=127.0.0.1,fork,reuseaddr TCP:relay:8000 &
trap 'kill -TERM "$client" 2>/dev/null; wait "$client"; exit 0' TERM INT
while true; do
  HACKERAI_LOCAL_IDLE_TIMEOUT_MS=0 node /opt/hackerai-local/dist/index.js \
    --token-file /run/sandbox-token --name "This server" \
    --convex-url http://localhost:3210 &
  client=$!
  wait "$client"
  sleep 3
done
