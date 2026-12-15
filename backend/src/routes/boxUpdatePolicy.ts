/**
 * GET /api/box-update/policy — a box asks whether it may update itself.
 * POST /api/box-update/report — a box says how its update run went.
 *
 * Caller: deploy/termag-box-update --when-enabled, what the box's update
 * service runs, through the gateway with the box's agent token, the same auth as a
 * remote status write (requireAuthOrAgentToken). The answer is the
 * box-auto-update-enabled flag for the box's owner, evaluated on the owner +
 * box multi-context the push uses (services/boxUpdatePolicy.ts).
 *
 *   200  { enabled: true }, { enabled: true, reason: 'claim' } (a claim's update,
 *        services/claimUpdate.ts, whatever the flag says), { enabled: true,
 *        reason: 'request' } (the owner's `termag box update`, services/boxUpdate.ts,
 *        whatever the flag says) or { enabled: false, reason: 'flag-off' }; each also
 *        carries agentWsUrl, the orchestrator's AGENT_WS_URL (a wss: URL ending
 *        /ws/agent), when it has a usable one and box-orchestrator-url-migration-enabled
 *        is on for the owner + box: termag-box-update hands it to termag-reconcile, which
 *        moves a config still on the legacy URL to it (reconcile_orchestrator_url) only
 *        if it is the orchestrator the checkout's CLI is built for
 *   401  no valid agent token (a warm-pool token has no owner to evaluate for)
 *   403  a browser session, or a token without an instance
 *
 * The script treats anything but a 200 with enabled === true as a no, so an
 * orchestrator without this route (older than the box's checkout) means no too.
 * One line per ask in the journal: the gate's audit trail.
 *
 * The report (deploy/termag-box-update, report_outcome; services/boxUpdateReport.ts)
 * is {event: "box-update", outcome, pull, reconcile, deps, agent, hooks?, from?, to?, at,
 * disk?, diskFreeBeforeMiB?, diskFreeAfterMiB?, diskUsedPct?} (the disk fields only from a run
 * that found the disk low, which also records a box.disk.low product event)
 * at the end of every update run, with the same token; 204 when written on
 * the box row, 400 for a malformed body, 403 without an instance-bound
 * token, 404 for an unknown box. One journal line per report: the result
 * side of the audit trail the policy ask begins.
 *
 * POST /api/box-update/disk-hygiene — a box says what its disk hygiene freed
 * (deploy/termag-bazel-hygiene; services/boxDiskHygiene.ts): one
 * box.disk.hygiene product event, same token and status codes as /report.
 */
import { Router, RequestHandler } from 'express';
import { prisma } from '../db';
import { boolVariation } from '../services/featureFlags';
import { asyncHandler } from '../middleware/errors';
import { requireAuthOrAgentToken } from '../middleware/auth';
import { BOX_ORCHESTRATOR_URL_FLAG, boxUpdatePolicy, claimUpdateOpensPolicy, deliverableAgentWsUrl, ownerUpdateOpensPolicy } from '../services/boxUpdatePolicy';
import { diskLowDetail, parseBoxUpdateReport, recordBoxUpdateReport, reportDetail, reportDiskNote } from '../services/boxUpdateReport';
import { recordProductEvent } from '../services/productEvents';
import { diskHygieneDetail, diskHygieneLine, parseDiskHygieneReport } from '../services/boxDiskHygiene';

