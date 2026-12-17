/** The Agent runner service. Listens on loopback only. */
import http from "node:http";
import path from "node:path";
import { Engine } from "./engine";
import { ApiError, sameSecret, tokenCanRead } from "./shared";

const port = Number(process.env.AGENT_RUNNER_PORT ?? 4200);
const MAX_BODY_BYTES = 64 * 1024 * 1024;

const engine = new Engine(
  path.join(process.env.AGENT_RUNNER_DATA_DIR ?? "/var/lib/hackerai/runs"),
  process.env.AGENT_RUNNER_URL ?? `http://127.0.0.1:${port}`,
);
// Set before any task module loads: tasks register themselves on import.
(globalThis as { __hackeraiRunner?: Engine }).__hackeraiRunner = engine;

async function readJson(request: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new ApiError(413, "Request is too large");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString() || "null");
  } catch {
    throw new ApiError(400, "Invalid JSON");
  }
}

const bearer = (request: http.IncomingMessage) =>
  request.headers.authorization?.replace(/^Bearer /, "") ?? "";

async function streamRun(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  runId: string,
  streamId: string,
) {
  if (!tokenCanRead(bearer(request), runId))
    throw new ApiError(401, "Invalid token");
  const last = Number(request.headers["last-event-id"] ?? -1);
  const closed = new AbortController();
  response.on("close", () => closed.abort());
  const start = () => {
    if (response.headersSent) return;
    response.writeHead(200, {
      "Content-Type": "text/event-stream",
      // no-transform: compression would hold chunks back.
      "Cache-Control": "no-cache, no-transform",
      "X-Stream-Version": "v1",
    });
    response.write(": connected\n\n");
  };
  // Keeps the web app's proxy from closing a quiet stream.
  const heartbeat = setInterval(() => {
    if (response.headersSent) response.write(": waiting\n\n");
  }, 10_000);
  try {
    engine.call("retrieve", [runId]).then(start, () => undefined);
    await engine.follow(
      runId,
      streamId,
      Number.isInteger(last) ? last + 1 : 0,
      {
        signal: closed.signal,
        write: (index, record) => {
          start();
          response.write(`id: ${index}\ndata: ${record}\n\n`);
        },
      },
    );
    start();
    response.end();
  } finally {
    clearInterval(heartbeat);
  }
}

const server = http.createServer(async (request, response) => {
  const json = (status: number, body: unknown) => {
    if (response.headersSent) return void response.end();
    response.writeHead(status, { "Content-Type": "application/json" });
    response.end(JSON.stringify(body));
  };
  try {
    const { pathname } = new URL(request.url ?? "/", "http://runner");
    const parts = pathname.split("/").slice(1).map(decodeURIComponent);
    if (request.method === "GET" && pathname === "/health")
      return json(200, { ok: true });
    if (request.method === "POST" && pathname === "/rpc") {
      if (!sameSecret(bearer(request), process.env.AGENT_RUNNER_SECRET!))
        throw new ApiError(401, "Unauthorized");
      const { method, args } = (await readJson(request)) as {
        method: string;
        args: unknown[];
      };
      return json(200, { result: await engine.call(method, args) });
    }
    if (
      request.method === "GET" &&
      pathname.startsWith("/realtime/v1/streams/") &&
      parts.length === 5
    )
      return await streamRun(request, response, parts[3], parts[4]);
    if (
      request.method === "POST" &&
      pathname.startsWith("/api/v1/waitpoints/tokens/") &&
      parts[5] === "callback" &&
      parts.length === 7
    ) {
      engine.completeByCallback(parts[4], parts[6], await readJson(request));
      return json(200, { success: true });
    }
    throw new ApiError(404, "Not found");
  } catch (error) {
    if (error instanceof ApiError)
      return json(error.status, { error: error.message });
    console.error("Agent runner request failed", error);
    json(500, { error: "Agent runner failed" });
  }
});

// A leftover promise of one run must not take the other runs down.
process.on("unhandledRejection", (error) =>
  console.error("Unhandled rejection", error),
);

async function main() {
  if (!process.env.AGENT_RUNNER_SECRET)
    throw new Error("AGENT_RUNNER_SECRET is not set");
  await import("@/trigger/init");
  await Promise.all([
    import("@/trigger/agent-long"),
    import("@/trigger/subagent"),
    import("@/trigger/agent-goal-dispatch"),
    import("@/trigger/agent-queue-dispatch"),
    import("@/trigger/finding-reports"),
  ]);
  engine.restore();
  server.listen(port, "127.0.0.1", () =>
    console.info(`Agent runner ready on 127.0.0.1:${port}`),
  );
}

let stopping = false;
for (const signal of ["SIGTERM", "SIGINT"] as const)
  process.on(signal, async () => {
    if (stopping) return;
    stopping = true;
    await engine.stop(20_000);
    process.exit(0);
  });

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
