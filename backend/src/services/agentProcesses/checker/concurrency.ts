// Which flow nodes of one process can be active at the same time. Used by the session-key rule: a
// termag session takes one turn at a time, so two agent steps that share a `termag.sessionKey` must
// never be able to run in parallel (decisions.md, 2026-12-08).
//
// The analysis is conservative. A fork makes the nodes on its different branches parallel until the
// branches join again. Forks are:
//   - a parallel or inclusive gateway with more than one outgoing flow;
//   - any other activity or event with more than one outgoing flow (BPMN's implicit split);
//   - a non-interrupting boundary event: its path runs while the host is still active, and when it can
//     fire more than once (a timer cycle, a message) its path can also run alongside itself.
// A join is proved only when it is a gateway of the matching kind (a parallel join for a parallel
// fork, an inclusive join for an inclusive one), it is reachable only from the fork's branches, the
// branches don't merge before it, no branch loops back to the fork, and no branch reaches anything
// after the join except through it; for an inclusive join, every node on a branch can still reach it. When no such join is found,
// everything reachable from each branch is treated as parallel with everything reachable from the
// others, and the finding says it couldn't be proved, rather than passing.

export interface ConcNode {
  id: string;
  /** moddle type, e.g. 'bpmn:ParallelGateway'. */
  type: string;
  /** Boundary events: the host activity's id. */
  attachedTo?: string;
  /** Boundary events: false for non-interrupting. */
  cancelActivity?: boolean;
  /** Boundary events: can fire more than once while the host is active. */
  repeats?: boolean;
}
export interface ConcFlow {
  source: string;
  target: string;
  conditional: boolean;
  /** The source's default flow: it runs only when none of the source's other flows does. */
  isDefault?: boolean;
}
export interface ConcGraph { nodes: ConcNode[]; flows: ConcFlow[] }

// Exclusive and event-based gateways are not forks: only one of their branches ever runs, so steps on
// different branches may share a session key (decisions.md, 2026-12-08).
export type ForkKind = 'parallel gateway' | 'inclusive gateway' | 'implicit split' | 'non-interrupting boundary event';

export interface ParallelFinding {
  a: string;
  b: string;
  /** The fork that puts them on different branches. */
  fork: string;
  forkKind: ForkKind;
  /** `joined`: proved parallel, before a matching join. `unproved`: no matching join was found. */
  proof: 'joined' | 'unproved';
  /** The join that closed the fork, when there is one. */
  join?: string;
}

const isEnd = (t: string) => t === 'bpmn:EndEvent';

