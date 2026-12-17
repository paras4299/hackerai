/**
 * Runs background Agent tasks inside this process and keeps their state.
 *
 * Every run has a directory with `run.json` and one append-only file per output
 * stream. A run that was active when the process died is marked CRASHED on the
 * next start; the app then restores the saved part of the answer from its
 * stream. Waits and approval sessions live in memory: they end with their run.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { ApiError, durationMs } from "./shared";

type Status =
  | "DELAYED"
  | "QUEUED"
  | "EXECUTING"
  | "COMPLETED"
  | "FAILED"
  | "CANCELED"
  | "TIMED_OUT"
  | "CRASHED";
const ACTIVE = new Set<Status>(["DELAYED", "QUEUED", "EXECUTING"]);
const KEEP_RUNS_MS = 7 * 24 * 60 * 60 * 1000;
const RUN_ID = /^run_[a-z0-9]{24}$/;
const STREAM_ID = /^[a-z0-9-]{1,32}$/;

type TriggerOptions = {
  idempotencyKey?: string;
  idempotencyKeyTTL?: string;
  tags?: string[];
  metadata?: Record<string, unknown>;
  region?: string;
  delay?: string;
};

type HookArgs = {
  payload: never;
  ctx: ReturnType<RunContext["context"]>;
  signal: AbortSignal;
  runPromise: Promise<unknown>;
  error?: unknown;
};

export type TaskDefinition = {
  id: string;
  maxDuration?: number;
  run: (
    payload: never,
    options: { ctx: HookArgs["ctx"]; signal: AbortSignal },
  ) => Promise<unknown>;
  onSuccess?: (args: HookArgs) => unknown;
  onFailure?: (args: HookArgs) => unknown;
  onCancel?: (args: HookArgs) => unknown;
};

type Middleware = (options: {
  task: string;
  signal: AbortSignal;
  next: () => Promise<void>;
}) => Promise<void>;

type SavedRun = {
  id: string;
  task: string;
  status: Status;
  payload: unknown;
  metadata: Record<string, unknown>;
  tags: string[];
  region?: string;
  createdAt: number;
  finishedAt?: number;
  idempotencyKey?: string;
  idempotencyExpiresAt?: number;
  dueAt?: number;
  error?: string;
};

const newId = (prefix: string) =>
  `${prefix}_${crypto.randomBytes(12).toString("hex")}`;

/** One output stream: everything written so far, plus live followers. */
class OutputStream extends EventEmitter {
  records: string[] = [];
  ended = false;
  private readonly file: fs.WriteStream;

  constructor(file: string) {
    super();
    this.setMaxListeners(0);
    this.file = fs.createWriteStream(file, { flags: "a", mode: 0o600 });
    this.file.on("error", (error) =>
      console.error("Could not save Agent output", error.message),
    );
  }
  write(value: unknown) {
    if (this.ended) return;
    const record = JSON.stringify(value);
    if (record === undefined) return;
    this.records.push(record);
    this.file.write(`${record}\n`);
    this.emit("change");
  }
  end() {
    if (this.ended) return;
    this.ended = true;
    this.file.end();
    this.emit("change");
  }
}

export class RunContext {
  readonly controller = new AbortController();
  readonly streams = new Map<string, OutputStream>();
  startedAt = Date.now();
  private saveTimer?: NodeJS.Timeout;

  constructor(
    readonly saved: SavedRun,
    readonly directory: string,
  ) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  }
  get id() {
    return this.saved.id;
  }
  get metadata() {
    return this.saved.metadata;
  }
  context() {
    return {
      run: {
        id: this.id,
        tags: this.saved.tags,
        region: this.saved.region,
        createdAt: new Date(this.saved.createdAt),
      },
      attempt: { number: 1 },
      // The app's own label for a worker that is not a Trigger.dev deployment.
      environment: { type: "DEVELOPMENT" as const },
      deployment: undefined,
    };
  }
  setMetadata(key: string, value: unknown) {
    if (value === undefined) delete this.saved.metadata[key];
    else this.saved.metadata[key] = value;
    this.saveTimer ??= setTimeout(() => this.save(), 500);
  }
  addTags(value: string | string[]) {
    this.saved.tags = [...new Set([...this.saved.tags, value].flat())];
    this.save();
  }
  save() {
    clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    const file = path.join(this.directory, "run.json");
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(this.saved), {
      mode: 0o600,
    });
    fs.renameSync(`${file}.tmp`, file);
  }
  stream(id: string) {
    if (!STREAM_ID.test(id)) throw new ApiError(400, "Invalid stream");
    let stream = this.streams.get(id);
    if (!stream) {
      stream = new OutputStream(path.join(this.directory, `${id}.ndjson`));
      this.streams.set(id, stream);
    }
    return stream;
  }
  pipe(id: string, source: ReadableStream<unknown>) {
    const output = this.stream(id);
    const [forCaller, forStorage] = source.tee();
    const done = (async () => {
      const reader = forStorage.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        output.write(value);
      }
    })();
    // The caller awaits this too; without a handler here an error that arrives
    // first would count as unhandled.
    done.catch(() => undefined);
    return { stream: forCaller, waitUntilComplete: () => done };
  }
}

