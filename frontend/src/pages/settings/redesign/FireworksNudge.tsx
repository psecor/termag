// Settings › Usage's Fireworks nudge, behind usage-spend-enabled: when most of the person's priced termag spend in the
// last 30 UTC days ran on the Bedrock gateway (the ledger's by=backend breakdown, GET /api/usage/spend/breakdown),
// an info callout at the top of the page, styled like the seat callout, says so and links the Fireworks setup docs.
// The saving is a guide, not a promise ("could cut … by up to ~80%": some Fireworks
// models cost more than some Bedrock ones, so it is a ceiling at list prices, not a per-person figure); nothing shows while it loads, on an error, or under $1, nor
// when the viewer's model picker offers no Fireworks model (GET /api/providers/models): there'd be nothing to switch to.
// Read with ?compare=1, it quotes the person's own figure instead of that ceiling: what the
// Bedrock gateway's tokens would have cost on their first Fireworks model that costs less (fireworksFigure). With no
// such figure it names no saving at all.
//
// The page holds its first paint until the nudge knows whether it shows (useFireworksNudge), so it never drops in
// above a page already drawn and pushes it all down a callout's height (#2558). It waits at most
// FIREWORKS_NUDGE_WAIT_MS; past that the page paints without it, and it stays away for that visit. Once painted, it
// never holds the page again, even if usage-spend-enabled turns on after.
import React, { useEffect, useState } from 'react';
import { Link as LpLink } from '@launchpad-ui/components';
import { Icon } from '@launchpad-ui/icons';
import { usageSpendBreakdownApi } from '../../../services/api';
import { FLAGS, useFlag } from '../../../flags';
import { CHAT_PROVIDER_ID } from '../../../providers/registry';
import { useBackendChoices, useBackendChoicesAnswered } from '../../../providers/useBackendChoices';
import { pct, TERMAG_ONLY } from '../../../usage/pace';
import { bedrockMajority, bedrockShare, fireworksFigure, moneyRound, type BackendBreakdown } from '../../../usage/spendBreakdown';
import { settingsDocsHref } from '../settingsDocs';

/** The window the share is taken over: 30 days, so the first days of a month don't swing it. */
export const FIREWORKS_NUDGE_DAYS = 30;

/** The longest Settings › Usage holds its first paint for the nudge's reads. */
export const FIREWORKS_NUDGE_WAIT_MS = 1500;

/**
 * What the page needs of the nudge: whether it knows yet, the breakdown to show it with (null: no nudge), and `probe`,
 * which the page renders anywhere: while usage-spend-enabled is on, it reads the model catalog (so with the flag off
 * nothing subscribes to it); null while off.
 */
export interface FireworksNudgeState { known: boolean; b: BackendBreakdown | null; probe: React.ReactNode }

interface Catalog { answered: boolean; offered: boolean }

/** Reads the model catalog for the nudge (whether it has answered, and offers a Fireworks model) and reports it. */
function CatalogProbe({ onChange }: { onChange: (c: Catalog) => void }) {
  const offered = (useBackendChoices(CHAT_PROVIDER_ID).find(c => c.id === 'fireworks')?.models.length ?? 0) > 0;
  const answered = useBackendChoicesAnswered();
  useEffect(() => { onChange({ answered, offered }); }, [answered, offered, onChange]);
  return null;
}

/**
 * The nudge's reads, for the page that shows it: known once the 30 days' breakdown has answered (or failed) and,
 * when it is a Bedrock majority, the model catalog has too (it shows only with a Fireworks model to pick); or once
 * FIREWORKS_NUDGE_WAIT_MS has passed. Known without either, it is no nudge, for the rest of the visit. Off
 * (usage-spend-enabled), it is known at once and reads nothing.
 */
export function useFireworksNudge(): FireworksNudgeState {
  const on = useFlag(FLAGS.usageSpend, false);
  const [b, setB] = useState<BackendBreakdown | null | undefined>(undefined);
  const [catalog, setCatalog] = useState<Catalog>({ answered: false, offered: false });
  const [late, setLate] = useState(false);
  useEffect(() => {
    if (!on) return undefined;
    let live = true;
    usageSpendBreakdownApi.get('backend', FIREWORKS_NUDGE_DAYS, true).then(v => { if (live) setB(v); }, () => { if (live) setB(null); });
    const t = window.setTimeout(() => { if (live) setLate(true); }, FIREWORKS_NUDGE_WAIT_MS);
    return () => { live = false; window.clearTimeout(t); };
  }, [on]);
  const majority = !!b && bedrockMajority(b);
  const settled = b !== undefined && (!majority || catalog.answered);
  // Once the page has painted it never goes back to holding: a flag that turns on later (a re-identify, a live
  // update) reads as late, not as a page to blank again (Bugbot, #2697).
  const knownNow = !on || settled || late;
  const [painted, setPainted] = useState(false);
  useEffect(() => { if (knownNow) setPainted(true); }, [knownNow]);
  // Settled in time or not at all: a nudge that answers after the page painted without it stays away (no jump).
  const [inTime, setInTime] = useState<boolean | null>(null);
  useEffect(() => { if (on && inTime === null && (settled || late || painted)) setInTime(settled); }, [on, inTime, settled, late, painted]);
  if (!on) return { known: true, b: null, probe: null };
  const known = painted || inTime !== null || knownNow;
  const show = (inTime ?? settled) && majority && catalog.offered;
  return { known, b: show ? b! : null, probe: <CatalogProbe onChange={setCatalog} /> };
}

/** The callout, for a breakdown the page's useFireworksNudge says to show; nothing for null. */
export function FireworksNudge({ b }: { b: BackendBreakdown | null }) {
  if (!b) return null;
  const fig = fireworksFigure(b);
  const fireworksDocs = settingsDocsHref('fireworks-api-key');
  return (
    <p className="sr-callout" data-testid="fireworks-nudge">
      <Icon name="info-circle-outline" size="medium" aria-hidden="true" />
      <span>
        <b>{pct(bedrockShare(b)!)} of your priced termag spend in the last {FIREWORKS_NUDGE_DAYS} days ran on the Bedrock gateway.</b>{' '}
        {fig
          // Rows that would cost more on it keep their own price (priceRowAs), so it's a figure for moving only what it
          // makes cheaper, and the copy says so (Devin, #2671).
          ? <>Moved to {fig.label} on Fireworks wherever it costs less, those tokens would have come to about <b>{moneyRound(fig.usd)}</b> instead of {moneyRound(fig.own)}. Set up Fireworks and pick it in the chat's model picker.</>
          : <>Set up Fireworks and run your sessions on its models.</>}{' '}
        {fig ? 'Both are estimates' : 'It\'s an estimate'} at list prices, before any discounts, and {TERMAG_ONLY}.{' '}
        {fireworksDocs && <LpLink href={fireworksDocs} target="_blank" rel="noopener noreferrer">How to set up Fireworks</LpLink>}
      </span>
    </p>
  );
}
