/**
 * Compares BOX_BYPASS_PATH_PATTERNS (boxRoutes.ts) with terraform's
 * `agent_bypass_path_patterns`, so a route author sees before merge whether the
 * front layer lets boxes reach their route (gotcha `box-routes-alb-bypass`).
 *
 *   npm run box-routes:check                      # terraform's main, through gh
 *   npm run box-routes:check -- <agent_alb.tf>    # a checkout (a branch, a PR)
 *
 * Exits 1 when termag expects a pattern terraform lacks, or terraform has one
 * termag doesn't list; 2 when it can't read terraform's file.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { BOX_BYPASS_PATH_PATTERNS, bypassDrift, parseTerraformBypassPatterns } from '../boxRoutes';

const TF_PATH = 'projects/termag/root-modules/orchestrator/agent_alb.tf';

function terraformFile(arg: string | undefined): { hcl: string; from: string } {
  if (arg) return { hcl: readFileSync(arg, 'utf8'), from: arg };
  const hcl = execFileSync('gh', ['api', '-H', 'Accept: application/vnd.github.raw', `repos/example-org/terraform/contents/${TF_PATH}`], { encoding: 'utf8' });
  return { hcl, from: `example-org/terraform main:${TF_PATH}` };
}

function main(): number {
  let file: { hcl: string; from: string };
  try {
    file = terraformFile(process.argv[2]);
  } catch (err) {
    console.error(`box-routes: could not read terraform's ${TF_PATH}: ${(err as Error).message.split('\n')[0]}`);
    return 2;
  }
  const terraform = parseTerraformBypassPatterns(file.hcl);
  if (!terraform) {
    console.error(`box-routes: no agent_bypass_path_patterns list in ${file.from}`);
    return 2;
  }
  const { missingInTerraform, unknownToTermag } = bypassDrift(terraform, BOX_BYPASS_PATH_PATTERNS);
  for (const p of missingInTerraform) console.log(`missing in terraform: ${p} (boxes get a 403 on it until agent_alb.tf lists it)`);
  for (const p of unknownToTermag) console.log(`not in BOX_BYPASS_PATH_PATTERNS: ${p}`);
  if (missingInTerraform.length || unknownToTermag.length) return 1;
  console.log(`box-routes: ${terraform.length} patterns, the same in termag and ${file.from}`);
  return 0;
}

process.exitCode = main();
