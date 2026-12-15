// One instance of an agent process, /processes/:id/instances/:pid
// (agent-processes-enabled, "The process and
// instance pages"), the page the process's dashboard links each instance to.
// Its version's diagram with the path it took, from the engine's
// /history/activity-instance (chat/bpmnPath.ts): green ran, amber interrupted
// by a timer, blue where it is now. Its Why card says, from the values each step gave variables
// (/history/detail, chat/bpmnWhy.ts), what it started with and which way each gateway went, as a sentence a
// person who doesn't read expressions can follow: the way taken, the values its condition read, and the condition
// in words (or the flow's documentation); one it can't put into words is in a closed Condition detail. Beside a pass
// that routed on an agent step's outcome, and on a line of its own for an agent step with one way on, is what that
// agent said about its choice (`termag process result --why`), labelled as its words and shown as plain text. Under
// it: its steps with what each set, variables, the records delivered to it, its agent attempts (each linking to the
// session it ran in, for someone who could open that session) and any open incidents. While it
// runs it is read again every POLL_MS, and the diagram is drawn again only when
// its steps change. Who sees it is the process page's rule (ProcessPage.tsx).
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, Navigate, useParams } from 'react-router-dom';
import { Button, Cell, Column, Disclosure, DisclosurePanel, Row, Tab, Table, TableBody, TableHeader, TabList, TabPanel, Tabs } from '@launchpad-ui/components';
import { FLAGS, useFlag } from '../../flags';
import { agentProcessPagesApi, type ProcessInstanceView } from '../../services/api';
import { BpmnBlock } from '../../chat/bpmnView';
import { graphOf, MARK_LABEL, runPath, stepMark, type ProcessGraph } from '../../chat/bpmnPath';
import { explainDecision, gatewayDecisions, setBySteps, whyLines, type AgentReason, type GatewayDecision, type WhyAttempt, type WhySeg, type WhyUpdate } from '../../chat/bpmnWhy';
import { chatHref } from '../../chat/simpleChat';
import { ChatError } from './TranscriptNotices';
import { ProcessShell } from './ProcessPage';
import { INSTANCE_STATE, processError, roleNote, when } from './processPageText';
import './automations/automations.css';
import './processPages.css';

/** A process whose BPMN isn't known: no flows or boundary events. */
const NO_GRAPH: ProcessGraph = { flows: [], boundaries: new Map() };

export const POLL_MS = 5000;

/** The prefix of the variables termag sets on an instance it starts (who started it, the record it came from). */
const TERMAG_VARIABLE = 'termag';

/** A value the Set column shows is cut here, with Show all for the rest; the Variables tab has every value whole. */
const SET_VALUE_CHARS = 40;

function Sentence({ segments }: { segments: WhySeg[] }) {
  return <>{segments.map((s, n) => s.kind === 'gateway' || s.kind === 'value' ? <strong key={n}>{s.text}</strong>
    : s.kind === 'flow' ? <em key={n}>{s.text}</em> : <React.Fragment key={n}>{s.text}</React.Fragment>)}</>;
}

/**
 * The session an attempt ran in, for someone who could open it (the server sends it only to them). It still opens
 * once the instance has ended and its sessions are archived.
 */
function SessionLink({ session, label }: { session: WhyAttempt['session']; label: string }) {
  if (!session) return null;
  return (
    <span className="ap-session">
      <Link to={chatHref(session.projectId, session.workstream)}>{label}</Link>
      {session.archived && <span className="chat-auto-dim"> (archived)</span>}
    </span>
  );
}

/**
 * What the agent said about its outcome: its own words, untrusted. React escapes the text; it is never read as
 * markdown or HTML, and a URL in it is not a link.
 */
function AgentSaid({ reason }: { reason: AgentReason }) {
  const a = reason.attempt;
  return (
    <div className="ap-why-said">
      <span className="ap-why-said-who">The {a.role} said:</span>{' '}
      <q className="ap-why-said-text">{a.why}</q>
      {a.session && <> <SessionLink session={a.session} label="Open its session" /></>}
    </div>
  );
}

