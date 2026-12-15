// Settings › Connectors, redesigned: the MCP
// servers your agents get on every box through termag's broker,
// as three tabs: Connected (yours, each with its state
// and actions), Available (the orchestrator's own catalog, list.catalog: the
// real servers, not the mock's names) and Add your own. A banner up top names
// what needs you. The rows, the catalog and the form are today's
// (McpSection.tsx, McpCatalog.tsx), with the same sign-in, paste-link,
// secrets and scope flows; /settings/mcp?server= and ?linked= still land here.
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { Button, Tab, TabList, TabPanel, Tabs } from '@launchpad-ui/components';
import { Icon } from '@launchpad-ui/icons';
import { mcpConnectorsApi, type McpConnector, type McpConnectorList } from '../../../services/api';
import { PROVIDERS } from '../../../providers/registry';
import { apiError, McpCatalogList, useMcpSignIn, type Failure } from '../McpCatalog';
import { McpCallbackUrl } from '../McpCallbackUrl';
import { AddForm, ConnectorRow } from '../McpSection';
import { connectorStatus, linkResult, mcpAgentNames, serverParam } from '../mcpForm';
import { DocsLink } from '../DocsLink';
import { SettingsCard, SettingsGroup } from './ui';

type ConnectorsTab = 'connected' | 'available' | 'custom';

/** The connectors that need the person: an OAuth server not signed in, or secrets missing or unreadable. Blocked ones need an admin, not them. */
export function needingYou(connectors: readonly McpConnector[]): McpConnector[] {
  return connectors.filter(c => !c.blocked && connectorStatus(c).tone !== 'good');
}

