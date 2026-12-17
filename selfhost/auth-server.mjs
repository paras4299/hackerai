// Single-user sign-in service for a personal install. It implements the few
// WorkOS endpoints the app calls, so no WorkOS account is needed. It listens on
// loopback only; Caddy (selfhost/Caddyfile) is its public entry.
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

const need = (name) => {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}`);
  return value;
};
const CLIENT_ID = need("WORKOS_CLIENT_ID");
const API_KEY = need("WORKOS_API_KEY");
const PASSWORD = need("LOCAL_AUTH_PASSWORD");
const ISSUER = need("LOCAL_AUTH_ISSUER");
const REDIRECT_URI = need("NEXT_PUBLIC_WORKOS_REDIRECT_URI");
const APP_ORIGIN = new URL(REDIRECT_URI).origin;
const PORT = Number(process.env.WORKOS_API_PORT || 4100);
const DATA = need("LOCAL_AUTH_DATA_DIR");
const ACCESS_TTL = 15 * 60;
const SESSION_TTL = 30 * 24 * 3600;

const keyPath = path.join(DATA, "signing-key.pem");
const sessionsPath = path.join(DATA, "sessions.json");
const privateKey = crypto.createPrivateKey(fs.readFileSync(keyPath));
const jwk = crypto.createPublicKey(privateKey).export({ format: "jwk" });
const kid = crypto
  .createHash("sha256")
  .update(jwk.n)
  .digest("base64url")
  .slice(0, 16);

const user = {
  object: "user",
  id: "user_local_owner",
  email: "owner@localhost.local",
  email_verified: true,
  first_name: "Owner",
  last_name: null,
  profile_picture_url: null,
  last_sign_in_at: null,
  external_id: null,
  metadata: {},
  created_at: fs.statSync(keyPath).mtime.toISOString(),
  updated_at: fs.statSync(keyPath).mtime.toISOString(),
};

// Only hashes of refresh tokens are stored.
let sessions = {};
try {
  sessions = JSON.parse(fs.readFileSync(sessionsPath, "utf8"));
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}
const now = () => Math.floor(Date.now() / 1000);
const saveSessions = () => {
  for (const [id, s] of Object.entries(sessions)) {
    if (s.expires <= now()) delete sessions[id];
  }
  fs.writeFileSync(`${sessionsPath}.tmp`, JSON.stringify(sessions), {
    mode: 0o600,
  });
  fs.renameSync(`${sessionsPath}.tmp`, sessionsPath);
};

const sha = (value) => crypto.createHash("sha256").update(String(value));
const same = (a, b) =>
  crypto.timingSafeEqual(sha(a ?? "").digest(), sha(b).digest());
const b64 = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");

const accessToken = (sid) => {
  const input = `${b64({ alg: "RS256", typ: "JWT", kid })}.${b64({
    iss: ISSUER,
    sub: user.id,
    sid,
    jti: crypto.randomUUID(),
    iat: now(),
    exp: now() + ACCESS_TTL,
  })}`;
  const signature = crypto.sign("RSA-SHA256", Buffer.from(input), privateKey);
  return `${input}.${signature.toString("base64url")}`;
};

const codes = new Map();
// Wrong passwords per address, so a stranger's guesses never lock the owner out.
const failures = new Map();
const MAX_FAILURES = 5;
const LOCK_MS = 15 * 60_000;
setInterval(() => {
  for (const [address, entry] of failures)
    if (entry.until < Date.now()) failures.delete(address);
}, 60_000).unref();

const send = (res, status, body, headers = {}) => {
  const isHtml = typeof body === "string";
  res.writeHead(status, {
    "Content-Type": isHtml ? "text/html; charset=utf-8" : "application/json",
    "Cache-Control": "no-store",
    "X-Frame-Options": "DENY",
    ...headers,
  });
  res.end(isHtml ? body : JSON.stringify(body));
};

const readBody = async (req) => {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 100_000) throw new Error("Body too large");
  }
  return req.headers["content-type"]?.includes("json")
    ? JSON.parse(body || "{}")
    : Object.fromEntries(new URLSearchParams(body));
};

const escapeHtml = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const loginPage = (params, message = "") => `<!doctype html><html lang="en">
<meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Sign in</title><style>
body{background:#111;color:#eee;font:16px system-ui;display:grid;place-items:center;min-height:100vh;margin:0}
form{display:grid;gap:12px;width:min(320px,90vw)}input,button{font:inherit;padding:10px;border-radius:8px;border:1px solid #555}
input{background:#1c1c1c;color:#eee}button{background:#eee;color:#111;cursor:pointer}p{color:#ff9a9a;margin:0}</style>
<form method="post" action="/user_management/authorize"><h1>Sign in</h1>
${["redirect_uri", "state", "code_challenge"]
  .map(
    (n) => `<input type="hidden" name="${n}" value="${escapeHtml(params[n])}">`,
  )
  .join("")}
<label for="p">Password</label>
<input id="p" name="password" type="password" autocomplete="current-password" required autofocus>
${message ? `<p role="alert">${escapeHtml(message)}</p>` : ""}<button>Sign in</button></form></html>`;

const handle = async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const route = `${req.method} ${url.pathname}`;

  if (route === "GET /health") return send(res, 200, { ok: true });
  if (route === `GET /sso/jwks/${CLIENT_ID}`) {
    return send(res, 200, {
      keys: [{ ...jwk, kid, alg: "RS256", use: "sig" }],
    });
  }

  if (url.pathname === "/user_management/authorize") {
    const params =
      req.method === "POST"
        ? await readBody(req)
        : Object.fromEntries(url.searchParams);
    if (params.redirect_uri !== REDIRECT_URI || !params.code_challenge) {
      return send(res, 400, { message: "Invalid sign-in request" });
    }
    if (req.method !== "POST") return send(res, 200, loginPage(params));
    // Caddy replaces any X-Forwarded-For a visitor sends.
    const address = String(
      req.headers["x-forwarded-for"] ?? req.socket.remoteAddress,
    );
    const entry = failures.get(address);
    if (entry && entry.until > Date.now() && entry.count >= MAX_FAILURES) {
      return send(
        res,
        429,
        loginPage(params, "Too many attempts. Wait 15 minutes."),
      );
    }
    if (!same(params.password, PASSWORD)) {
      const count = entry && entry.until > Date.now() ? entry.count + 1 : 1;
      failures.set(address, { count, until: Date.now() + LOCK_MS });
      console.warn(`Wrong password from ${address}`);
      return send(res, 401, loginPage(params, "Wrong password."));
    }
    failures.delete(address);
    const code = crypto.randomBytes(32).toString("base64url");
    codes.set(code, {
      challenge: params.code_challenge,
      expires: now() + 120,
    });
    const target = new URL(REDIRECT_URI);
    target.searchParams.set("code", code);
    if (params.state) target.searchParams.set("state", params.state);
    return send(res, 302, "", { Location: target.href });
  }

  if (route === "POST /user_management/authenticate") {
    const body = await readBody(req);
    if (body.client_id !== CLIENT_ID || !same(body.client_secret, API_KEY)) {
      return send(res, 401, { error: "invalid_client" });
    }
    const refused = () =>
      send(res, 400, {
        error: "invalid_grant",
        error_description: "Session has already ended.",
      });
    let sid;
    let refreshToken;
    if (body.grant_type === "authorization_code") {
      const entry = codes.get(body.code);
      codes.delete(body.code);
      const challenge = sha(body.code_verifier).digest("base64url");
      if (!entry || entry.expires < now() || entry.challenge !== challenge) {
        return refused();
      }
      sid = `session_${crypto.randomUUID()}`;
      refreshToken = `${sid}.${crypto.randomBytes(32).toString("base64url")}`;
      sessions[sid] = {
        hash: sha(refreshToken).digest("hex"),
        expires: now() + SESSION_TTL,
      };
    } else if (body.grant_type === "refresh_token") {
      // Tabs refresh concurrently, so the token stays stable per session.
      refreshToken = String(body.refresh_token);
      sid = refreshToken.split(".", 1)[0];
      const session = Object.hasOwn(sessions, sid) ? sessions[sid] : undefined;
      if (
        !session ||
        session.expires <= now() ||
        session.hash !== sha(refreshToken).digest("hex")
      ) {
        return refused();
      }
      session.expires = now() + SESSION_TTL;
    } else {
      return send(res, 400, { error: "unsupported_grant_type" });
    }
    saveSessions();
    return send(res, 200, {
      user,
      access_token: accessToken(sid),
      refresh_token: refreshToken,
      authentication_method: "Password",
    });
  }

  if (route === "GET /user_management/sessions/logout") {
    delete sessions[url.searchParams.get("session_id")];
    saveSessions();
    const wanted = url.searchParams.get("return_to");
    const target = new URL(wanted || "/", APP_ORIGIN);
    return send(res, 302, "", {
      Location: target.origin === APP_ORIGIN ? target.href : APP_ORIGIN,
    });
  }

  // Server-to-server API below.
  if (!same(req.headers.authorization, `Bearer ${API_KEY}`)) {
    return send(res, 401, { message: "Unauthorized" });
  }
  if (route === `GET /user_management/users/${user.id}`) {
    return send(res, 200, user);
  }
  const empty = { object: "list", data: [], list_metadata: {} };
  if (route === "GET /user_management/users") {
    return send(res, 200, { ...empty, data: [user] });
  }
  if (
    route === "GET /user_management/organization_memberships" ||
    route === "GET /user_management/invitations"
  ) {
    return send(res, 200, empty);
  }
  if (route === `GET /user_management/users/${user.id}/sessions`) {
    return send(res, 200, {
      ...empty,
      data: Object.keys(sessions).map((id) => ({
        object: "session",
        id,
        user_id: user.id,
        status: "active",
      })),
    });
  }
  if (route === "POST /user_management/sessions/revoke") {
    const { session_id: id } = await readBody(req);
    delete sessions[id];
    saveSessions();
    return send(res, 200, { object: "session", id, user_id: user.id });
  }
  console.warn("Unsupported endpoint:", route);
  return send(res, 404, {
    message: "Not supported by the local sign-in service",
  });
};

http
  .createServer((req, res) =>
    handle(req, res).catch((error) => {
      console.error(error);
      if (!res.headersSent) send(res, 500, { message: "Internal error" });
    }),
  )
  .listen(PORT, "127.0.0.1", () => console.log(`Sign-in service on ${PORT}`));
