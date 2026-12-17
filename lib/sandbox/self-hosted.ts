import {
  connectionMatchesPreference,
  environmentPreference,
  type EnvironmentConnection,
} from "./environment";

/**
 * A personal install runs Agent commands in one sandbox container on the same
 * server instead of a cloud sandbox. It connects like a user's own computer,
 * and gets a new connection ID each time it reconnects, so a saved or missing
 * choice falls back to the newest connected computer.
 */
export const SELF_HOSTED_SANDBOX =
  process.env.NEXT_PUBLIC_SELF_HOSTED_SANDBOX === "true";

export function resolveSelfHostedPreference(
  preference: string | undefined,
  connections: readonly EnvironmentConnection[] | undefined,
): string | undefined {
  if (!connections?.length) return preference;
  if (
    preference &&
    connections.some((connection) =>
      connectionMatchesPreference(connection, preference),
    )
  )
    return preference;
  const newest = connections.reduce((a, b) =>
    (b.createdAt ?? 0) > (a.createdAt ?? 0) ? b : a,
  );
  return environmentPreference(newest);
}