export function parallelPairs(graph: ConcGraph, candidates: ReadonlySet<string>): ParallelFinding[] {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const succ = new Map<string, string[]>(graph.nodes.map((n) => [n.id, []]));
  const incoming = new Map<string, ConcFlow[]>(graph.nodes.map((n) => [n.id, []]));
  for (const f of graph.flows) {
    if (!byId.has(f.source) || !byId.has(f.target)) continue;
    succ.get(f.source)!.push(f.target);
    incoming.get(f.target)!.push(f);
  }
  // A boundary event is reached from its host: the host's token can leave through it.
  for (const n of graph.nodes) if (n.attachedTo && succ.has(n.attachedTo)) succ.get(n.attachedTo)!.push(n.id);

  const outFlows = (id: string) => graph.flows.filter((f) => f.source === id && byId.has(f.target));

  const reach = (starts: string[], stop?: string, skip?: string): Set<string> => {
    const seen = new Set<string>();
    const queue = starts.filter((s) => s !== stop && s !== skip);
    for (const s of queue) seen.add(s);
    while (queue.length) {
      const n = queue.shift()!;
      for (const m of succ.get(n) ?? []) {
        if (m === stop || m === skip || seen.has(m)) continue;
        seen.add(m);
        queue.push(m);
      }
    }
    return seen;
  };

  const findings = new Map<string, ParallelFinding>();
  const record = (regions: Set<string>[], f: Omit<ParallelFinding, 'a' | 'b'>) => {
    for (let i = 0; i < regions.length; i++) {
      for (let j = i + 1; j < regions.length; j++) {
        for (const a of regions[i]) {
          if (!candidates.has(a)) continue;
          for (const b of regions[j]) {
            if (!candidates.has(b)) continue;
            const [x, y] = a <= b ? [a, b] : [b, a];
            const key = `${x}\u0000${y}`;
            // Keep the first, and prefer a proved finding over an unproved one.
            const prev = findings.get(key);
            if (!prev || (prev.proof === 'unproved' && f.proof === 'joined')) findings.set(key, { a: x, b: y, ...f });
          }
        }
      }
    }
  };

  // Is `join` a proper join for `fork` whose branches start at `starts`? Returns the regions if so.
  const tryJoin = (fork: string, starts: string[], join: string, joinType: string, fallback: string[]): Set<string>[] | null => {
    if (byId.get(join)?.type !== joinType) return null;
    const regions = starts.map((s) => reach([s], join));
    const all = new Set<string>();
    for (const r of regions) {
      if (r.has(fork)) return null; // a branch loops back to the fork before joining
      for (const n of r) {
        if (isEnd(byId.get(n)!.type)) continue;
        if (all.has(n)) return null; // branches merge before the join
        all.add(n);
      }
    }
    // The default branch runs instead of the others, so its tokens reach the join from inside the fork.
    const fallbackSide = reach(fallback, join);
    for (const f of incoming.get(join) ?? []) {
      if (!all.has(f.source) && !fallbackSide.has(f.source) && f.source !== fork) return null; // the join also counts tokens from elsewhere
    }
    // A branch that reaches what follows the join without passing it (an exclusive gateway's bypass)
    // runs beside the join's own token. The walk stops at the fork: a loop from after the join back to
    // the fork, or to before it, starts the whole block again, one run at a time.
    const after = reach(succ.get(join) ?? [], fork);
    for (const n of all) if (after.has(n)) return null;
    // An inclusive join doesn't wait for a token that can no longer reach it, so a branch that can leave
    // without reaching it (an exclusive gateway's other way out) runs beside what follows the join. A
    // parallel join waits for every branch, so nothing after it runs beside a branch that left.
    if (joinType === 'bpmn:InclusiveGateway') {
      const toJoin = new Set<string>([join]);
      const queue = [join];
      while (queue.length) {
        const x = queue.shift()!;
        for (const f of incoming.get(x) ?? []) if (!toJoin.has(f.source)) { toJoin.add(f.source); queue.push(f.source); }
      }
      for (const n of all) if (!toJoin.has(n)) return null;
    }
    return regions;
  };

  for (const n of graph.nodes) {
    // Non-interrupting boundary events: the host stays active while the event's path runs.
    if (n.type === 'bpmn:BoundaryEvent' && n.cancelActivity === false && n.attachedTo && byId.has(n.attachedTo)) {
      const host = [n.attachedTo];
      const hostSide = reach(host, undefined, n.id);
      const eventSide = reach(outFlows(n.id).map((f) => f.target));
      const base = { fork: n.id, forkKind: 'non-interrupting boundary event' as const, proof: 'unproved' as const };
      record([hostSide, eventSide], base);
      if (n.repeats) record([eventSide, eventSide], base);
      // Its outgoing flows can also split it, like any other element's: no `continue`.
    }

    // A default flow runs only when no other flow does, so it is never a branch beside them.
    const every = outFlows(n.id);
    const outs = n.type === 'bpmn:ParallelGateway' ? every : every.filter((f) => !f.isDefault);
    const fallback = every.filter((f) => !outs.includes(f)).map((f) => f.target);
    if (outs.length < 2) continue;
    const starts = outs.map((f) => f.target);
    let kind: ForkKind;
    let joinType: string;
    if (n.type === 'bpmn:ExclusiveGateway' || n.type === 'bpmn:EventBasedGateway' || n.type === 'bpmn:ComplexGateway') continue;
    if (n.type === 'bpmn:ParallelGateway') { kind = 'parallel gateway'; joinType = 'bpmn:ParallelGateway'; }
    else if (n.type === 'bpmn:InclusiveGateway') { kind = 'inclusive gateway'; joinType = 'bpmn:InclusiveGateway'; }
    else {
      kind = 'implicit split';
      joinType = outs.some((f) => f.conditional) ? 'bpmn:InclusiveGateway' : 'bpmn:ParallelGateway';
    }

    // Candidate joins, nearest first: nodes reachable from every branch.
    const order: string[] = [];
    {
      const seen = new Set<string>(starts);
      const queue = [...starts];
      while (queue.length) {
        const x = queue.shift()!;
        order.push(x);
        for (const m of succ.get(x) ?? []) if (!seen.has(m) && m !== n.id) { seen.add(m); queue.push(m); }
      }
    }
    const branchReach = starts.map((s) => reach([s]));
    const common = order.filter((x) => branchReach.every((r) => r.has(x)));

    let done = false;
    for (const j of common) {
      const regions = tryJoin(n.id, starts, j, joinType, fallback);
      if (!regions) continue;
      record(regions, { fork: n.id, forkKind: kind, proof: 'joined', join: j });
      done = true;
      break;
    }
    if (!done) record(branchReach, { fork: n.id, forkKind: kind, proof: 'unproved' });
  }

  return [...findings.values()];
}
