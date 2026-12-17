/**
 * Drop-in for the parts of `@trigger.dev/sdk` this app uses, for installs that
 * run Agent mode on their own server. next.config.ts (web app) and build.mjs
 * (runner) alias the package to this file when AGENT_RUNNER_SECRET is set;
 * hosted builds and tests keep the real SDK.
 *
 * Inside the runner process calls go straight to the engine. In the web app
 * they go to the runner over loopback HTTP, with the same names and arguments.
 */
import crypto from "node:crypto";
import { ApiError, signToken } from "./shared";
import type { Engine, RunContext, TaskDefinition } from "./engine";

export { ApiError };

type Options = Record<string, unknown>;
type RunnerGlobal = typeof globalThis & { __hackeraiRunner?: Engine };
const local = () => (globalThis as RunnerGlobal).__hackeraiRunner;

const runnerUrl = () => process.env.AGENT_RUNNER_URL ?? "http://127.0.0.1:4200";

async function call<T>(
  method: string,
  args: unknown[],
  signal?: AbortSignal,
): Promise<T> {
  const engine = local();
  if (engine) return (await engine.call(method, args)) as T;
  const response = await fetch(`${runnerUrl()}/rpc`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.AGENT_RUNNER_SECRET}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ method, args }),
    signal,
    cache: "no-store",
  });
  const body = (await response.json().catch(() => ({}))) as {
    result?: T;
    error?: string;
  };
  if (!response.ok)
    throw new ApiError(response.status, body.error ?? "Agent runner failed");
  return body.result as T;
}

const current = (): RunContext => {
  const run = local()?.currentRun();
  if (!run) throw new Error("This call is only available inside an Agent run");
  return run;
};

// --- tasks -----------------------------------------------------------------

export const task = <T extends TaskDefinition>(definition: T) => {
  local()?.register(definition);
  return definition;
};

export const schedules = {
  task: (definition: {
    id: string;
    cron: { pattern: string };
    run: () => Promise<unknown>;
  }) => {
    if (definition.cron.pattern !== "* * * * *")
      throw new Error("Only every-minute schedules are supported");
    local()?.repeatEveryMinute(definition.id, definition.run);
    return definition;
  },
};

export const tasks = {
  trigger: (id: string, payload: unknown, options: Options = {}) =>
    call<{ id: string }>("trigger", [id, payload, options]),
  middleware: (_name: string, middleware: Parameters<Engine["use"]>[0]) =>
    local()?.use(middleware),
};

export const idempotencyKeys = {
  create: async (
    key: string | string[],
    options: { scope?: "run" | "attempt" | "global" } = {},
  ) => {
    const parts = Array.isArray(key) ? key : [key];
    if ((options.scope ?? "run") !== "global") {
      const run = local()?.currentRun();
      if (run) parts.push(run.id);
    }
    return crypto
      .createHash("sha256")
      .update(JSON.stringify(parts))
      .digest("hex");
  },
};

export const runs = {
  retrieve: (id: string, options?: { signal?: AbortSignal }) =>
    call("retrieve", [id], options?.signal),
  cancel: (id: string) => call("cancel", [id]),
};

// --- approval sessions -----------------------------------------------------

export const sessions = {
  start: (body: unknown) => call<{ runId: string }>("sessionStart", [body]),
  retrieve: (id: string) => call("sessionRetrieve", [id]),
  close: (id: string, body: { reason?: string } = {}) =>
    call("sessionClose", [id, body.reason]),
  open: (id: string) => ({
    in: {
      send: (
        record: unknown,
        options?: { additionalHeaders?: Record<string, string> },
      ) =>
        call("sessionAppend", [
          id,
          record,
          options?.additionalHeaders?.["X-Part-Id"],
        ]),
      wait: (options: { timeout?: string } = {}) =>
        call("sessionWait", [id, options.timeout]),
    },
  }),
};

// --- waits -----------------------------------------------------------------

export const wait = {
  for: ({ seconds = 0 }: { seconds?: number }) =>
    new Promise<void>((resolve) => setTimeout(resolve, seconds * 1000)),
  createToken: (options: { idempotencyKey?: string; timeout?: string } = {}) =>
    call("tokenCreate", [options]),
  forToken: (token: string | { id: string }) =>
    call("tokenWait", [typeof token === "string" ? token : token.id]),
  retrieveToken: (id: string) => call("tokenRetrieve", [id]),
  completeToken: (token: string | { id: string }, output: unknown) =>
    call("tokenComplete", [
      typeof token === "string" ? token : token.id,
      output,
    ]),
};

// --- run state and output --------------------------------------------------

const metadataUpdater = {
  set(key: string, value: unknown) {
    current().setMetadata(key, value);
    return metadataUpdater;
  },
  del(key: string) {
    current().setMetadata(key, undefined);
    return metadataUpdater;
  },
};
export const metadata = {
  ...metadataUpdater,
  get: (key: string) => current().metadata[key],
  current: () => current().metadata,
  flush: async () => current().save(),
};

export const tags = {
  add: async (value: string | string[]) => current().addTags(value),
};

export const usage = {
  getCurrent: () => {
    const cost = {
      costInCents: 0,
      durationMs: Date.now() - current().startedAt,
    };
    return {
      compute: { attempt: cost, total: cost },
      baseCostInCents: 0,
      totalCostInCents: 0,
    };
  },
};

export const streams = {
  define: ({ id }: { id: string }) => ({
    id,
    pipe: (source: ReadableStream<unknown>) => current().pipe(id, source),
  }),
  /** Everything a finished run wrote. */
  read: async (
    runId: string,
    id: string,
    options?: { signal?: AbortSignal },
  ) => {
    const records = await call<unknown[]>(
      "streamRecords",
      [runId, id],
      options?.signal,
    );
    return new ReadableStream({
      start(controller) {
        for (const record of records) controller.enqueue(record);
        controller.close();
      },
    });
  },
};

// --- misc ------------------------------------------------------------------

export const auth = {
  createPublicToken: async (options: {
    scopes?: { read?: { runs?: string | string[] } };
    expirationTime?: string;
  }) => {
    const readable = options.scopes?.read?.runs ?? [];
    return signToken({
      runs: Array.isArray(readable) ? readable : [readable],
      expiresIn: options.expirationTime ?? "15m",
    });
  },
};

const log =
  (level: "debug" | "info" | "warn" | "error") =>
  (message: string, fields?: unknown) =>
    console[level](message, fields === undefined ? "" : JSON.stringify(fields));
export const logger = {
  debug: log("debug"),
  log: log("info"),
  info: log("info"),
  warn: log("warn"),
  error: log("error"),
};

export const retry = {
  onThrow: async <T>(
    work: (options: { attempt: number }) => Promise<T>,
    options: {
      maxAttempts?: number;
      factor?: number;
      minTimeoutInMs?: number;
      maxTimeoutInMs?: number;
    } = {},
  ): Promise<T> => {
    const { maxAttempts = 3, factor = 2 } = options;
    const { minTimeoutInMs = 1000, maxTimeoutInMs = 10_000 } = options;
    for (let attempt = 1; ; attempt++) {
      try {
        return await work({ attempt });
      } catch (error) {
        if (attempt >= maxAttempts) throw error;
        const delay = Math.min(
          maxTimeoutInMs,
          minTimeoutInMs * factor ** (attempt - 1),
        );
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  },
};