type WaitResult = { ok: true; output: unknown } | { ok: false; error: Error };

type Session = {
  id: string;
  currentRunId: string;
  closedAt?: string;
  records: unknown[];
  partIds: Set<string>;
  waiters: Array<(result: WaitResult) => void>;
};

type Token = {
  id: string;
  callbackHash: string;
  runId?: string;
  status: "WAITING" | "COMPLETED" | "TIMED_OUT";
  output?: unknown;
  waiters: Array<(result: WaitResult) => void>;
};

const timedOut = (): WaitResult => ({
  ok: false,
  error: new Error("The wait timed out"),
});

export class Engine {
  private readonly tasks = new Map<string, TaskDefinition>();
  private readonly middleware: Middleware[] = [];
  private readonly runs = new Map<string, RunContext>();
  private readonly finished = new Map<string, Promise<void>>();
  private readonly sessions = new Map<string, Session>();
  private readonly tokens = new Map<string, Token>();
  private readonly tokensByKey = new Map<string, string>();
  private readonly runsByKey = new Map<string, string>();
  private readonly storage = new AsyncLocalStorage<RunContext>();
  private stopping = false;

  constructor(
    private readonly directory: string,
    private readonly publicUrl: string,
  ) {}

  register(definition: TaskDefinition) {
    this.tasks.set(definition.id, definition);
  }
  use(middleware: Middleware) {
    this.middleware.push(middleware);
  }
  /** Housekeeping without a run record; a slow pass delays the next one. */
  repeatEveryMinute(id: string, work: () => Promise<unknown>) {
    const pass = async () => {
      await work().catch((error) => console.error(`${id} failed`, error));
      setTimeout(pass, 60_000).unref();
    };
    setTimeout(pass, 10_000).unref();
  }
  currentRun() {
    return this.storage.getStore();
  }

  /** Load saved runs once every task is registered. */
  restore() {
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    for (const name of fs.readdirSync(this.directory)) {
      if (!RUN_ID.test(name)) continue;
      const directory = path.join(this.directory, name);
      let saved: SavedRun;
      try {
        saved = JSON.parse(
          fs.readFileSync(path.join(directory, "run.json"), "utf8"),
        ) as SavedRun;
      } catch (error) {
        console.error(`Ignoring unreadable run ${name}`, error);
        continue;
      }
      const run = new RunContext(saved, directory);
      this.runs.set(name, run);
      if (saved.idempotencyKey) this.runsByKey.set(saved.idempotencyKey, name);
      if (saved.status === "DELAYED") this.schedule(run);
      else if (ACTIVE.has(saved.status)) this.close(run, "CRASHED");
    }
    this.prune();
    setInterval(() => this.prune(), 60 * 60 * 1000).unref();
  }

  private prune() {
    const before = Date.now() - KEEP_RUNS_MS;
    for (const [id, run] of this.runs) {
      if (ACTIVE.has(run.saved.status) || this.finished.has(id)) continue;
      if ((run.saved.finishedAt ?? run.saved.createdAt) > before) continue;
      fs.rmSync(run.directory, { recursive: true, force: true });
      this.runs.delete(id);
      const key = run.saved.idempotencyKey;
      if (key && this.runsByKey.get(key) === id) this.runsByKey.delete(key);
    }
  }

  // --- API shared by tasks and the web app ---------------------------------

  async call(method: string, args: unknown[]): Promise<unknown> {
    const api: Record<string, (...args: never[]) => unknown> = {
      trigger: this.trigger,
      retrieve: this.retrieve,
      cancel: this.cancel,
      streamRecords: this.streamRecords,
      sessionStart: this.sessionStart,
      sessionRetrieve: this.sessionRetrieve,
      sessionClose: this.sessionClose,
      sessionAppend: this.sessionAppend,
      sessionWait: this.sessionWait,
      tokenCreate: this.tokenCreate,
      tokenWait: this.tokenWait,
      tokenRetrieve: this.tokenRetrieve,
      tokenComplete: this.tokenComplete,
    };
    if (!Object.hasOwn(api, method)) throw new ApiError(404, "Unknown method");
    return api[method].apply(this, args as never[]);
  }