export function boxUpdatePolicyRouter(): Router {
  const router = Router();

  const getPolicy: RequestHandler = async (req, res) => {
    const instanceId = req.agentInstanceId;
    const owner = req.user;
    if (!instanceId || !owner) {
      res.status(403).json({ error: 'box agents only: this route takes an instance-bound agent token' });
      return;
    }
    const box = await prisma.instance.findUnique({
      where: { id: instanceId },
      select: { id: true, name: true, kind: true, claimUpdateStatus: true, claimUpdateStartedAt: true, ownerUpdateRequestedAt: true },
    });
    // A claim's update (services/claimUpdate.ts) runs whatever the flag says:
    // a box just claimed has nothing live on it to protect.
    const policy = box && claimUpdateOpensPolicy(box)
      ? { enabled: true as const, reason: 'claim' as const }
      : box && ownerUpdateOpensPolicy(box)
        ? { enabled: true as const, reason: 'request' as const }
        : await boxUpdatePolicy(owner, box && { id: box.id, name: box.name, kind: box.kind });
    const why = policy.reason === 'claim' ? ' (claim update)' : policy.reason === 'request' ? " (the owner's request)" : '';
    console.log(`[BOX-UPDATE] policy for ${owner.unixUsername}'s box ${instanceId}: ${policy.enabled ? `enabled${why}` : `off (${policy.reason})`}`);
    // The box URL rides along only for a box the migration flag is on for (the
    // owner + box context, so one box can go first and a switch-off needs no
    // deploy); the box reads it only after a yes.
    const agentWsUrl = deliverableAgentWsUrl();
    const deliver = agentWsUrl && await boolVariation(BOX_ORCHESTRATOR_URL_FLAG, owner, false, box && { id: box.id, name: box.name, kind: box.kind });
    res.json(deliver ? { ...policy, agentWsUrl } : policy);
  };

  const postReport: RequestHandler = async (req, res) => {
    const instanceId = req.agentInstanceId;
    if (!instanceId) {
      res.status(403).json({ error: 'box agents only: this route takes an instance-bound agent token' });
      return;
    }
    const parsed = parseBoxUpdateReport(req.body);
    if ('error' in parsed) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    const recorded = await recordBoxUpdateReport(instanceId, parsed);
    if (!recorded) {
      res.status(404).json({ error: 'unknown box' });
      return;
    }
    const range = parsed.from && parsed.to && parsed.from !== parsed.to ? ` ${parsed.from.slice(0, 12)}..${parsed.to.slice(0, 12)}` : parsed.to ? ` at ${parsed.to.slice(0, 12)}` : '';
    console.log(`[BOX-UPDATE] ${recorded.boxName} (${recorded.owner ?? 'unowned'}) reports ${parsed.outcome}:${range} ${reportDetail(parsed)}${reportDiskNote(parsed, recorded.diskUsedPct)}`);
    // A run that found the disk low says what it freed: one box.disk.low, so recurrences show in
    // the observability backend beside the termag.box.disk.utilization gauge.
    const disk = diskLowDetail(parsed);
    if (disk) recordProductEvent('box.disk.low', { user: recorded.ownerId, box: instanceId }, { source: 'box-update', ...disk });
    res.status(204).end();
  };

  // POST /disk-hygiene: deploy/termag-bazel-hygiene's report of one run (its
  // timer every 6 h from 60 % used, a box update or a disk grow on a low disk):
  // one journal line and one box.disk.hygiene event, keyed on the owner and the
  // box. Nothing is written on the row; the event is the record. 204, 400 for a
  // malformed body, 403 without an instance-bound token, 404 for an unknown box.
  const postDiskHygiene: RequestHandler = async (req, res) => {
    const instanceId = req.agentInstanceId;
    if (!instanceId) {
      res.status(403).json({ error: 'box agents only: this route takes an instance-bound agent token' });
      return;
    }
    const parsed = parseDiskHygieneReport(req.body);
    if ('error' in parsed) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    const box = await prisma.instance.findUnique({ where: { id: instanceId }, select: { name: true, user: { select: { id: true, unixUsername: true } } } });
    if (!box) {
      res.status(404).json({ error: 'unknown box' });
      return;
    }
    console.log(`[BOX-DISK] ${box.name} (${box.user?.unixUsername ?? 'unowned'}) hygiene: ${diskHygieneLine(parsed)}`);
    recordProductEvent('box.disk.hygiene', { user: box.user?.id ?? null, box: instanceId }, diskHygieneDetail(parsed));
    res.status(204).end();
  };

  router.get('/policy', requireAuthOrAgentToken, asyncHandler(getPolicy));
  router.post('/report', requireAuthOrAgentToken, asyncHandler(postReport));
  router.post('/disk-hygiene', requireAuthOrAgentToken, asyncHandler(postDiskHygiene));
  return router;
}
