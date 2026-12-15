import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@launchpad-ui/components';
import { decisionsApi, type DecisionEntry, type DecisionFile, type DecisionStatus } from '../../services/api';
import { apiErrorText } from '../../utils/prPipeline';
import { chatHref } from '../../chat/simpleChat';
import { Link, useLocation, useNavigate } from 'react-router-dom';

const ORDER: Record<DecisionStatus, number> = { escalated: 0, open: 1, overridden: 2, approved: 3, superseded: 4, moot: 5 };
export function sortDecisions<T extends Pick<DecisionEntry, 'status' | 'logged'>>(entries: readonly T[]): T[] {
  return [...entries].sort((a, b) => ORDER[a.status] - ORDER[b.status] || b.logged.localeCompare(a.logged));
}

function messageCount(n: number | null | undefined): string {
  const count = Math.max(0, n ?? 0);
  return `${count} ${count === 1 ? 'message' : 'messages'}`;
}

function StatusPill({ status }: { status: DecisionStatus }) { return <span className={`decision-status decision-status-${status}`}>{status}</span>; }

function samePr(current: DecisionFile | null, expected: DecisionFile): boolean {
  return current?.repo === expected.repo && current.pr === expected.pr;
}

function DecisionCard({ entry, file, repo, projectId, onFile, onError }: {
  entry: DecisionEntry;
  repo: string;
  projectId?: string;
  file: DecisionFile;
  onFile: (file: DecisionFile) => void;
  onError: (error: string | null) => void;
}) {
  const [busy, setBusy] = useState(false);
  const verdict = async (status: DecisionStatus) => {
    setBusy(true);
    try {
      const next = await decisionsApi.verdict(repo, file.pr, { id: entry.id, status, etag: file.etag }, projectId);
      onFile(next);
      onError(null);
    } catch (err) {
      const data = (err as { response?: { data?: DecisionFile & { verdictSaved?: boolean } } }).response?.data;
      if (data?.verdictSaved) onFile(data);
      onError(apiErrorText(err, 'The verdict could not be saved. Reload the decisions and try again.'));
    }
    finally { setBusy(false); }
  };
  const threadLink = file.threadProjectId && file.threadWorkstream ? chatHref(file.threadProjectId, file.threadWorkstream) : null;
  return <article className="decision-card" id={`decision-${entry.id}`}>
    <header className="decision-card-header"><h3><span className="decision-id">{entry.id}</span> {entry.title}</h3><StatusPill status={entry.status} /></header>
    <div className="decision-meta"><span>decided-by: {entry.decidedBy}{entry.decidedByModel ? ` (${entry.decidedByModel})` : ''}</span><span>reversible: {entry.reversible}</span><span>affects: <code>{entry.affects}</code></span><span>logged: {entry.logged}</span>{entry.revised && <span>revised: {entry.revised}</span>}</div>
    <section className="decision-section"><h4>Context</h4><p>{entry.context}</p></section>
    <section className="decision-section"><h4>Options</h4><ol>{entry.options.map((option, i) => <li key={i}>{option}</li>)}</ol></section>
    <section className="decision-choice"><strong>Choice.</strong> {entry.choice}</section>
    <section className="decision-override"><strong>If overridden.</strong> {entry.ifOverridden}</section>
    {entry.supersededBy && <p className="decision-note">Superseded by <span className="decision-id">{entry.supersededBy}</span>.</p>}
    <div className="decision-thread-line">{messageCount(file.threadMessages)} about this decision{file.lastReplyAt && ` · last reply ${new Date(file.lastReplyAt).toLocaleString()}`}{threadLink && <> · <Link to={threadLink}>Open thread ↗</Link></>}</div>
    <div className="decision-verdict"><div className="decision-verdict-buttons"><Button variant="primary" size="small" onPress={() => void verdict('approved')} isDisabled={busy || file.canVerdict === false}>Approve</Button></div>{file.canVerdict === false && <p className="rv-note">Your ask cannot update this pull request, so you cannot record a verdict.</p>}</div>
  </article>;
}

export function DecisionsView({ repo, number, projectId }: { repo: string; number: number; projectId?: string }) {
  const { hash, search } = useLocation();
  const navigate = useNavigate();
  const [file, setFile] = useState<DecisionFile | null>(null);
  const fileRef = useRef<DecisionFile | null>(null);
  fileRef.current = file;
  const updateFile = (next: DecisionFile) => { fileRef.current = next; setFile(next); };
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<{ key: string; id: string } | null>(null);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let live = true;
    fileRef.current = null;
    setFile(null);
    setError(null);
    setLoading(true);
    decisionsApi.get(repo, number, projectId).then(f => { if (live) { updateFile(f); setError(null); } }, e => { if (live) setError(apiErrorText(e, 'Could not read decisions.')); }).finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [repo, number, projectId]);
  const entries = useMemo(() => file ? sortDecisions(file.entries) : [], [file]);
  const linked = /^#decision-(D-\d{3,})$/.exec(hash)?.[1];
  const selectionKey = `${projectId ?? ''}:${repo}:${number}`;
  const stored = sessionStorage.getItem(`termag-decision-position:${selectionKey}`);
  const selectedForPr = selected?.key === selectionKey ? selected.id : null;
  const selectedId = [linked, selectedForPr, stored].find(id => id && entries.some(entry => entry.id === id)) ?? entries[0]?.id;
  useEffect(() => {
    if ((linked || selectedForPr || stored) && selectedId) document.getElementById(`decision-${selectedId}`)?.scrollIntoView();
  }, [selectedId]);
  if (loading) return <p className="rv-note">Reading decisions…</p>;
  if (error && !file) return <p className="rv-note" role="alert">{error}</p>;
  if (!file || entries.length === 0) return <p className="rv-note">No decisions logged for this pull request.</p>;
  const reviewed = entries.filter(e => e.status !== 'open' && e.status !== 'escalated').length;
  const select = (id: string) => {
    setSelected({ key: selectionKey, id });
    sessionStorage.setItem(`termag-decision-position:${selectionKey}`, id);
    navigate({ search, hash: `#decision-${id}` });
  };
  return <div className="decisions-tab"><div className="decisions-view" onClick={e => {
    const target = e.target as HTMLElement;
    const link = target.closest('.decisions-progress a');
    const card = target.closest('.decision-card-header')?.closest('.decision-card');
    const id = link?.getAttribute('href')?.replace('#decision-', '') ?? card?.id.replace('decision-', '');
    if (id) {
      if (link) e.preventDefault();
      select(id);
    }
  }}>
    <aside className="decisions-progress"><strong>Decisions in this PR</strong><p>{reviewed} of {entries.length} reviewed</p><progress max={entries.length} value={reviewed} /><ol>{entries.map(e => <li key={e.id}><a href={`#decision-${e.id}`}><span className="decision-id">{e.id}</span> {e.title}</a><StatusPill status={e.status} /></li>)}</ol></aside>
    <div className="decisions-cards">{error && <p role="alert" className="decision-error">{error}</p>}{entries.map(entry => <div key={`${entry.id}-${entry.status}`} className={entry.id === selectedId ? 'decision-card-selected' : undefined}><DecisionCard entry={entry} file={file} repo={repo} projectId={projectId} onFile={next => { if (samePr(fileRef.current, file)) updateFile(next); }} onError={message => { if (samePr(fileRef.current, file)) setError(message); }} /></div>)}</div>
  </div></div>;
}