  private run(id: string) {
    const run = this.runs.get(id);
    if (!run) throw new ApiError(404, "Run not found");
    return run;
  }

  private trigger(taskId: string, payload: unknown, options: TriggerOptions) {
    if (!this.tasks.has(taskId))
      throw new ApiError(404, `Task ${taskId} is not available on this server`);
    if (this.stopping) throw new ApiError(503, "Agent runner is restarting");
    const key = options.idempotencyKey && `${taskId}:${options.idempotencyKey}`;
    if (key) {
      const previous = this.runs.get(this.runsByKey.get(key) ?? "");
      if (previous && (previous.saved.idempotencyExpiresAt ?? 0) > Date.now())
        return { id: previous.id };
    }
    const id = newId("run");
    const dueAt = options.delay ? new Date(options.delay).getTime() : undefined;
    const run = new RunContext(
      {
        id,
        task: taskId,
        status: dueAt ? "DELAYED" : "QUEUED",
        // A copy: tasks edit their payload, and so may an in-process caller.
        payload: structuredClone(payload),
        metadata: { ...options.metadata },
        tags: options.tags ?? [],
        region: options.region,
        createdAt: Date.now(),
        dueAt,
        ...(key && {
          idempotencyKey: key,
          idempotencyExpiresAt:
            Date.now() + durationMs(options.idempotencyKeyTTL ?? "30d"),
        }),
      },
      path.join(this.directory, id),
    );
    run.save();
    this.runs.set(id, run);
    if (key) this.runsByKey.set(key, id);
    this.schedule(run);
    return { id };
  }

  private schedule(run: RunContext) {
    const wait = (run.saved.dueAt ?? 0) - Date.now();
    // Node timers overflow after 24.8 days, so long delays go in steps.
    setTimeout(
      () => {
        if (!ACTIVE.has(run.saved.status)) return;
        if ((run.saved.dueAt ?? 0) > Date.now()) return this.schedule(run);
        const done = this.storage
          .run(run, () => this.execute(run))
          .catch((error) => console.error(`Run ${run.id} broke`, error))
          .finally(() => this.finished.delete(run.id));
        this.finished.set(run.id, done);
      },
      Math.min(Math.max(wait, 0), 2 ** 31 - 1),
    );
  }

  private async execute(run: RunContext) {
    const task = this.tasks.get(run.saved.task)!;
    const { signal } = run.controller;
    const ctx = run.context();
    run.startedAt = Date.now();
    run.saved.status = "EXECUTING";
    run.save();
    console.info(`Run ${run.id} (${task.id}) started`);

    let expired = false;
    const limit =
      task.maxDuration &&
      setTimeout(() => {
        expired = true;
        run.controller.abort(new Error("Run reached its maximum duration"));
      }, task.maxDuration * 1000);

    const payload = run.saved.payload as never;
    const work = () => task.run(payload, { ctx, signal });
    const runPromise = this.middleware
      .reduceRight<() => Promise<unknown>>(
        (next, middleware) => async () => {
          let output: unknown;
          await middleware({
            task: task.id,
            signal,
            next: async () => {
              output = await next();
            },
          });
          return output;
        },
        work,
      )()
      .then(
        () => ({ failed: false as const }),
        (error: unknown) => ({ failed: true as const, error }),
      );
    const canceled = new Promise<"canceled">((resolve) => {
      const check = () => {
        if (!expired) resolve("canceled");
      };
      if (signal.aborted) check();
      else signal.addEventListener("abort", check, { once: true });
    });

    const hooks = { payload, ctx, signal, runPromise };
    const hook = async (
      name: "onSuccess" | "onFailure" | "onCancel",
      error?: unknown,
    ) => {
      try {
        await task[name]?.({ ...hooks, error });
      } catch (hookError) {
        console.error(`Run ${run.id}: ${name} failed`, hookError);
      }
    };

    const outcome = await Promise.race([runPromise, canceled]);
    clearTimeout(limit);
    if (outcome === "canceled") {
      // cancel() already recorded the status.
      await hook("onCancel");
      this.close(run, "CANCELED");
    } else if (outcome.failed) {
      await hook("onFailure", outcome.error);
      run.saved.error = String(outcome.error).slice(0, 2000);
      console.error(`Run ${run.id} failed`, outcome.error);
      this.close(run, expired ? "TIMED_OUT" : "FAILED");
    } else {
      await hook("onSuccess");
      this.close(run, "COMPLETED");
    }
    console.info(
      `Run ${run.id} ${run.saved.status} after ${Date.now() - run.startedAt} ms`,
    );
  }

