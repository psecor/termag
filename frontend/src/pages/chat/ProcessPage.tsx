// An agent process's page, /processes/:id (agent-processes-enabled):
// the definition
// (its deployed version's diagram, a link to its folder in the project's files), its versions, and
// its newest instances, each linking to its instance page. The process's
// project members see it; editors and owners also get Start instance, and a
// viewer is told they can look but not act. A version waiting for approval is
// listed above them: to a person who may approve it, drawn with what it changes
// (the approve route's preview) and an Approve that confirms it; to anyone else,
// with why they can't. Anyone else gets the same "not
// found" as a process that doesn't exist (GET /api/agent-processes/:id/overview).
import React, { useCallback, useEffect, useState } from 'react';
import { Link, Navigate, useNavigate, useParams } from 'react-router-dom';
import { Button, Cell, Column, Row, Table, TableBody, TableHeader, ToggleButton } from '@launchpad-ui/components';
import { diffSummary, summaryText } from '../../chat/bpmnDiff';
import { LP_THEME } from '../../launchpad/theme';
import { FLAGS, useFlag } from '../../flags';
import { agentProcessPagesApi, approveProcessVersion, startProcessInstance, type ProcessApproval, type ProcessOverview, type ProcessPageVersion } from '../../services/api';
import { BpmnBlock } from '../../chat/bpmnView';
import { folderHref } from '../../chat/openItems';
import { ChatHistoryButton } from './chatChrome';
import { ChatNavButtons } from './ChatNavButtons';
import { ChatError } from './TranscriptNotices';
import { fileRoute, INSTANCE_STATE, processError, roleNote, when } from './processPageText';
import './automations/automations.css';
import './processPages.css';
import { PaneInboxBell } from './InboxBell';

/** The chat header and the cards under it, as the automation and environment pages have them. */
export function ProcessShell({ title, chip, actions, children }: { title: string; chip?: React.ReactNode; actions?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className={`chat-view ${LP_THEME}`}>
      <section className="chat-conv">
        <header className="chat-header">
          <ChatHistoryButton />
          <ChatNavButtons />
          <div className="chat-title">
            <span className="chat-title-name">{title}</span>
            {chip}
          </div>
          <div className="chat-header-actions">{actions}<PaneInboxBell /></div>
        </header>
        <div className="chat-auto-page ap-page">{children}</div>
      </section>
    </div>
  );
}

