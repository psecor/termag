// A PR's receipt, behind pr-receipts-enabled: "This PR: $4.12 · 70% Opus" on
// the PR page's header, a LaunchPad button that opens a popover with what the agent runs behind it cost, by model,
// kind of run and chat, beside how it went. Read on demand from GET /api/prs/:owner/:name/:n/receipt, computed there
// from the run ledger. The dollars are the PR author's alone (the route's one rule), so anyone else, and a PR no
// ledgered session worked on, sees nothing here: the header is as on main. (The route answers anyone else 404.)
import React, { useEffect, useMemo, useState } from 'react';
import { Button, Dialog, DialogTrigger, Heading, Popover } from '@launchpad-ui/components';
import { Icon } from '@launchpad-ui/icons';
import { ensureLaunchPadSprite } from '../../launchpad/sprite';
import { LP_THEME } from '../../launchpad/theme';
import { FLAGS, useFlag } from '../../flags';
import { prReceiptsApi, type PrLaneId, type PrReceipt, type PrReceiptChat, type PrReceiptOutcome, type PrReceiptSummary, type PrRow } from '../../services/api';
import { moneyFine } from '../../usage/pace';
import { modelWords } from '../../usage/termag';
import { familyOf } from '../admin/runLedgerPrs';
import { REPLAY_BLOCK_CLASS } from '../../observability';
import './prReceipt.css';

/**
 * The receipt while the flag is on: null until it's read, when it can't be, or with the flag off (nothing is read).
 * A new `refresh` reads it again (the session card passes each read of its PR, so a receipt that grows or arrives
 * later shows); between reads, and when a re-read fails, the last one of this PR stays.
 */
export function usePrReceipt(repo: string, number: number, refresh?: unknown): PrReceipt | null {
  const on = useFlag(FLAGS.prReceipts, false);
  const [got, setGot] = useState<{ key: string; receipt: PrReceipt } | null>(null);
  const key = `${repo.toLowerCase()}#${number}`;
  useEffect(() => {
    if (!on || !repo.includes('/') || !Number.isInteger(number) || number <= 0) return;
    let live = true;
    prReceiptsApi.get(repo, number).then(r => { if (live) setGot({ key, receipt: r }); }, () => { /* no receipt: nothing shows */ });
    return () => { live = false; };
  }, [on, repo, number, key, refresh]);
  return on && got?.key === key ? got.receipt : null;
}

/** The PR list's lanes whose rows carry their cost: the merged ones, where the figure has stopped growing. */
export const RECEIPT_LANES: ReadonlySet<PrLaneId> = new Set<PrLaneId>(['merged_not_deployed', 'deployed', 'merged']);
/** The route's batch cap (backend MAX_RECEIPT_PRS). */
const MAX_SUMMARIES = 100;
const NO_SUMMARIES: Readonly<Record<string, PrReceiptSummary>> = Object.freeze({});

/** A row's summary key, "owner/name#n" lowercased as the route keys it; null for a branch row. */
export const receiptRowKey = (r: Pick<PrRow, 'repo' | 'number'>): string | null =>
  r.repo && r.number ? `${r.repo.toLowerCase()}#${r.number}` : null;

/** Summaries for these PRs while the flag is on, in one batched read (the first 100). Empty until read, when the
 *  read fails, or with the flag off (nothing is read). A list that comes back the same isn't read again. */
export function usePrReceiptSummaries(keys: readonly string[]): Readonly<Record<string, PrReceiptSummary>> {
  const on = useFlag(FLAGS.prReceipts, false);
  const sig = useMemo(() => [...new Set(keys)].slice(0, MAX_SUMMARIES).join(','), [keys]);
  const [got, setGot] = useState<{ sig: string; byKey: Record<string, PrReceiptSummary> } | null>(null);
  useEffect(() => {
    if (!on || !sig) return;
    let live = true;
    prReceiptsApi.summaries(sig.split(',')).then(byKey => { if (live) setGot({ sig, byKey }); }, () => { /* no figures: rows show none */ });
    return () => { live = false; };
  }, [on, sig]);
  return on && got?.sig === sig ? got.byKey : NO_SUMMARIES;
}

/** The lane's total over the rows whose dollars the viewer sees (their own PRs), or null when there are none. */
export function laneReceiptTotal(rows: readonly PrRow[], byKey: Readonly<Record<string, PrReceiptSummary>>): { count: number; usd: number } | null {
  let count = 0;
  let usd = 0;
  for (const k of new Set(rows.map(receiptRowKey))) {
    const v = k ? byKey[k]?.usd : null;
    if (v == null) continue;
    count += 1;
    usd += v;
  }
  return count > 0 ? { count, usd } : null;
}

/** "70% Opus": the top model's family and share, or its id when no family fits. */
export function topModelWords(byModel: NonNullable<PrReceipt['cost']>['byModel']): string | null {
  const top = byModel[0];
  if (!top) return null;
  const family = familyOf(top.model);
  return `${Math.round(top.share * 100)}% ${family === 'Other' ? top.model || 'unnamed model' : family}`;
}

export const RECEIPT_OUTCOME: Record<PrReceiptOutcome, string> = {
  clean: 'Merged clean', helped: 'Merged with a person’s help', fixed: 'Fixed or reverted since', settling: 'Merged, still settling',
  closed: 'Closed unmerged', open: 'Open', unread: 'Merged; termag never read how its review went',
};