  private close(run: RunContext, status: Status) {
    // A cancel can arrive while onSuccess is still running; it stays canceled.
    if (ACTIVE.has(run.saved.status)) run.saved.status = status;
    run.saved.finishedAt ??= Date.now();
    run.save();
    for (const stream of run.streams.values()) stream.end();
    run.streams.clear();
    for (const session of this.sessions.values())
      if (session.currentRunId === run.id) this.forgetSession(session);
    for (const token of this.tokens.values())
      if (token.runId === run.id) {
        for (const waiter of token.waiters.splice(0)) waiter(timedOut());
        // A reply that is being delivered right now can still look it up.
        setTimeout(() => this.tokens.delete(token.id), 60_000).unref();
      }
  }

  private retrieve(id: string) {
    const { saved } = this.run(id);
    return {
      id,
      taskIdentifier: saved.task,
      status: saved.status,
      payload: saved.payload,
      metadata: structuredClone(saved.metadata),
      tags: saved.tags,
      region: saved.region,
      createdAt: new Date(saved.createdAt),
      updatedAt: new Date(saved.finishedAt ?? Date.now()),
    };
  }

  private cancel(id: string) {
    const run = this.run(id);
    if (!ACTIVE.has(run.saved.status)) return { id };
    const waiting = run.saved.status !== "EXECUTING";
    run.saved.status = "CANCELED";
    run.save();
    if (waiting) this.close(run, "CANCELED");
    else run.controller.abort(new Error("Run was canceled"));
    return { id };
  }

  // --- output --------------------------------------------------------------

  private async streamRecords(runId: string, streamId: string) {
    const records: string[] = [];
    await this.follow(runId, streamId, 0, {
      write: (_index, record) => records.push(record),
      signal: AbortSignal.timeout(10_000),
    });
    return records.map((record) => JSON.parse(record) as unknown);
  }

  /** Replays records after `from`, then live ones until the stream ends. */
  async follow(
    runId: string,
    streamId: string,
    from: number,
    reader: {
      write: (index: number, record: string) => void;
      signal: AbortSignal;
    },
  ) {
    const run = this.run(runId);
    if (!STREAM_ID.test(streamId)) throw new ApiError(400, "Invalid stream");
    if (!ACTIVE.has(run.saved.status) && !run.streams.has(streamId)) {
      const text = await fs.promises
        .readFile(path.join(run.directory, `${streamId}.ndjson`), "utf8")
        .catch(() => "");
      // The text after the last newline is a record cut off by a crash.
      text
        .split("\n")
        .slice(0, -1)
        .forEach((record, index) => {
          if (index >= from) reader.write(index, record);
        });
      return;
    }
    const stream = run.stream(streamId);
    let next = from;
    while (!reader.signal.aborted) {
      while (next < stream.records.length) {
        reader.write(next, stream.records[next]);
        next++;
      }
      if (stream.ended) return;
      await new Promise<void>((resolve) => {
        const done = () => {
          stream.off("change", done);
          reader.signal.removeEventListener("abort", done);
          resolve();
        };
        stream.once("change", done);
        reader.signal.addEventListener("abort", done, { once: true });
      });
    }
  }

  // --- approval sessions ---------------------------------------------------

  private session(id: string) {
    const session = this.sessions.get(id);
    if (!session) throw new ApiError(404, "Session not found");
    return session;
  }

  private sessionStart(body: {
    externalId: string;
    taskIdentifier: string;
    metadata?: Record<string, unknown>;
    triggerConfig: { basePayload: unknown; tags?: string[]; region?: string };
  }) {
    const existing = this.sessions.get(body.externalId);
    if (existing) return { runId: existing.currentRunId, isCached: true };
    const { basePayload, tags, region } = body.triggerConfig;
    const { id } = this.trigger(body.taskIdentifier, basePayload, {
      tags,
      region,
      metadata: body.metadata,
      idempotencyKey: `session:${body.externalId}`,
      idempotencyKeyTTL: "6h",
    });
    // A repeated start after the run ended gets that run back, without a new
    // session: nothing is left that could ask for an approval.
    if (ACTIVE.has(this.run(id).saved.status))
      this.sessions.set(body.externalId, {
        id: body.externalId,
        currentRunId: id,
        records: [],
        partIds: new Set(),
        waiters: [],
      });
    return { runId: id, isCached: false };
  }

