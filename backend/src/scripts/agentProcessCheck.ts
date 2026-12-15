// `npm run agent-processes:check -- [--topics a,b] [--layout out.bpmn] file.bpmn...` (from backend/)
// Runs the checker on each file, the way the spike's `node tools/check.mjs` did. Exit 1 on any violation.
// For demos and by hand; nothing in the orchestrator runs it.
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

/** Whether two paths name one file: the same path, or (when both exist) the same device and inode. */
function sameFile(a: string, b: string): boolean {
  if (resolve(a) === resolve(b)) return true;
  if (!existsSync(a) || !existsSync(b)) return false;
  const x = statSync(a), y = statSync(b);
  return x.dev === y.dev && x.ino === y.ino;
}
import { checkBpmn, formatViolations } from '../services/agentProcesses/checker/check';
import { ensureDiagram } from '../services/agentProcesses/checker/layout';

export async function main(argv: string[]): Promise<number> {
  let topics: string[] = [];
  let layoutOut: string | undefined;
  const files: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--topics') topics = (argv[++i] ?? '').split(',').filter(Boolean);
    else if (argv[i] === '--layout') layoutOut = argv[++i];
    else files.push(argv[i]);
  }
  if (!files.length) { console.error('usage: agentProcessCheck.ts [--topics a,b] [--layout out.bpmn] file.bpmn...'); return 2; }
  if (layoutOut && (files.length > 1 || files.some((f) => sameFile(f, layoutOut!)))) {
    console.error('--layout writes one file: give it one input, and an output that is not the input');
    return 2;
  }
  let failed = false;
  for (const f of files) {
    const xml = readFileSync(f, 'utf8');
    const r = await checkBpmn(xml, { knownTopics: topics });
    console.log(formatViolations(r, f));
    failed ||= !r.ok;
    if (layoutOut) {
      const l = await ensureDiagram(xml);
      writeFileSync(layoutOut, l.xml);
      console.log(`  layout: diagram ${l.diagram} (${l.nodes} nodes, ${l.boundaries} boundary events, ${l.flows} flows) -> ${layoutOut}`);
    }
  }
  return failed ? 1 : 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((c) => process.exit(c), (e) => { console.error(e); process.exit(2); });
}
