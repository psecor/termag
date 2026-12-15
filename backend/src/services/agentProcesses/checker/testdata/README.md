# Checker fixtures

From the T7 engine spike, with two
renames and nothing else changed:

- the spike's `operaton:topic="step.*"` becomes plan-v2's `op.*`
  (`sed 's/operaton:topic="step\./operaton:topic="op./g'`);
- its extension properties `role`, `outcomes`, `tier` and `outsideCheck` become `termag.role` and so on
  (`sed -E 's/<operaton:property name="(role|outcomes|tier|outsideCheck)"/<operaton:property name="termag.\1"/g'`),
  the only form the checker accepts (decisions.md, 2026-12-08).

- `spike-definition.bpmn`: the spike's `definition.bpmn` (laid out, with DI). Passes.
- `spike-definition.nodi.bpmn`: the spike's `src/definition.nodi.bpmn`, as the model wrote it. Passes.
- `mutant-*.bpmn`: the spike's `mutants/`, each failing with the rule the spike's report shows.

The session-key fixtures are new, one small process each. The comment at the top of each says
whether it passes and why:

- `session-pass-*.bpmn` pass;
- `session-fail-*.bpmn` fail the `session-key` rule.

Their agent steps each declare one outcome and flow straight on, so every one of them deploys (the
session-key rule is termag's, not the engine's).

The deploy fixtures are new too. Each was deployed to Operaton 2.2.2 (`POST
/engine-rest/deployment/create` on the `operaton/operaton:2.2.2` image), and its header holds the
response:

- `deploy-fail-*.bpmn` are refused, and fail the checker's `deploy` rule on the element named in
  `check.test.ts` and nothing else (apart from the `outcomes` rule on the single-outcome gateway);
- `deploy-pass.bpmn` deploys, and passes: the allowed shapes next to each refused one.
