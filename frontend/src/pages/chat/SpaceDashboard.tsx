// A space file drawn as a dashboard: a `*.ui.json`
// or `*.ui.jsonl` file is a generative UI spec, drawn from the chat's catalog
// by the chat's own surface (chat/genui), view-only: tabs, sorting, toggles and
// local state work, and nothing can send (bindings.ts dropSending). A spec
// that can't be read, or names a component the catalog lacks as its root,
// says why above the raw text (GenUiSurface CannotDraw); an element it can
// leave out is left out with a note. SpaceFileView reloads the text in place
// when the file changes in the space (SpaceFileLive.tsx), and the mounted
// surface takes it, keeping its own state (GenUiSurface). A file that
// declares `sources` (agent processes' dashboards)
// gets its data from the backend while it is open, the same way
// (chat/dashboardData.ts), with a note when some or all of it can't be had.
//
// FormattedOrSource is the bar over a dashboard: Formatted (drawn) or Source
// (the file as code). Source
// hides the drawn view rather than unmounting it, so going back to Formatted
// finds it as it was (tabs, input, the last good version of a broken file).
// Both are inside the session-replay block.
import React, { useEffect, useMemo, useState } from 'react';
import { UNSAFE_PortalProvider } from 'react-aria';
import { ToggleButton, ToggleButtonGroup } from '@launchpad-ui/components';
import { LP_THEME } from '../../launchpad/theme';
import { REPLAY_BLOCK_CLASS } from '../../observability';
import type { CodeFence } from '../../chat/codeFence';
import { renderFileSpecFence } from '../../chat/genui/SpecFence';
import { useDashboardData } from '../../chat/dashboardData';
import { CodeView } from './CodeView';

function FormattedOrSource({ path, text, note, live, children }: {
  path: string;
  text: string;
  /** What the file's sources left out, or why their data can't be had. */
  live?: string | null;
  /** CodeView's note, for Source (a file cut at the read limit). */
  note?: string | null;
  /** The drawn file, for Formatted. */
  children: React.ReactNode;
}) {
  const [source, setSource] = useState(false);
  // The drawn view's popovers, menus and tooltips: on the page, as react-aria
  // places them, so a clipping pane (the docked Tools panel) can't cut them off,
  // but in a layer of this view's own that Source hides, kept out of replay.
  const [layers] = useState(() => document.createElement('div'));
  useEffect(() => {
    layers.className = `fv-dash-layers ${REPLAY_BLOCK_CLASS}`;
    document.body.appendChild(layers);
    return () => layers.remove();
  }, [layers]);
  useEffect(() => { layers.hidden = source; }, [layers, source]);
  return (
    // In the replay block, so session replay records neither the drawn file nor its source.
    <div className={`fv-dash ${LP_THEME} ${REPLAY_BLOCK_CLASS}`}>
      <div className="fv-dash-head">
        <span className="fv-dash-kind">Dashboard</span>
        {live && <span className="fv-dash-note" role="status">{live}</span>}
        <ToggleButtonGroup className="fv-dash-toggle" appearance="elevated" aria-label={`Show ${path.slice(path.lastIndexOf('/') + 1)} as`} selectionMode="single" disallowEmptySelection
          selectedKeys={[source ? 'source' : 'formatted']}
          onSelectionChange={keys => setSource([...keys][0] === 'source')}>
          <ToggleButton id="formatted" appearance="elevated">Formatted</ToggleButton>
          <ToggleButton id="source" appearance="elevated">Source</ToggleButton>
        </ToggleButtonGroup>
      </div>
      {source && <CodeView path={path} text={text} note={note} />}
      {/* Hidden, not unmounted, under Source: the drawn view keeps its state and its last good version. */}
      <div className="fv-dash-formatted" hidden={source}>
        <UNSAFE_PortalProvider getContainer={() => layers}>{children}</UNSAFE_PortalProvider>
      </div>
    </div>
  );
}

export function SpaceDashboard({ space, path, text, refreshMs }: { space?: string; path: string; text: string; refreshMs?: number }) {
  // Source shows the file as written; Formatted draws it with its sources' data in.
  const live = useDashboardData(space, path, text, refreshMs);
  const block = useMemo<CodeFence>(() => ({ type: 'code', lang: 'spec', text: live.text, open: false }), [live.text]);
  return (
    <FormattedOrSource path={path} text={text} live={live.note}>
      <div className="fv-dash-body" tabIndex={0} role="region" aria-label={`${path.slice(path.lastIndexOf('/') + 1)} dashboard`}>
        {renderFileSpecFence(block, 'file')}
      </div>
    </FormattedOrSource>
  );
}