/** One line of the diff: its counts per pool ("resolve-alert: 14 steps, 6 gateways"), with the ids behind a toggle. */
function DiffLine({ label, ids, xmls }: { label: string; ids: string[]; xmls: Array<string | null> }) {
  const [open, setOpen] = useState(false);
  if (ids.length === 0) return null;
  const groups = diffSummary(ids, xmls);
  return (
    <li className="ap-diff-line">
      {label}: {groups.map((g, n) => <React.Fragment key={g.pool ?? ''}>{n > 0 && '; '}{g.pool ? `${g.pool}: ` : groups.length > 1 ? 'across pools: ' : ''}{summaryText(g)}</React.Fragment>)}
      {' '}<ToggleButton size="small" isSelected={open} onChange={setOpen}>{open ? 'Hide ids' : 'Show ids'}</ToggleButton>
      {open && (
        <ul className="ap-list">
          {groups.map(g => (
            <li key={g.pool ?? ''}>
              {g.pool ? `${g.pool}: ` : groups.length > 1 ? 'across pools: ' : ''}{g.ids.map((id, n) => <React.Fragment key={id}>{n > 0 && ', '}<code>{id}</code></React.Fragment>)}
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

/**
 * One version waiting for approval: its preview and Approve for a person who may approve it, else why not. The preview
 * is of the version's changes against the deployed version, so a different deployed version (another proposal
 * approved first) drops it, and Approve stays out of reach until the preview against the new one is in.
 */
function ApprovalItem({ id, slug, v, deployedVersion, deployedBpmn, onApproved }: { id: string; slug: string; v: ProcessPageVersion; deployedVersion: number | null; deployedBpmn: string | null; onApproved: () => void }) {
  const allowed = v.approval?.allowed === true;
  const [preview, setPreview] = useState<ProcessApproval | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setPreview(null);
    setError(null);
    if (!allowed) return;
    let live = true;
    approveProcessVersion(id, v.version, false)
      .then(r => { if (live) setPreview(r); })
      .catch(err => { if (live) setError(processError(err, `Could not preview version ${v.version}`)); });
    return () => { live = false; };
  }, [id, v.version, allowed, deployedVersion]);

  const approve = async () => {
    setBusy(true);
    setError(null);
    try {
      await approveProcessVersion(id, v.version, true);
      onApproved();
    } catch (err) {
      setError(processError(err, `Could not approve version ${v.version}`));
    } finally {
      setBusy(false);
    }
  };

  const diff = preview?.diff;
  return (
    <div className="ap-approval">
      <h3>Version {v.version}{v.summary && <span className="chat-auto-dim"> · {v.summary}</span>}</h3>
      {!allowed && <p className="chat-auto-dim">{v.approval?.reason}</p>}
      {error && <p className="chat-auto-warn" role="alert">{error}</p>}
      {allowed && !preview && !error && <p className="chat-auto-dim">Loading the proposal…</p>}
      {preview && (
        <>
          <p className="chat-auto-dim">{preview.against != null ? `Against version ${preview.against}, the deployed one:` : 'Nothing is deployed yet, so all of it is new:'}</p>
          {diff && (diff.added.length + diff.removed.length + diff.changed.length > 0
            ? (
              <ul className="ap-list">
                <DiffLine label="Adds" ids={diff.added} xmls={[preview.bpmn ?? null]} />
                <DiffLine label="Removes" ids={diff.removed} xmls={[deployedBpmn, preview.bpmn ?? null]} />
                <DiffLine label="Changes" ids={diff.changed} xmls={[preview.bpmn ?? null, deployedBpmn]} />
              </ul>
            )
            : <p className="chat-auto-dim">It changes nothing that runs.</p>)}
          {preview.bpmn
            ? <BpmnBlock xml={preview.bpmn} name={`${slug} version ${v.version}.bpmn`} source={false} />
            : preview.bpmnError && <p className="chat-auto-warn" role="alert">Couldn't draw this proposal: {preview.bpmnError}</p>}
          <div className="ap-approval-actions">
            <Button variant="primary" size="small" isDisabled={busy} onPress={approve}>{busy ? 'Approving…' : 'Approve and deploy'}</Button>
          </div>
        </>
      )}
    </div>
  );
}

export function ProcessPage() {
  const on = useFlag(FLAGS.agentProcesses, false);
  const { id = '' } = useParams();
  if (!on) return <Navigate to="/" replace />;
  return <ProcessOverviewView key={id} id={id} />;
}

function ProcessOverviewView({ id }: { id: string }) {
  const navigate = useNavigate();
  const [data, setData] = useState<ProcessOverview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const load = useCallback(() => {
    agentProcessPagesApi.overview(id).then(d => { setData(d); setError(null); }).catch(err => setError(processError(err, 'Could not load this process')));
  }, [id]);
  useEffect(() => { load(); }, [load]);

  const start = async () => {
    setStarting(true);
    try {
      const r = await startProcessInstance(id, null);
      navigate(`/processes/${encodeURIComponent(id)}/instances/${encodeURIComponent(r.instance.id)}`);
    } catch (err) {
      setError(processError(err, 'Could not start an instance'));
    } finally {
      setStarting(false);
    }
  };

  const p = data?.process;
  return (
    <ProcessShell
      title={p ? p.slug : 'Process'}
      chip={p && <span className="ap-chip" data-tone={p.suspended ? 'warn' : p.deployedVersion ? 'ok' : 'dim'}>{p.suspended ? 'Suspended' : p.deployedVersion ? `Version ${p.deployedVersion}` : 'Not deployed'}</span>}
      actions={data?.canAct && p?.deployedVersion && !p.suspended
        ? <Button variant="primary" size="small" isDisabled={starting} onPress={start}>{starting ? 'Starting…' : 'Start instance'}</Button>
        : undefined}
    >
      {error && <div className="chat-auto-card"><ChatError text={error} onRetry={load} /></div>}
      {!data && !error && <div className="chat-auto-card"><p className="chat-auto-dim">Loading…</p></div>}
      {data && p && (
        <>
          {data.versions.some(v => v.approval) && (
            <div className="chat-auto-card" role="region" aria-label="Waiting for approval">
              <h2>Waiting for approval</h2>
              {data.versions.filter(v => v.approval).map(v => <ApprovalItem key={v.version} id={id} slug={p.slug} v={v} deployedVersion={p.deployedVersion} deployedBpmn={data.bpmn} onApproved={load} />)}
            </div>
          )}

          <div className="chat-auto-card" role="region" aria-label="Definition">
            <h2>Definition</h2>
            <p className="chat-auto-dim">
              {roleNote(data.role, data.canAct)}
              {p.space && <> Its files are in <Link to={folderHref(p.space, p.dir)}><code>{p.dir}</code></Link>.</>}
            </p>
            {data.bpmn ? <BpmnBlock xml={data.bpmn} name={`${p.slug}.bpmn`} source={false} />
              : <p className="chat-auto-dim">{p.deployedVersion ? "The deployed version's diagram couldn't be read." : 'No version is deployed yet.'}</p>}
          </div>

          <div className="chat-auto-card" role="region" aria-label="Instances">
            <h2>Instances</h2>
            {data.instances.length === 0 ? <p className="chat-auto-dim">No instances yet.</p> : (
              <Table aria-label="Instances" className="ap-table">
                <TableHeader>
                  <Column isRowHeader>Instance</Column>
                  <Column>Version</Column>
                  <Column>State</Column>
                  <Column>Started</Column>
                  <Column>Ended</Column>
                </TableHeader>
                <TableBody>
                  {data.instances.map(i => (
                    <Row key={i.id} id={i.id}>
                      <Cell>
                        <Link to={`/processes/${encodeURIComponent(p.id)}/instances/${encodeURIComponent(i.id)}`}>{i.businessKey ?? i.id}</Link>
                      </Cell>
                      <Cell>{i.version ?? '—'}</Cell>
                      <Cell><span className="ap-chip" data-tone={INSTANCE_STATE[i.state].tone}>{INSTANCE_STATE[i.state].label}</span></Cell>
                      <Cell>{when(i.startedAt)}</Cell>
                      <Cell>{i.endedAt ? when(i.endedAt) : '—'}</Cell>
                    </Row>
                  ))}
                </TableBody>
              </Table>
            )}
          </div>

          <div className="chat-auto-card" role="region" aria-label="Versions">
            <h2>Versions</h2>
            {data.versions.length === 0 ? <p className="chat-auto-dim">No versions yet.</p> : (
              <Table aria-label="Versions" className="ap-table">
                <TableHeader>
                  <Column isRowHeader>Version</Column>
                  <Column>State</Column>
                  <Column>Checker</Column>
                  <Column>Summary</Column>
                  <Column>Proposed</Column>
                </TableHeader>
                <TableBody>
                  {data.versions.map(v => (
                    <Row key={v.version} id={String(v.version)}>
                      <Cell>
                        {v.path && p.space ? <Link to={fileRoute(p.space, v.path)}>{v.version}</Link> : v.version}
                      </Cell>
                      <Cell><span className="ap-chip" data-tone={v.state === 'deployed' ? 'ok' : v.state === 'rejected' || v.state === 'checked' ? 'warn' : 'dim'}>{v.state}</span></Cell>
                      <Cell>{v.checkerOk ? 'Passed' : `${v.violations} problem${v.violations === 1 ? '' : 's'}`}</Cell>
                      <Cell>{v.summary || '—'}</Cell>
                      <Cell>{when(v.createdAt)}</Cell>
                    </Row>
                  ))}
                </TableBody>
              </Table>
            )}
          </div>
        </>
      )}
    </ProcessShell>
  );
}
