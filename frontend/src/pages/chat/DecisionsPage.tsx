import React, { useEffect, useMemo, useState } from 'react';
import { ChatNavButtons } from './ChatNavButtons';
import { Button, ListBox, ListBoxItem, Popover, Select, SelectValue } from '@launchpad-ui/components';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { decisionsApi, type DecisionListEntry, type DecisionReversible, type DecisionStatus } from '../../services/api';
import { apiErrorText } from '../../utils/prPipeline';
import { sortDecisions } from './DecisionsView';
import { useSimpleData } from './simpleData';
import { LP_THEME } from '../../launchpad/theme';
import { PaneInboxBell } from './InboxBell';
import { ChatHistoryButton } from './chatChrome';

function Filter<K extends string>({ label, value, options, onChange }: { label: string; value: string; options: readonly { id: string; name: string }[]; onChange: (value: K | null) => void }) {
  return <Select aria-label={label} className={`${LP_THEME} decision-filter`} selectedKey={value || 'all'} onSelectionChange={key => onChange(key === 'all' ? null : String(key) as K)}>
    <Button variant="minimal" size="small"><SelectValue>{({ selectedText }) => value ? selectedText : label}</SelectValue></Button>
    <Popover className={LP_THEME}><ListBox items={options}>{o => <ListBoxItem id={o.id} textValue={o.name}>{o.name}</ListBoxItem>}</ListBox></Popover>
  </Select>;
}

export function DecisionsPage() {
  const { projectId = '' } = useParams();
  const { userProjects } = useSimpleData();
  const project = userProjects.list?.find(p => p.id === projectId);
  const [entries, setEntries] = useState<DecisionListEntry[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [params, setParams] = useSearchParams();
  const pr = params.get('pr') ?? '';
  const status = params.get('status') ?? '';
  const reversible = params.get('reversible') ?? '';
  useEffect(() => {
    let live = true;
    setEntries([]);
    setError(null);
    decisionsApi.project(projectId).then(r => { if (live) { setEntries(r.entries); setError(null); } }, e => { if (live) setError(apiErrorText(e, 'Could not read project decisions.')); });
    return () => { live = false; };
  }, [projectId]);
  const prs = useMemo(() => [...new Set(entries.map(e => `${e.repo}#${e.number}`))].sort(), [entries]);
  const shown = useMemo(() => sortDecisions(entries.filter(e => (!pr || `${e.repo}#${e.number}` === pr) && (!status || e.status === status) && (!reversible || e.reversible === reversible))), [entries, pr, status, reversible]);
  const filter = (key: string, value: string | null) => setParams(old => { const next = new URLSearchParams(old); if (value) next.set(key, value); else next.delete(key); return next; }, { replace: true });
  return <div className="chat-view"><section className="chat-conv decisions-page"><header className="chat-header"><ChatHistoryButton /><ChatNavButtons /><div className="chat-title"><Link to="/" className="rv-crumb">Projects</Link><span className="chat-crumb-sep">/</span><span className="chat-title-name">{project?.name ?? 'Project'} decisions</span></div><div className="chat-header-actions"><PaneInboxBell /></div></header><div className="chat-transcript"><div className="rv-pr-body pr-panel"><h1>All decisions</h1><div className="decision-filters"><Filter<string> label="Pull request" value={pr} options={[{ id: 'all', name: 'All pull requests' }, ...prs.map(id => ({ id, name: id }))]} onChange={v => filter('pr', v)} /><Filter<DecisionStatus> label="Status" value={status} options={[{ id: 'all', name: 'All statuses' }, ...['escalated', 'open', 'approved', 'overridden', 'superseded', 'moot'].map(id => ({ id, name: id }))]} onChange={v => filter('status', v)} /><Filter<DecisionReversible> label="Reversibility" value={reversible} options={[{ id: 'all', name: 'Any reversibility' }, ...['yes', 'costly', 'no'].map(id => ({ id, name: id }))]} onChange={v => filter('reversible', v)} /></div>{error && <p role="alert">{error}</p>}<p className="rv-note">{shown.length} decisions, open and escalated first.</p><div className="decision-list">{shown.map(e => <Link className="decision-list-row" key={`${e.repo}#${e.number}-${e.id}`} to={`/pr/${e.repo}/${e.number}?project=${encodeURIComponent(projectId)}#decision-${e.id}`}><span className="decision-id">{e.id}</span><span className="decision-list-title">{e.title}</span><span className="decision-list-pr" title={`${e.repo}#${e.number}`}>{e.repo}#{e.number}</span><span className={`decision-status decision-status-${e.status}`}>{e.status}</span><span>{e.reversible}</span><time className="decision-list-logged" dateTime={e.logged} title={e.logged}>{e.logged.slice(0, 10)}</time><span className="decision-list-by">{e.decidedBy}{e.decidedByModel ? ` (${e.decidedByModel})` : ''}</span></Link>)}{!error && shown.length === 0 && <p className="rv-note">No decisions match these filters.</p>}</div></div></div></section></div>;
}
