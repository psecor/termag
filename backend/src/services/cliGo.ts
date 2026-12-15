/**
 * The cli-go step's names, in a module that imports nothing. credentialDelivery.ts reads the
 * capability while it loads (its GATED table), and is in a cycle with cliGoDelivery.ts through
 * agentRegistry.ts: exported from there, the value could still be initializing when it is read,
 * leaving cli-go ungated (cliGoDelivery.imports.test.ts; bazelCache.ts is the same for bazel-cache).
 */
export const CLI_GO_CAPABILITY = 'cli-go-v1';
/**
 * The box takes `fallback` in the cli-go apply: with it, a checkout whose key CI hasn't built
 * on main's history installs main's newest build (deploy/termag-cli-go-install --ancestor-ok). An agent
 * without it gets no `fallback`, and its box stays exact-only, as a laptop without fallback=1 does.
 */
export const CLI_GO_FALLBACK_CAPABILITY = 'cli-go-fallback-v1';
export const CLI_GO_FLAG = 'box-cli-go-enabled';
/** The per-person opt-in for laptops (services/cliGoLaptop.ts), separate from the boxes'. */
export const CLI_GO_LAPTOP_FLAG = 'laptop-cli-go-enabled';
