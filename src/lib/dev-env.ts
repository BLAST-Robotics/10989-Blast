// `astro dev` puts the values from a local .env file on import.meta.env but not on process.env, and the membership API reads
// process.env (where Vercel puts its settings on the live site). This copies them across, in development only; a value that is
// already in process.env always wins. In a production build the dev flag is false, so this does nothing.
// Keep the names of the real settings out of this file: Astro copies the build-time value of any private variable whose name
// appears in a file that uses import.meta.env straight into the built code, which would put a password in the bundle.
export function loadDevEnv(): void {
  if (!import.meta.env.DEV) return;
  for (const [key, value] of Object.entries(import.meta.env)) {
    if (typeof value === 'string' && process.env[key] === undefined) process.env[key] = value;
  }
}