/** One gateway pass: "Urgent? → expedite, because severity is high (this way is taken when …)", and what the agent it routed on said. */
function Decision({ d, reason }: { d: GatewayDecision; reason: AgentReason | null }) {
  const { segments, raw } = explainDecision(d);
  return (
    <li>
      <span className="ap-why-decision"><Sentence segments={segments} /></span>
      {raw.length > 0 && (
        <Disclosure className="ap-why-raw">
          <Button slot="trigger" variant="minimal" size="small">Condition</Button>
          <DisclosurePanel>{raw.map(c => <code key={c}>{c}</code>)}</DisclosurePanel>
        </Disclosure>
      )}
      {reason && <AgentSaid reason={reason} />}
    </li>
  );
}

/** An agent step with one way on that gave a reason: "Log ended with ok", and what it said. */
function StepReason({ name, reason }: { name: string; reason: AgentReason }) {
  return (
    <li>
      <span className="ap-why-decision"><strong>{name}</strong> ended with <em>{reason.attempt.outcome ?? 'no outcome'}</em></span>
      <AgentSaid reason={reason} />
    </li>
  );
}

/** One value set: `name = value`, a long value cut with Show all. */
function SetValue({ u }: { u: WhyUpdate }) {
  const [all, setAll] = useState(false);
  const long = u.value.length > SET_VALUE_CHARS || u.truncated;
  const shown = all || !long ? `${u.value}${u.truncated ? '…' : ''}` : `${u.value.slice(0, SET_VALUE_CHARS)}…`;
  return (
    <li>
      <code className="ap-value">{u.name} = {shown}</code>
      {long && u.value.length > SET_VALUE_CHARS && (
        <Button variant="minimal" size="small" className="ap-set-more" onPress={() => setAll(!all)}>{all ? 'Show less' : 'Show all'}</Button>
      )}
    </li>
  );
}

/** What a step set, or the instance started with: a short list. */
function SetValues({ updates }: { updates: WhyUpdate[] }) {
  return <ul className="ap-set">{updates.map(u => <SetValue key={u.id} u={u} />)}</ul>;
}

export function ProcessInstancePage() {
  const on = useFlag(FLAGS.agentProcesses, false);
  const { id = '', pid = '' } = useParams();
  if (!on) return <Navigate to="/" replace />;
  return <InstanceView key={`${id}/${pid}`} id={id} pid={pid} />;
}

