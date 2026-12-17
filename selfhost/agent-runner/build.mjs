// Bundles the Agent runner into .agent-runner/main.mjs.
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
// tsx ships the esbuild it uses; the app has no direct dependency on it.
const { build } = createRequire(
  createRequire(path.join(root, "package.json")).resolve("tsx"),
)("esbuild");

await build({
  absWorkingDir: root,
  entryPoints: ["selfhost/agent-runner/main.ts"],
  outfile: ".agent-runner/main.mjs",
  bundle: true,
  platform: "node",
  // Some app modules call require() lazily.
  banner: {
    js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
  },
  target: "node22",
  format: "esm",
  jsx: "automatic",
  keepNames: true,
  sourcemap: true,
  packages: "external",
  logLevel: "warning",
  define: { "process.env.NEXT_RUNTIME": '"nodejs"' },
  plugins: [
    {
      name: "local-runtime",
      setup(build) {
        build.onResolve({ filter: /^@trigger\.dev\/sdk$/ }, () => ({
          path: path.join(root, "selfhost/agent-runner/sdk.ts"),
        }));
        // Next.js declares no exports map, so Node needs the file extension.
        build.onResolve({ filter: /^next\/[\w/-]+$/ }, ({ path }) => ({
          path: `${path}.js`,
          external: true,
        }));
        // Next.js provides this marker package; outside Next it is empty.
        build.onResolve({ filter: /^server-only$/ }, () => ({
          path: "server-only",
          namespace: "empty",
        }));
        build.onLoad({ filter: /.*/, namespace: "empty" }, () => ({
          contents: "",
        }));
      },
    },
  ],
});
