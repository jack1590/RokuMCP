/**
 * Tests must not depend on, or carry, the developer's real .env: importing the server loads it.
 * Drops every ROKU_* variable and sets a fake Cloud Device password for the RCE stub.
 */
export function isolateRokuEnv(): void {
  for (const k of Object.keys(process.env)) if (k.startsWith('ROKU_')) delete process.env[k];
  process.env.ROKU_RCE_PASSWORD = 'test-password';
}
