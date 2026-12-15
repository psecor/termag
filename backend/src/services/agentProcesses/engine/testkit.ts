/**
 * The opt-in harness for tests against a real Operaton, like
 * TERMAG_TEST_PG_URL for Postgres. Set TERMAG_TEST_OPERATON_URL to the
 * engine's base URL with the REST user's credentials in it
 * (`http://termag:<password>@127.0.0.1:18080`; `make operaton-up` prints the
 * line to export). Without it, suites skip:
 * `describe.skipIf(!operatonTestConfigured)`. Not imported by the app.
 *
 * Each suite works in its own tenant, so suites run in parallel against one
 * engine; `cleanup` deletes that tenant's deployments with their instances
 * and history.
 */
import { randomBytes } from 'node:crypto';
import { OperatonClient } from './client';

const raw = process.env.TERMAG_TEST_OPERATON_URL;

export const operatonTestConfigured = Boolean(raw);

/** The client and tenant for one suite; only call it when `operatonTestConfigured`. */
export function operatonTestEngine(suite: string): { engine: OperatonClient; tenantId: string; cleanup: () => Promise<void> } {
  if (!raw) throw new Error('TERMAG_TEST_OPERATON_URL is not set');
  const url = new URL(raw);
  const user = decodeURIComponent(url.username) || 'termag';
  const password = decodeURIComponent(url.password) || process.env.OPERATON_REST_PASSWORD || '';
  url.username = ''; url.password = '';
  const path = url.pathname.replace(/\/+$/, '');
  url.pathname = path.endsWith('/engine-rest') ? path : `${path}/engine-rest`;
  const engine = new OperatonClient({ restUrl: url.toString().replace(/\/+$/, ''), user, password });
  // Tenant ids are engine ids: letters, digits and _ only.
  const tenantId = `t_${suite.replace(/[^A-Za-z0-9]/g, '_')}_${randomBytes(4).toString('hex')}`;
  const cleanup = async () => {
    for (const d of await engine.listDeployments({ tenantIdIn: [tenantId] })) await engine.deleteDeployment(d.id, { cascade: true });
  };
  return { engine, tenantId, cleanup };
}
