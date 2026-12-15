// Where a BPMN diagram goes: a whole `.bpmn` file in the file view (under
// agent-processes-enabled, SpaceFileView.tsx), and an instance's diagram with
// its run path (ProcessInstancePage.tsx). BpmnDiagram, and bpmn-js with it,
// load the first time one renders, as Mermaid does (MermaidBlock.tsx), so a
// page with no diagram fetches neither.
import React, { Suspense } from 'react';
import { lazyChunk } from '../utils/staleChunk';
import type { RunPath } from './bpmnPath';
import './bpmn.css';

const BpmnDiagram = lazyChunk(() => import('./BpmnDiagram'));

/** `file`: a whole .bpmn file, filling the file view; else a block in a page. `path` must be memoized: a new one draws again. */
export function BpmnBlock({ xml, name, file = false, path, source }: { xml: string; name?: string; file?: boolean; path?: RunPath | null; source?: boolean }) {
  return (
    <Suspense fallback={<div className={file ? 'bpmnv bpmnv-file' : 'bpmnv'} data-state="drawing"><div className="bpmnv-drawing">Drawing diagram…</div></div>}>
      <BpmnDiagram xml={xml} name={name} file={file} path={path} source={source} />
    </Suspense>
  );
}
