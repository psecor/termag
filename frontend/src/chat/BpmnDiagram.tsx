// One BPMN diagram, drawn by bpmn-js's NavigatedViewer (pan with a drag,
// zoom with the wheel or a pinch), loaded through bpmnView.tsx (React.lazy),
// so neither this nor bpmn-js is in a bundle until a diagram shows.
//
// The bpmn.io watermark bpmn-js draws in the canvas's corner stays, fully
// visible, as its licence requires: nothing here is laid over the canvas, and
// the legend sits below it.
//
// bpmn-js builds the SVG itself (labels are text nodes, never markup) and
// fetches nothing, so it draws in the page rather than a sandboxed frame as
// Mermaid does. A definition with no BPMNDI is laid out first (bpmnPath.ts
// needsLayout, POST /api/agent-processes/layout). It is drawn in the page's
// colours and again when the theme changes. An instance's run path is
// markers on its elements and flows (bpmn.css), with a badge for steps entered
// more than once. A diagram bpmn-js can't draw shows the error, and its source
// only where View source is offered: a page's diagram never dumps the XML.
import React, { useEffect, useRef, useState } from 'react';
import { ToggleButton } from '@launchpad-ui/components';
import { LP_THEME } from '../launchpad/theme';
import { agentProcessPagesApi } from '../services/api';
import { CodeView } from '../pages/chat/CodeView';
import { useDiagramTheme } from './MermaidDiagram';
import { MARK_LABEL, needsLayout, type RunPath, type StepMark } from './bpmnPath';
import 'bpmn-js/dist/assets/diagram-js.css';
import './bpmn.css';

type Drawn = { state: 'drawing' } | { state: 'ok'; laidOut: boolean } | { state: 'error'; message: string };

interface Viewer {
  importXML(xml: string): Promise<{ warnings: unknown[] }>;
  get<T = unknown>(name: string): T;
  destroy(): void;
}
interface Canvas { zoom(level: 'fit-viewport' | number, center?: 'auto'): void; addMarker(id: string, marker: string): void }
interface Overlays { add(id: string, overlay: { position: { top?: number; right?: number }; html: HTMLElement }): void }
interface ElementRegistry { get(id: string): unknown }

const MARKS: StepMark[] = ['completed', 'timer', 'current', 'canceled'];

function message(err: unknown): string {
  const r = (err as { response?: { data?: { error?: string } } })?.response?.data?.error;
  return r ?? (err instanceof Error ? err.message : String(err));
}

export default function BpmnDiagram({ xml, name, file = false, path, source = true }: {
  xml: string;
  name?: string;
  /** A whole .bpmn file, filling the file view; else a block in a page. */
  file?: boolean;
  /** An instance's run path, drawn as markers. */
  path?: RunPath | null;
  /** Offer View source. */
  source?: boolean;
}) {
  const theme = useDiagramTheme();
  const host = useRef<HTMLDivElement>(null);
  const [drawn, setDrawn] = useState<Drawn>({ state: 'drawing' });
  const [showSource, setShowSource] = useState(false);

  useEffect(() => {
    if (showSource) return;
    let cancelled = false;
    let viewer: Viewer | null = null;
    setDrawn({ state: 'drawing' });
    (async () => {
      const laidOut = needsLayout(xml);
      const toDraw = laidOut ? (await agentProcessPagesApi.layout(xml)).xml : xml;
      const { default: NavigatedViewer } = await import('bpmn-js/lib/NavigatedViewer');
      // After an error the canvas is replaced by the source; it is back once React has drawn the next attempt.
      for (let frame = 0; frame < 20 && !cancelled && !host.current; frame++) await new Promise<void>((r) => requestAnimationFrame(() => r()));
      if (cancelled) return;
      if (!host.current) throw new Error('the page has no place to draw it');
      viewer = new NavigatedViewer({
        container: host.current,
        bpmnRenderer: { defaultFillColor: theme.node, defaultStrokeColor: theme.text, defaultLabelColor: theme.text },
        textRenderer: { defaultStyle: { fontFamily: theme.font, fontSize: 12 } },
      }) as unknown as Viewer;
      await viewer.importXML(toDraw);
      if (cancelled) return;
      const canvas = viewer.get<Canvas>('canvas');
      if (path) {
        const registry = viewer.get<ElementRegistry>('elementRegistry');
        const overlays = viewer.get<Overlays>('overlays');
        for (const [id, mark] of path.marks) if (registry.get(id)) canvas.addMarker(id, `ap-mark-${mark}`);
        for (const id of path.flows) if (registry.get(id)) canvas.addMarker(id, 'ap-flow-taken');
        for (const [id, n] of path.counts) {
          if (!registry.get(id)) continue;
          const badge = document.createElement('span');
          badge.className = 'ap-count';
          badge.textContent = `${n}×`;
          badge.title = `Entered ${n} times`;
          overlays.add(id, { position: { top: -8, right: 8 }, html: badge });
        }
      }
      canvas.zoom('fit-viewport', 'auto');
      setDrawn({ state: 'ok', laidOut });
    })().catch((err) => {
      // A failed import leaves a viewer behind; the retry makes its own.
      viewer?.destroy(); viewer = null;
      if (!cancelled) setDrawn({ state: 'error', message: message(err) });
    });
    return () => { cancelled = true; viewer?.destroy(); };
  }, [xml, path, theme, showSource]);

  const error = drawn.state === 'error';
  return (
    <div className={`bpmnv ${file ? 'bpmnv-file' : ''} ${LP_THEME}`} data-state={drawn.state}>
      {(source || error) && (
        <div className="bpmnv-bar">
          {drawn.state === 'ok' && drawn.laidOut && !showSource && <span className="bpmnv-note">Laid out by termag: this file has no diagram of its own.</span>}
          {error && <span className="bpmnv-note bpmnv-error" role="alert">Couldn't draw this diagram: {drawn.message}</span>}
          {source && !error && (
            <ToggleButton size="small" isSelected={showSource} onChange={setShowSource}>View source</ToggleButton>
          )}
        </div>
      )}
      {showSource || (error && source) ? (
        <CodeView path={name ?? 'process.bpmn'} text={xml} />
      ) : error ? null : (
        <>
          {drawn.state === 'drawing' && <div className="bpmnv-drawing">Drawing diagram…</div>}
          <div ref={host} className="bpmnv-canvas" aria-label={name ? `Diagram of ${name}` : 'Process diagram'} role="img" />
          {path && (
            <ul className="bpmnv-legend" aria-label="Run path">
              {MARKS.filter((m) => [...path.marks.values()].includes(m)).map((m) => (
                <li key={m}><span className={`bpmnv-swatch ap-swatch-${m}`} aria-hidden="true" />{MARK_LABEL[m]}</li>
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}