const KIND: Record<string, string> = { chat: 'Chats', ask: 'Asks', review: 'Reviews', automation: 'Automations', spawn: 'Spawned agents', other: 'Other runs' };
const kindWord = (k: string) => KIND[k] ?? k;

function chatName(c: PrReceiptChat): string {
  if (c.kind === 'others') return 'Other people’s runs';
  if (c.name) return c.name;
  return `Your other ${kindWord(c.kind).toLowerCase()}`;
}

/** The signals worth a line, in words: only what happened (a zero says nothing). */
export function signalWords({ signals: s, links }: Pick<PrReceipt, 'signals' | 'links'>): string[] {
  const out: string[] = [];
  if (s) out.push(...sweepWords(s));
  if (links.verifiedFix) out.push('a later PR fixed or reverted it');
  return out;
}

function sweepWords(s: NonNullable<PrReceipt['signals']>): string[] {
  const n = (v: number, one: string, many: string) => `${v} ${v === 1 ? one : many}`;
  const out: string[] = [];
  if (s.reviewRounds > 0) out.push(n(s.reviewRounds, 'review round', 'review rounds'));
  if (s.bugbotFindings > 0) out.push(n(s.bugbotFindings, 'Bugbot finding', 'Bugbot findings'));
  if (s.ciFirstPush) out.push(`CI ${s.ciFirstPush === 'pass' ? 'passed' : 'failed'} on the first push`);
  if (s.ciReruns > 0) out.push(n(s.ciReruns, 'CI rerun', 'CI reruns'));
  if (s.humanChangeRequests > 0) out.push(n(s.humanChangeRequests, 'change request', 'change requests'));
  if (s.humanCommits > 0) out.push(n(s.humanCommits, 'commit by a person', 'commits by people'));
  return out;
}

const cents = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 });
/** To the cent under $100 ("$4.12"), as the receipt's figures are small; moneyFine's "<$0.01" below a cent and its rounding above. */
export const receiptMoney = (v: number) => (v >= 0.01 && v < 100 ? cents.format(v) : moneyFine(v));

const pct = (v: number) => (v > 0 && v < 0.005 ? '<1%' : `${Math.round(v * 100)}%`);

/** The popover's body: pure, for tests. */
export function ReceiptBody({ r }: { r: PrReceipt & { cost: NonNullable<PrReceipt['cost']> } }) {
  const signals = signalWords(r);
  return (
    <>
      <h3 className="pr-receipt-sec">By model</h3>
      <ul className="pr-receipt-rows">
        {r.cost.byModel.map(m => <li key={m.model}><span>{m.model ? modelWords(m.model) : 'unnamed model'}</span><b>{receiptMoney(m.usd)}</b><span className="pr-receipt-dim">{pct(m.share)}</span></li>)}
      </ul>
      <h3 className="pr-receipt-sec">What made it</h3>
      <ul className="pr-receipt-rows">
        {r.cost.chats.map((c, i) => <li key={`${c.workstreamId ?? 'none'}-${c.kind}-${i}`}><span>{chatName(c)}{c.name && c.kind !== 'chat' && <span className="pr-receipt-dim"> · {kindWord(c.kind).toLowerCase()}</span>}</span><b>{receiptMoney(c.usd)}</b><span /></li>)}
      </ul>
      <h3 className="pr-receipt-sec">How it went</h3>
      <p className="pr-receipt-line">{RECEIPT_OUTCOME[r.outcome]}{signals.length > 0 && <> · {signals.join(' · ')}</>}</p>
      <p className="pr-receipt-caveat">
        <Icon name="info" size="small" aria-hidden="true" />
        <span>An estimate at list prices, from termag’s chats, asks and reviews. It leaves out work in terminal panes and runs on other people’s boxes. Only you, its author, see it.</span>
      </p>
    </>
  );
}

/** The header's chip, or nothing: flag off, not the viewer's PR, no ledgered run behind it, or not read yet. */
export function PrReceiptChip({ repo, number, refresh }: { repo: string; number: number; refresh?: unknown }) {
  const r = usePrReceipt(repo, number, refresh);
  const [open, setOpen] = useState(false);
  // The caveat's icon needs LaunchPad's sprite (docs/agents/gotchas.md, LaunchPad).
  useEffect(() => { if (open) void ensureLaunchPadSprite(); }, [open]);
  if (!r?.cost) return null;
  const cost = r.cost;
  const top = topModelWords(cost.byModel);
  const text = `This PR: ${receiptMoney(cost.usd)}${top ? ` · ${top}` : ''}`;
  return (
    <DialogTrigger isOpen={open} onOpenChange={setOpen}>
      {/* Only the PR's author may read a receipt, and replay viewers aren't all authors: never recorded. */}
      <Button variant="minimal" size="small" className={`${LP_THEME} pr-receipt-chip ${REPLAY_BLOCK_CLASS}`} aria-label={`${text}. What made it`}>{text}</Button>
      <Popover placement="bottom end" className={`${LP_THEME} pr-receipt-popover ${REPLAY_BLOCK_CLASS}`}>
        <Dialog aria-label="This PR's receipt" className="pr-receipt-dialog">
          <Heading slot="title" level={2} className="pr-receipt-title">{text}</Heading>
          <ReceiptBody r={{ ...r, cost }} />
        </Dialog>
      </Popover>
    </DialogTrigger>
  );
}