function InstanceView({ id, pid }: { id: string; pid: string }) {
  const [data, setData] = useState<ProcessInstanceView | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Only the latest request's answer is applied: a slow older poll must not replace a newer snapshot.
  const latest = useRef(0);
  const load = useCallback(() => {
    const seq = ++latest.current;
    agentProcessPagesApi.instance(id, pid)
      .then(d => { if (seq === latest.current) { setData(d); setError(null); } })
      .catch(err => { if (seq === latest.current) setError(processError(err, 'Could not load this instance')); });
  }, [id, pid]);
  useEffect(() => { load(); }, [load]);
  const running = data?.instance.endedAt === null;
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(load, POLL_MS);
    return () => clearInterval(timer);
  }, [running, load]);

  const bpmn = data?.bpmn ?? null;
  const graph = useMemo(() => (bpmn ? graphOf(bpmn) : null), [bpmn]);
  const stepsKey = data ? JSON.stringify(data.steps.map(s => [s.id, s.endedAt, s.canceled])) : '';
  const steps = data?.steps;
  // Keyed on the steps, not the poll's new array: the diagram is drawn again only when the path moves.
  const path = useMemo(() => (graph && steps ? runPath(steps, graph) : null), [graph, stepsKey]);

  const updates = data?.updates;
  const instanceId = data?.instance.id ?? '';
  const set = useMemo(() => setBySteps(updates ?? [], steps ?? [], instanceId), [updates, stepsKey, instanceId]);
  const decisions = useMemo(() => (bpmn && steps && updates ? gatewayDecisions(bpmn, steps, updates) : []), [bpmn, stepsKey, updates]);
  const attempts = data?.attempts;
  const lines = useMemo(() => whyLines(decisions, steps ?? [], attempts ?? []), [decisions, stepsKey, attempts]);

  const p = data?.process;
  const i = data?.instance;
  // The process's own start values; termag's (termagStartedBy, termagRecordId, any termag*) are its bookkeeping.
  const startedWith = i ? (set.get(i.id) ?? []).filter(u => !u.name.startsWith(TERMAG_VARIABLE)) : [];
  const state = i ? INSTANCE_STATE[i.state] : null;
  return (
    <ProcessShell
      title={i ? i.businessKey ?? i.id : 'Instance'}
      chip={state && <span className="ap-chip" data-tone={state.tone}>{state.label}</span>}
    >
      {error && <div className="chat-auto-card"><ChatError text={error} onRetry={load} /></div>}
      {!data && !error && <div className="chat-auto-card"><p className="chat-auto-dim">Loading…</p></div>}
      {data && p && i && (
        <>
          <div className="chat-auto-card" role="region" aria-label="Path">
            <p className="chat-auto-dim ap-facts">
              <Link to={`/processes/${encodeURIComponent(p.id)}`}>{p.slug}</Link>
              {i.version !== null && <> · version {i.version}</>}
              {' '}· started {when(i.startedAt)}{i.endedAt && <> · ended {when(i.endedAt)}</>}
              {' '}· <code>{i.id}</code>
            </p>
            <p className="chat-auto-dim">{roleNote(data.role, data.canAct)}</p>
            {bpmn ? <BpmnBlock xml={bpmn} name={`${p.slug}.bpmn`} path={path} source={false} />
              : <p className="chat-auto-dim">This instance's version has no diagram to show.</p>}
            {data.stepsTruncated && <p className="chat-auto-warn">The path shows this instance's first 2,000 steps and the ones still open.</p>}
          </div>

          {(lines.length > 0 || startedWith.length > 0 || data.truncated.attempts) && (
            <div className="chat-auto-card" role="region" aria-label="Why">
              <h2>Why</h2>
              {startedWith.length > 0 && <div className="ap-why-start">Started with <SetValues updates={startedWith} /></div>}
              {lines.length > 0 && (
                <ul className="ap-list">
                  {lines.map(l => l.kind === 'decision'
                    ? <Decision key={l.decision.stepId} d={l.decision} reason={l.reason} />
                    : <StepReason key={l.reason.stepId} name={l.step.activityName ?? l.step.activityId} reason={l.reason} />)}
                </ul>
              )}
              {data.truncated.updates && <p className="chat-auto-warn">Only the first 2,000 values set are read, so later ones aren't shown.</p>}
              {data.truncated.attempts && <p className="chat-auto-warn">Only the newest 200 attempts are read, so the reasons older steps gave aren't shown.</p>}
            </div>
          )}

          {data.incidents.length > 0 && (
            <div className="chat-auto-card" role="region" aria-label="Incidents">
              <h2>Needs attention</h2>
              <ul className="ap-list">
                {data.incidents.map(n => (
                  <li key={n.id}><strong>{n.activityId}</strong>: {n.message} <span className="chat-auto-dim">({n.kind}, {when(n.createdAt)})</span></li>
                ))}
              </ul>
            </div>
          )}

          <div className="chat-auto-card" role="region" aria-label="Details">
            <Tabs className="ap-tabs">
              <TabList aria-label="Instance details">
                <Tab id="steps">Steps ({data.steps.length}{data.stepsTruncated && '+'})</Tab>
                <Tab id="variables">Variables ({data.variables.length}{data.truncated.variables && '+'})</Tab>
                <Tab id="records">Records ({data.records.length}{data.truncated.records && '+'})</Tab>
                <Tab id="attempts">Attempts ({data.attempts.length}{data.truncated.attempts && '+'})</Tab>
              </TabList>
              <TabPanel id="steps">
                {data.stepsTruncated && <p className="chat-auto-warn">Showing the first 2,000 steps and the ones still open.</p>}
                {data.truncated.updates && <p className="chat-auto-warn">The Set column shows the first 2,000 values set, so later ones aren't shown.</p>}
                <Table aria-label="Steps" className="ap-table">
                  <TableHeader>
                    <Column isRowHeader>Step</Column>
                    <Column>Type</Column>
                    <Column>Path</Column>
                    <Column>Set</Column>
                    <Column>Started</Column>
                    <Column>Ended</Column>
                  </TableHeader>
                  <TableBody renderEmptyState={() => <span className="chat-auto-dim">No steps yet.</span>}>
                    {data.steps.map(s => {
                      const mark = stepMark(s, data.steps, graph ?? NO_GRAPH);
                      return (
                        <Row key={s.id} id={s.id}>
                          <Cell>{s.activityName ?? s.activityId}</Cell>
                          <Cell>{s.activityType}</Cell>
                          <Cell><span className={`bpmnv-swatch ap-swatch-${mark}`} aria-hidden="true" /> {MARK_LABEL[mark]}</Cell>
                          <Cell>{set.has(s.id) ? <SetValues updates={set.get(s.id)!} /> : '—'}</Cell>
                          <Cell>{when(s.startedAt)}</Cell>
                          <Cell>{s.endedAt ? when(s.endedAt) : '—'}</Cell>
                        </Row>
                      );
                    })}
                  </TableBody>
                </Table>
              </TabPanel>
              <TabPanel id="variables">
                {data.truncated.variables && <p className="chat-auto-warn">Showing the first 500 variables.</p>}
                <Table aria-label="Variables" className="ap-table">
                  <TableHeader>
                    <Column isRowHeader>Name</Column>
                    <Column>Type</Column>
                    <Column>Value</Column>
                  </TableHeader>
                  <TableBody renderEmptyState={() => <span className="chat-auto-dim">No variables.</span>}>
                    {data.variables.map(v => (
                      <Row key={v.id} id={v.id}>
                        <Cell><code>{v.name}</code></Cell>
                        <Cell>{v.type}</Cell>
                        <Cell><code className="ap-value">{v.value}{v.truncated && '…'}</code></Cell>
                      </Row>
                    ))}
                  </TableBody>
                </Table>
              </TabPanel>
              <TabPanel id="records">
                {data.truncated.records && <p className="chat-auto-warn">Showing the newest 200 records.</p>}
                <Table aria-label="Records" className="ap-table">
                  <TableHeader>
                    <Column isRowHeader>Record</Column>
                    <Column>Kind</Column>
                    <Column>From</Column>
                    <Column>Delivery</Column>
                    <Column>Received</Column>
                  </TableHeader>
                  <TableBody renderEmptyState={() => <span className="chat-auto-dim">No records were delivered to this instance.</span>}>
                    {data.records.map(r => (
                      <Row key={r.id} id={r.id}>
                        <Cell>{r.summary || r.id}{r.keys.length > 0 && <span className="chat-auto-dim"> · {r.keys.join(', ')}</span>}</Cell>
                        <Cell>{r.kind} ({r.direction})</Cell>
                        <Cell>{r.producer} <span className="chat-auto-dim">({r.trust})</span></Cell>
                        <Cell>{r.delivery.messageName}: {r.delivery.result}</Cell>
                        <Cell>{when(r.receivedAt)}</Cell>
                      </Row>
                    ))}
                  </TableBody>
                </Table>
              </TabPanel>
              <TabPanel id="attempts">
                {data.truncated.attempts && <p className="chat-auto-warn">Showing the newest 200 attempts.</p>}
                <Table aria-label="Attempts" className="ap-table">
                  <TableHeader>
                    <Column isRowHeader>Step</Column>
                    <Column>Role</Column>
                    <Column>State</Column>
                    <Column>Outcome</Column>
                    <Column>Session</Column>
                    <Column>Started</Column>
                    <Column>Finished</Column>
                  </TableHeader>
                  <TableBody renderEmptyState={() => <span className="chat-auto-dim">No agent attempts.</span>}>
                    {data.attempts.map(a => (
                      <Row key={a.id} id={a.id}>
                        <Cell>{a.activityId} <span className="chat-auto-dim">({a.topic})</span></Cell>
                        <Cell>{a.role} v{a.roleVersion}</Cell>
                        <Cell>{a.state}</Cell>
                        <Cell>
                          <div className="ap-outcome">
                            {a.outcome ?? '—'}
                            {a.why && <div className="ap-why-said"><span className="ap-why-said-who">The {a.role} said:</span> <q className="ap-why-said-text">{a.why}</q></div>}
                          </div>
                        </Cell>
                        <Cell>{a.session ? <SessionLink session={a.session} label="Open" /> : <span className="chat-auto-dim">—</span>}</Cell>
                        <Cell>{when(a.startedAt)}</Cell>
                        <Cell>{a.finishedAt ? when(a.finishedAt) : '—'}</Cell>
                      </Row>
                    ))}
                  </TableBody>
                </Table>
              </TabPanel>
            </Tabs>
          </div>
        </>
      )}
    </ProcessShell>
  );
}