export function ConnectorsPanel() {
  const location = useLocation();
  const agents = mcpAgentNames(PROVIDERS);
  const [list, setList] = useState<McpConnectorList | null>(null);
  const [error, setError] = useState<Failure | null>(null);
  const param = useMemo(() => serverParam(location.search), [location.search]);
  const result = useMemo(() => linkResult(location.search), [location.search]);
  const signIn = useMcpSignIn(setError, undefined, result.linked ? param.connectorId : null);
  const { beginLink, pending } = signIn;
  // A link to add a server (?upstream=) opens Add your own; everything else opens on Connected.
  const [tab, setTab] = useState<ConnectorsTab>(param.upstream ? 'custom' : 'connected');
  // A later link while Connectors is already open (the panel stays mounted) lands as a first one does: a server's
  // URL on Add your own, a server of yours (?server=<id>, a box's "not linked") on Connected, where its row is.
  const linkKey = `${param.upstream ?? ''}|${param.connectorId ?? ''}`;
  const tabNow = useRef(tab);
  tabNow.current = tab;
  const seenLink = useRef(linkKey);
  useEffect(() => {
    if (linkKey === seenLink.current) return;
    seenLink.current = linkKey;
    if (param.upstream) setTab('custom');
    else if (param.connectorId) {
      // Already on Connected, the row scrolls itself (ConnectorRow's focused); only a hidden one needs the panel's.
      if (tabNow.current !== 'connected') scrollTo.current = { kind: 'row', id: param.connectorId };
      setTab('connected');
    }
  }, [linkKey, param.upstream, param.connectorId]);
  const ref = useRef<HTMLDivElement>(null);
  const load = () => mcpConnectorsApi.list().then(setList).catch(err => setError(apiError(err, 'Could not load connectors')));
  // A sign-in that started from Available or Add your own finishes on its row under Connected (the paste box,
  // the fallback link), so go there; and Available, once its last server is connected, is gone.
  // Only a sign-in started here: one restored from an earlier visit doesn't override an add-server link.
  const seenPending = useRef(pending?.connectorId ?? null);
  // What to bring into view once Connected shows (anything scrolled while its tab was hidden didn't move): a sign-in's
  // own paste box (other unlinked servers show one too), once it exists (a server just added from Available signs in
  // before the list has reloaded with it), or the row a later ?server=<id> link names.
  const scrollTo = useRef<{ kind: 'paste' | 'row'; id: string } | null>(null);
  useEffect(() => {
    const id = pending?.connectorId ?? null;
    if (id && id !== seenPending.current) {
      setTab('connected');
      scrollTo.current = { kind: 'paste', id };
    }
    seenPending.current = id;
  }, [pending]);
  useEffect(() => {
    if (!scrollTo.current || tab !== 'connected') return;
    // After the tab shows: its paste box scrolled while the tab was hidden, which does nothing.
    const frame = window.requestAnimationFrame(() => {
      const want = scrollTo.current;
      if (!want) return;
      const target = want.kind === 'paste'
        ? [...(ref.current?.querySelectorAll<HTMLElement>('.mcp-paste') ?? [])].find(f => f.dataset.connector === want.id)?.querySelector<HTMLElement>('input[name="url"]')
        : [...(ref.current?.querySelectorAll<HTMLElement>('[data-connector-row]') ?? [])].find(r => r.dataset.connectorRow === want.id);
      if (!target) return;
      target.scrollIntoView?.({ block: 'center' });
      scrollTo.current = null;
    });
    return () => window.cancelAnimationFrame(frame);
  }, [pending, list, tab]);
  useEffect(() => { void load(); }, []);
  // A server added here, from Available or Add your own, is on Connected from then on, signed in or not (its scope
  // checklist cancelled, say): go there when the list gains one, so it isn't left out of sight.
  const knownIds = useRef<Set<string> | null>(null);
  useEffect(() => {
    if (!list) return;
    const ids = new Set(list.connectors.map(c => c.id));
    const known = knownIds.current;
    if (known && [...ids].some(id => !known.has(id))) setTab('connected');
    knownIds.current = ids;
  }, [list]);
  const changed = () => { setError(null); void load(); };
  const attention = list ? needingYou(list.connectors) : [];
  const catalogCount = list?.catalog?.length ?? 0;
  // Available is gone once its last server is connected: show Connected at once, not a blank, inert-only panel.
  const shownTab: ConnectorsTab = tab === 'available' && list && catalogCount === 0 ? 'connected' : tab;
  useEffect(() => { if (shownTab !== tab) setTab(shownTab); }, [shownTab, tab]);

  return (
    <div ref={ref} className="sr-connectors" id="mcp">
      <p className="sr-group-note">{agents} on every box you own get these through termag's broker, which adds your credentials to each call. Boxes never hold them. <DocsLink anchor="mcp-servers" topic="MCP servers on your boxes" /></p>
      {result.linked && <p className="sr-status" role="status">Connected. Your agents can use it now.</p>}
      {result.error && <p className="sr-error" role="alert">{result.error}</p>}
      {error && (
        <div className="sr-callout sr-callout-bad" role="alert">
          <Icon name="warning" size="medium" aria-hidden="true" />
          <span>{error.message}{error.callbackUrl && <McpCallbackUrl url={error.callbackUrl} />}</span>
          <Button size="small" variant="minimal" onPress={() => setError(null)}>Dismiss</Button>
        </div>
      )}
      {list && !list.available && (
        <p className="sr-callout sr-callout-warn" role="status"><Icon name="warning" size="medium" aria-hidden="true" /><span>No MCP broker is set up on this orchestrator yet, so boxes don't get these servers.</span></p>
      )}
      {attention.length > 0 && (
        <p className="sr-callout sr-callout-warn" role="status">
          <Icon name="warning" size="medium" aria-hidden="true" />
          <span><b>{attention.map(c => c.displayName ?? c.name).join(', ')}</b> {attention.length === 1 ? 'needs' : 'need'} you: your agents can't reach {attention.length === 1 ? 'it' : 'them'} until {attention.length === 1 ? 'it\'s' : 'they\'re'} signed in or {attention.length === 1 ? 'its' : 'their'} secrets are set.</span>
        </p>
      )}
      {list && (
        <Tabs selectedKey={shownTab} onSelectionChange={k => { if (k != null) setTab(k as ConnectorsTab); }} className="sr-tabs">
          <TabList aria-label="Connectors">
            <Tab id="connected">Connected <span className="sr-group-count">{list.connectors.length}</span></Tab>
            {catalogCount > 0 && <Tab id="available">Available <span className="sr-group-count">{catalogCount}</span></Tab>}
            <Tab id="custom">Add your own</Tab>
          </TabList>
          {/* Every tab stays mounted, so a half-filled form or secret survives a look at another tab. */}
          <TabPanel id="connected" shouldForceMount>
            <SettingsGroup>
              <SettingsCard>
                <ul className="settings-list mcp-list sr-mcp-list">
                  {list.connectors.length === 0 && <li className="settings-empty">No connectors yet. {catalogCount > 0 ? 'Pick one from Available, or add your own.' : 'Add one under Add your own.'}</li>}
                  {list.connectors.map(c => (
                    <ConnectorRow key={c.id} c={c} focused={c.id === param.connectorId} signIn={pending?.connectorId === c.id ? pending : null}
                      onLink={beginLink} onChanged={changed} onError={setError} />
                  ))}
                </ul>
              </SettingsCard>
            </SettingsGroup>
          </TabPanel>
          {catalogCount > 0 && (
            <TabPanel id="available" shouldForceMount>
              <SettingsGroup note="The servers this orchestrator offers. Connect one, choose what it may do, and sign in.">
                <SettingsCard>
                  <div className="sr-row sr-row-col">
                    <McpCatalogList catalog={list.catalog!} storeAvailable={list.storeAvailable} signIn={signIn} onReload={() => void load()} onError={setError} />
                  </div>
                </SettingsCard>
              </SettingsGroup>
            </TabPanel>
          )}
          <TabPanel id="custom" shouldForceMount>
            <SettingsGroup note={<>Any MCP server by its URL, signed in with OAuth or an API key in its headers. Write a secret as <code>{'{{secret.<name>}}'}</code>: it's stored encrypted, and you're asked for its value next.</>}>
              {/* Today's form brings its own card. */}
              <AddForm key={param.upstream ?? ''} initialUpstream={param.upstream} storeAvailable={list.storeAvailable} onLink={beginLink}
                onAdded={() => { changed(); setTab('connected'); }} onReload={() => void load()} onError={setError} />
            </SettingsGroup>
          </TabPanel>
        </Tabs>
      )}
      {signIn.scopeDialog}
    </div>
  );
}
