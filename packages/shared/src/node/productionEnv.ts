/**
 * Startup guard for production (card S3-03). Each service's config has dev defaults so that
 * `npm run dev` works with no .env; in production those defaults must never be used. This
 * refuses to start unless every named variable is set explicitly, is not a placeholder from
 * .env.example, and does not carry the dev database password.
 */

const PLACEHOLDER = /^(dev-only|change-me)/;
const DEV_PASSWORD = "pcs_dev_password";

/** The names among `keys` that are unset, empty, or a dev/placeholder value. */
export function unsafeProductionEnv(env: NodeJS.ProcessEnv, keys: readonly string[]): string[] {
  return keys.filter((key) => {
    const value = env[key]?.trim();
    return !value || PLACEHOLDER.test(value) || value.includes(DEV_PASSWORD);
  });
}

/** Throw a readable error naming every bad variable, when NODE_ENV is production. */
export function assertProductionEnv(
  service: string,
  env: NodeJS.ProcessEnv,
  keys: readonly string[],
): void {
  if (env.NODE_ENV !== "production") return;
  const bad = unsafeProductionEnv(env, keys);
  if (bad.length > 0) {
    throw new Error(
      `Invalid ${service} configuration: set a real value for ${bad.join(", ")} in production.`,
    );
  }
}
