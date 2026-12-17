// Idempotent: creates the file bucket and copies settings to Convex.
// Run from the repository root: node --env-file=.env.local selfhost/setup-backend.mjs
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import {
  CreateBucketCommand,
  HeadBucketCommand,
  PutBucketCorsCommand,
  S3Client,
} from "@aws-sdk/client-s3";

const env = process.env;
const s3 = new S3Client({
  region: env.AWS_S3_REGION,
  endpoint: env.S3_ENDPOINT_URL,
  forcePathStyle: true,
  credentials: {
    accessKeyId: env.AWS_S3_ACCESS_KEY_ID,
    secretAccessKey: env.AWS_S3_SECRET_ACCESS_KEY,
  },
});
const Bucket = env.AWS_S3_BUCKET_NAME;
await s3
  .send(new HeadBucketCommand({ Bucket }))
  .catch(() => s3.send(new CreateBucketCommand({ Bucket })));
await s3.send(
  new PutBucketCorsCommand({
    Bucket,
    CORSConfiguration: {
      CORSRules: [
        {
          AllowedOrigins: [new URL(env.NEXT_PUBLIC_BASE_URL).origin],
          AllowedMethods: ["GET", "PUT", "HEAD"],
          AllowedHeaders: ["*"],
          ExposeHeaders: ["ETag", "Content-Range", "Content-Length"],
        },
      ],
    },
  }),
);

const key = crypto.createPublicKey(
  fs.readFileSync(`${env.LOCAL_AUTH_DATA_DIR}/signing-key.pem`),
);
const jwk = key.export({ format: "jwk" });
const kid = crypto
  .createHash("sha256")
  .update(jwk.n)
  .digest("base64url")
  .slice(0, 16);
const jwks = JSON.stringify({
  keys: [{ ...jwk, kid, alg: "RS256", use: "sig" }],
});
const settings = {
  LOCAL_AUTH_JWKS: `data:application/json;base64,${Buffer.from(jwks).toString("base64")}`,
};
for (const name of [
  "LOCAL_AUTH_ISSUER",
  "WORKOS_CLIENT_ID",
  "WORKOS_AUTH_DOMAIN",
  "CONVEX_SERVICE_ROLE_KEY",
  "SELF_HOSTED_PLAN",
  "S3_ENDPOINT_URL",
  "AWS_S3_ACCESS_KEY_ID",
  "AWS_S3_SECRET_ACCESS_KEY",
  "AWS_S3_REGION",
  "AWS_S3_BUCKET_NAME",
  "CENTRIFUGO_TOKEN_SECRET",
  "CENTRIFUGO_WS_URL",
]) {
  settings[name] = env[name];
}
for (const [name, value] of Object.entries(settings)) {
  // Values go through stdin so secrets never appear in the process list.
  execFileSync("pnpm", ["exec", "convex", "env", "set", name], {
    input: value,
    stdio: ["pipe", "ignore", "inherit"],
  });
}
console.log("Bucket and Convex settings are ready.");
