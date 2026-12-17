import type { NextConfig } from "next";

const postHogSourceMapApiKey = process.env.POSTHOG_CLI_API_KEY?.trim();
const postHogSourceMapProjectId = process.env.POSTHOG_CLI_PROJECT_ID?.trim();
const hasPostHogSourceMapApiKey = Boolean(postHogSourceMapApiKey);
const hasPostHogSourceMapProjectId = Boolean(postHogSourceMapProjectId);
const hasPostHogSourceMapConfig =
  hasPostHogSourceMapApiKey && hasPostHogSourceMapProjectId;
const isVercelPreview = process.env.VERCEL_ENV === "preview";
const isVercelProduction = process.env.VERCEL_ENV === "production";
const posthogSourceMapsEnabled =
  isVercelProduction && hasPostHogSourceMapConfig;

// Freeze a public commit into the client bundle so SDK-only error stacks can
// identify their own build even after a newer deployment becomes current.
const buildCommit = (
  process.env.VERCEL_GIT_COMMIT_SHA ?? process.env.GITHUB_SHA
)?.trim();
const publicBuildCommit =
  buildCommit && /^[a-f0-9]{40}$/i.test(buildCommit)
    ? buildCommit.toLowerCase()
    : "";

if (
  (hasPostHogSourceMapApiKey || hasPostHogSourceMapProjectId) &&
  !hasPostHogSourceMapConfig
) {
  console.warn(
    "[PostHog] Source maps are disabled. Set both POSTHOG_CLI_API_KEY and POSTHOG_CLI_PROJECT_ID to enable upload.",
  );
}

const nextConfig: NextConfig = {
  devIndicators: false,
  env: {
    NEXT_PUBLIC_HACKERAI_BUILD_COMMIT: publicBuildCommit,
  },
  productionBrowserSourceMaps: posthogSourceMapsEnabled,
  typescript: {
    // Pull request CI runs pnpm typecheck while the preview builds in parallel.
    // scripts/build.mjs sets this only after generating route types and
    // successfully checking the complete project with the native compiler.
    ignoreBuildErrors:
      isVercelPreview || process.env.HACKERAI_BUILD_TYPECHECKED === "1",
  },
  // A personal install (SELF_HOSTED_PLAN without Stripe) has nothing to sell.
  async redirects() {
    return process.env.SELF_HOSTED_PLAN && !process.env.STRIPE_SECRET_KEY
      ? [{ source: "/pricing", destination: "/", permanent: false }]
      : [];
  },
  async headers() {
    const iconCacheHeaders = [
      {
        key: "Cache-Control",
        value: "public, max-age=86400, stale-while-revalidate=604800",
      },
    ];
    const staticAssetCacheHeaders = [
      {
        key: "Cache-Control",
        value: "public, max-age=604800, stale-while-revalidate=2592000",
      },
    ];

    return [
      {
        source: "/manifest.json",
        headers: [
          {
            key: "Cache-Control",
            value: "public, max-age=3600, stale-while-revalidate=86400",
          },
        ],
      },
      { source: "/favicon.ico", headers: iconCacheHeaders },
      { source: "/apple-touch-icon.png", headers: iconCacheHeaders },
      { source: "/icon-192x192.png", headers: iconCacheHeaders },
      { source: "/icon-256x256.png", headers: iconCacheHeaders },
      { source: "/icon-512x512.png", headers: iconCacheHeaders },
      { source: "/images/:path*", headers: staticAssetCacheHeaders },
      { source: "/fonts/:path*", headers: staticAssetCacheHeaders },
    ];
  },
  // Personal installs run Agent mode with selfhost/agent-runner instead of
  // Trigger.dev. Only its browser-facing output path is exposed.
  ...(process.env.AGENT_RUNNER_SECRET && {
    turbopack: {
      resolveAlias: {
        "@trigger.dev/sdk": "./selfhost/agent-runner/sdk.ts",
      },
    },
    async rewrites() {
      const runner = process.env.AGENT_RUNNER_URL ?? "http://127.0.0.1:4200";
      return [
        {
          source: "/agent-runner/realtime/:path*",
          destination: `${runner}/realtime/:path*`,
        },
      ];
    },
  }),
  experimental: {
    optimizePackageImports: [
      "lucide-react",
      "date-fns",
      "radix-ui",
      "@dnd-kit/core",
      "react-day-picker",
      "@workos-inc/widgets",
    ],
  },
  ...(process.env.NODE_ENV === "development" && {
    logging: {
      serverFunctions: false,
    },
  }),
  images: {
    unoptimized: true,
    remotePatterns: [
      {
        protocol: "http",
        hostname: "localhost",
      },
      {
        protocol: "http",
        hostname: "127.0.0.1",
      },
      // Fallback for other external images
      {
        protocol: "https",
        hostname: "**",
      },
    ],
  },
};

export default nextConfig;
