import crypto from "node:crypto";

/** Same shape as the real SDK's: callers check `instanceof`, name and status. */
export class ApiError extends Error {
  readonly code?: string;
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "TriggerApiError";
  }
}

const UNIT_MS = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** "90s", "3h", "1d" and combinations such as "1h30m". */
export function durationMs(value: string): number {
  const parts = [...value.matchAll(/(\d+(?:\.\d+)?)([smhd])/g)];
  if (!parts.length || parts.map((part) => part[0]).join("") !== value)
    throw new Error(`Invalid duration: ${value}`);
  return parts.reduce(
    (total, [, amount, unit]) =>
      total + Number(amount) * UNIT_MS[unit as keyof typeof UNIT_MS],
    0,
  );
}

const secret = () => {
  const value = process.env.AGENT_RUNNER_SECRET;
  if (!value) throw new Error("AGENT_RUNNER_SECRET is not set");
  return value;
};

const sign = (body: string) =>
  crypto.createHmac("sha256", secret()).update(`token:${body}`).digest();

export const sameSecret = (given: string, expected: string) => {
  const hash = (value: string) =>
    crypto.createHash("sha256").update(value).digest();
  return crypto.timingSafeEqual(hash(given), hash(expected));
};

/** A browser token that can read the output of the named runs, nothing else. */
export function signToken(options: { runs: string[]; expiresIn: string }) {
  const body = Buffer.from(
    JSON.stringify({
      runs: options.runs,
      exp: Date.now() + durationMs(options.expiresIn),
      // Two tokens minted in one millisecond must still differ.
      jti: crypto.randomUUID(),
    }),
  ).toString("base64url");
  return `${body}.${sign(body).toString("base64url")}`;
}

export function tokenCanRead(token: string, runId: string): boolean {
  const [body, signature] = token.split(".");
  if (!body || !signature) return false;
  const given = Buffer.from(signature, "base64url");
  const expected = sign(body);
  if (
    given.length !== expected.length ||
    !crypto.timingSafeEqual(given, expected)
  )
    return false;
  const claims = JSON.parse(Buffer.from(body, "base64url").toString()) as {
    runs: string[];
    exp: number;
  };
  return claims.exp > Date.now() && claims.runs.includes(runId);
}
