/**
 * How index.ts starts the hello's capability bound (services/helloCapabilitiesLimit.ts):
 * the watcher before the flag client exists, and the refresh it returns
 * once initFeatureFlags settles. The second half is what a client that is
 * ready inside `init` needs, since its `ready` event fires before any listener
 * (the e2e stack's TestData client: a 600-capability hello was cut at 512
 * with the flag at 1024 until this read was added).
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import ts from 'typescript';
import { afterAll, describe, expect, it } from 'vitest';
import { closeFeatureFlags, initFeatureFlags } from './services/featureFlags';
import { maxCapabilitiesNow, resetMaxCapabilitiesForTest, watchMaxCapabilities } from './services/helloCapabilitiesLimit';
import { MAX_CAPABILITIES } from './services/agentHello';

// Parsed, not pattern-matched: comments, formatting, log text and missing
// semicolons don't change what the checks below see.
const file = ts.createSourceFile('index.ts', readFileSync(join(__dirname, 'index.ts'), 'utf8'), ts.ScriptTarget.Latest, true);
const nodes: ts.Node[] = [];
(function visit(n: ts.Node) { nodes.push(n); ts.forEachChild(n, visit); })(file);

const callsOf = (name: string) => nodes.filter((n): n is ts.CallExpression =>
  ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === name);

/** The methods chained onto `call` (`call.a(x).b(y)`), in order, with their arguments. */
function chainedOnto(call: ts.CallExpression): { method: string; args: readonly ts.Expression[] }[] {
  const chain: { method: string; args: readonly ts.Expression[] }[] = [];
  let n: ts.Node = call;
  while (ts.isPropertyAccessExpression(n.parent) && n.parent.expression === n
    && ts.isCallExpression(n.parent.parent) && n.parent.parent.expression === n.parent) {
    chain.push({ method: n.parent.name.text, args: n.parent.parent.arguments });
    n = n.parent.parent;
  }
  return chain;
}

describe('the capability bound at startup', () => {
  it('index.ts watches before initFeatureFlags and runs the returned refresh when that call settles', () => {
    const watches = callsOf('watchMaxCapabilities').filter(c => c.arguments.length === 1
      && ts.isIdentifier(c.arguments[0]) && c.arguments[0].text === 'reapplyCapabilityBound');
    expect(watches, 'index.ts no longer calls watchMaxCapabilities(reapplyCapabilityBound) once: update this check').toHaveLength(1);
    const watch = watches[0];
    expect(ts.isVariableDeclaration(watch.parent) && ts.isIdentifier(watch.parent.name),
      'the refresh watchMaxCapabilities returns is no longer kept in a variable').toBe(true);
    const refresh = ((watch.parent as ts.VariableDeclaration).name as ts.Identifier).text;

    const inits = callsOf('initFeatureFlags');
    // One flag-source init: a second would make a second client.
    expect(inits).toHaveLength(1);
    expect(watch.getStart(), 'the watcher must be registered before the client is made').toBeLessThan(inits[0].getStart());
    const runsRefresh = chainedOnto(inits[0]).some(({ method, args }) =>
      method === 'finally' && args.length === 1 && ts.isIdentifier(args[0]) && args[0].text === refresh);
    expect(runsRefresh, `the initFeatureFlags() call no longer ends in .finally(${refresh})`).toBe(true);
  });

  describe('with the real flag module, in override mode', () => {
    const env = { ...process.env };
    afterAll(async () => {
      await closeFeatureFlags();
      process.env = env;
      resetMaxCapabilitiesForTest();
    });

    it("ends on the served bound when the startup sequence is index.ts's", async () => {
      delete process.env.APP_SDK_KEY;
      process.env.AUTH_MODE = 'local';
      process.env.TERMAG_FLAGS = JSON.stringify({ 'agent-hello-max-capabilities': 1024 });
      resetMaxCapabilitiesForTest();
      const moves: number[] = [];

      const refresh = watchMaxCapabilities(bound => { moves.push(bound); });
      expect(maxCapabilitiesNow()).toBe(MAX_CAPABILITIES);
      await initFeatureFlags().finally(refresh);
      await new Promise(r => setTimeout(r, 20));

      expect(maxCapabilitiesNow()).toBe(1024);
      expect(moves).toEqual([1024]);
    });
  });
});