  private sessionRetrieve(id: string) {
    const { currentRunId, closedAt } = this.session(id);
    return { id, externalId: id, currentRunId, closedAt };
  }

  private sessionAppend(id: string, record: unknown, partId?: string) {
    const session = this.session(id);
    if (session.closedAt)
      throw new ApiError(409, "Cannot append to a closed session");
    if (partId) {
      if (session.partIds.has(partId)) return {};
      session.partIds.add(partId);
    }
    this.deliver(session, record);
    return {};
  }

  private deliver(session: Session, record: unknown) {
    const waiter = session.waiters.shift();
    if (waiter) waiter({ ok: true, output: record });
    else session.records.push(record);
  }

  private sessionWait(id: string, timeout = "3h"): Promise<WaitResult> {
    const session = this.session(id);
    if (session.records.length)
      return Promise.resolve({ ok: true, output: session.records.shift() });
    return this.waitIn(session.waiters, timeout);
  }

  private waitIn(
    waiters: Array<(result: WaitResult) => void>,
    timeout?: string,
  ): Promise<WaitResult> {
    return new Promise((resolve) => {
      const settle = (result: WaitResult) => {
        clearTimeout(timer);
        const index = waiters.indexOf(settle);
        if (index >= 0) waiters.splice(index, 1);
        resolve(result);
      };
      const timer = timeout
        ? setTimeout(() => settle(timedOut()), durationMs(timeout))
        : undefined;
      waiters.push(settle);
    });
  }

  private sessionClose(id: string, reason?: string) {
    const session = this.session(id);
    if (!session.closedAt) {
      session.closedAt = new Date().toISOString();
      this.deliver(session, {
        kind: "message",
        payload: { trigger: "close", reason },
      });
    }
    return { id };
  }

  private forgetSession(session: Session) {
    if (!session.closedAt) this.sessionClose(session.id, "run-ended");
    setTimeout(() => this.sessions.delete(session.id), 60_000).unref();
  }

  // --- reply tokens --------------------------------------------------------

  private token(id: string) {
    const token = this.tokens.get(id);
    if (!token) throw new ApiError(404, "Token not found");
    return token;
  }

  private tokenCreate(options: { idempotencyKey?: string; timeout?: string }) {
    const key = options.idempotencyKey;
    let token = key
      ? this.tokens.get(this.tokensByKey.get(key) ?? "")
      : undefined;
    const isCached = token !== undefined;
    if (!token) {
      const created: Token = {
        id: newId("waitpoint"),
        callbackHash: crypto.randomBytes(24).toString("hex"),
        runId: this.currentRun()?.id,
        status: "WAITING",
        waiters: [],
      };
      this.tokens.set(created.id, created);
      if (key) this.tokensByKey.set(key, created.id);
      setTimeout(
        () => {
          if (created.status !== "WAITING") return;
          created.status = "TIMED_OUT";
          for (const waiter of created.waiters.splice(0)) waiter(timedOut());
        },
        durationMs(options.timeout ?? "10m"),
      ).unref();
      token = created;
    }
    return {
      id: token.id,
      isCached,
      url: `${this.publicUrl}/api/v1/waitpoints/tokens/${token.id}/callback/${token.callbackHash}`,
    };
  }

  private async tokenWait(id: string): Promise<WaitResult> {
    const token = this.token(id);
    if (token.status === "COMPLETED") return { ok: true, output: token.output };
    if (token.status === "TIMED_OUT") return timedOut();
    return this.waitIn(token.waiters);
  }

  private tokenRetrieve(id: string) {
    const { status, output } = this.token(id);
    return { id, status, output };
  }

  private tokenComplete(id: string, output: unknown) {
    const token = this.token(id);
    // The first completion is final, like the hosted service.
    if (token.status === "WAITING") {
      token.status = "COMPLETED";
      token.output = output;
      for (const waiter of token.waiters.splice(0))
        waiter({ ok: true, output });
    }
    return { success: true };
  }

  completeByCallback(id: string, hash: string, output: unknown) {
    const token = this.token(id);
    if (token.callbackHash !== hash) throw new ApiError(404, "Token not found");
    return this.tokenComplete(id, output);
  }

  // --- shutdown ------------------------------------------------------------

  /** Stops every run like the Stop button, so partial answers are saved. */
  async stop(timeoutMs: number) {
    this.stopping = true;
    for (const id of this.finished.keys()) this.cancel(id);
    await Promise.race([
      Promise.all(this.finished.values()),
      new Promise((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
  }
}
