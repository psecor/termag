// Every feature flag termag reads, in one place.
//
// The server's variation helpers (services/featureFlags.ts) only accept a
// listed key of the matching kind (BoolFlagKey / StringFlagKey / NumberFlagKey / JsonFlagKey), so a server
// read of an unlisted flag, or of a string flag as a boolean, does not compile. The browser's
// keys live in frontend/src/flags.ts, which cannot import this file; flags.test.ts
// holds the two together: each browser key must be listed here with `client`,
// read with the fallback given here, and each entry must still be read somewhere.
//
// Entries are in alphabetical order by key, and flags.test.ts fails otherwise:
// insert a new flag where it sorts, not at the end, so two PRs that each add one
// do not conflict. `node scripts/sort-flags.mjs` sorts both files.
//
// Who maintains a flag is the flag source's business, not this file's.

export interface FlagSpec {
  kind: 'boolean' | 'string' | 'number' | 'json';
  // What every read falls back to when TERMAG_FLAGS does not set the key.
  // A json flag falls back to null (its reader's code defaults, key by key),
  // [] or {} (an empty list or map its reader takes as is).
  fallback: boolean | string | number | null | readonly [] | Readonly<Record<string, never>>;
  // The contexts the server evaluates it for (services/ldContext.ts):
  // `user`, `user+box` (multi: the owner and the box), `user+box+repo` (the
  // same plus a `repo` context keyed `owner/name`), `pool` (the warm
  // pool's fixed box context), `service` (the orchestrator process,
  // serviceFlagContext), `service+slack` (the same plus the Slack workspace,
  // `slack-workspace` keyed T…, and its Enterprise Grid org, `slack-org`
  // keyed E…, serviceSlackFlagContext), or `orchestrator` (the orchestrator host's fixed box
  // context, services/toolUpdate/orchestrator.ts). Empty when only the
  // browser reads it.
  server: ReadonlyArray<'user' | 'user+box' | 'user+box+repo' | 'pool' | 'service' | 'service+slack' | 'orchestrator'>;
  // Read by the browser too, through the bootstrap: the flag must be marked
  // available to the browser (GET /api/flags).
  client: boolean;
  // `release`: gates something new; remove the flag (and its off path) once
  // it has been on for everyone for a while. `kill-switch`: kept on purpose
  // so something can be turned off without a deploy. `config`: carries a
  // value rather than an on/off decision.
  lifecycle: 'release' | 'kill-switch' | 'config';
  // The PR that added it.
  addedIn: string;
  // Where its behaviour is described.
  docs?: string;
  purpose: string;
  // Try early: a release flag still rolling out that people may switch on,
  // or off, for themselves in What's new. Only a flag marked here honours a
  // person's opt-ins: the flag stand-in (services/featureFlags.ts) serves it
  // on to someone who switched it on and off to someone who switched it off,
  // whatever TERMAG_FLAGS says. flags.test.ts holds each one to its entry.
  optIn?: OptIn;
}

export interface OptIn {
  // The row's name in the Try early tab.
  title: string;
  // One sentence under it: what you get.
  line: string;
  // Its primary What's new entry (frontend/src/whatsNew/entries/<entry>.md),
  // which must name this flag. The row counts every entry naming the flag as
  // what it includes.
  entry: string;
  // Other opt-in flags it needs: switching it on switches them on too, and
  // switching one of them off switches this off. The entry names each of them.
  requires?: readonly string[];
}

export const FLAG_REGISTRY = {
  'agent-handoff-enabled': {
    kind: 'boolean', fallback: false, server: ['user+box'], client: true, lifecycle: 'release', addedIn: '#433',
    purpose: 'Hand an agent pane off: it writes a handoff, the pane is cleared, compacted or restarted, and the next agent starts on it.',
  },
  'agent-hello-max-capabilities': {
    kind: 'number', fallback: 512, server: ['service'], client: false, lifecycle: 'config', addedIn: '#2438',
    docs: 'docs/agents/integration-surfaces.md',
    purpose: "How many of an agent hello's well-formed capabilities the orchestrator keeps (services/agentHello.ts parseAgentHello); a capability past the bound reads as missing, and the hello logs a warning naming it. The constant was outgrown twice silently, 32 in October 2026 and then 128 in November, when the port-forward capabilities (last in the agent's list) were cut and port forwards were refused on a current agent. Held in memory, read for the service context on the flag source's ready event and on every change, and a change is reapplied to connected agents (services/helloCapabilitiesLimit.ts); until the first read it is the code constant MAX_CAPABILITIES. A served value is clamped to 256..4096: the floor is at or above a fully set-up box's list (agentHello.test.ts checks it), so no served value cuts one.",
  },
  'agent-mcp-events-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: false, lifecycle: 'release', addedIn: '#1638',
    docs: 'docs/agents/observability.md',
    purpose: 'The agent.mcp.used product event: POST /api/status/mcp, which deploy/termag-status posts from the PostToolUse and PostToolUseFailure hooks for each MCP tool call (services/mcpUseEvent.ts). Off, the route answers 404 like an older orchestrator, the hook ignores it, and nothing is recorded.',
  },
  'agent-processes-enabled': {
    kind: 'boolean', fallback: false, server: ['user+box', 'user'], client: true, lifecycle: 'release', addedIn: '#2632',
    purpose: 'Agent processes: the one flag that gates all of it (process definitions agents write in BPMN and people approve, their process instances, records, user tasks and dashboard). Read for the process\'s owner and the box acting (user+box), or for the owner alone where no box acts, such as the engine worker and the history poller (user), in services/agentProcessesFlag.ts, which also needs OPERATON_URL set; and by the browser to show it. Registered ahead of its routes; nothing gates on it yet. Off: nothing of agent processes shows or runs. Replaces agent-workflows-enabled, archived before anything read it.',
  },
  'agent-spawn-limits': {
    kind: 'json', fallback: null, server: ['user+box', 'user'], client: false, lifecycle: 'config', addedIn: '#428',
    purpose: 'Spawn limits and hot-box thresholds as tuning parameters; malformed keys fall back one by one to DEFAULT_SPAWN_LIMITS.',
  },
  'api-broker-enabled': {
    kind: 'boolean', fallback: false, server: ['user', 'user+box'], client: false, lifecycle: 'release', addedIn: '#1311',
    purpose: 'The API broker in the MCP broker: a box calls a provider\'s REST API as <broker>/c/<provider>@<host>/<path> and the check adds the owner\'s OAuth token from their MCP connectors (services/apiBroker.ts), user+box; and the Google connector under Settings → MCP servers → Available to connect, user. Off, both are refused or hidden; connectors already made stay. Read in services/mcpConnectorStore.ts apiBrokerEnabledForUser/ForBox.',
  },
  'ask-completion-notify-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: false, lifecycle: 'release', addedIn: '#0',
    purpose: "When an ask finishes, termag tells the session that sent it (a turn of its chat, or a line typed into its idle agent pane), metadata only, read for the asker when the notice is due; off, the finish is only in `termag ask --inbox`.",
  },
  'ask-default-model': {
    kind: 'string', fallback: '', server: ['user+box'], client: false, lifecycle: 'config', addedIn: '#2289',
    purpose: "The model a new ask thread starts on without --model (services/askService.ts defaultAskModel), in place of a Claude tier on the asking chat or the target project (or a Codex project's GPT model, which an ask never starts on); a Fireworks or Codex model on the asking chat, or a Fireworks model on the project, is kept. Any `termag ask --model` value (`fireworks`, `fireworks:<id>`, `opus`, `sonnet`, `haiku`, `codex:<id>`), read for the asker and the target box. One the box or the gateway can't run there is not applied (the 202's modelNote says why) and the ask starts as it would have, never refused for it. Empty, the fallback, is no default: the asking chat's model, else the project's, else the box's default, as before.",
  },
  'ask-fireworks-enabled': {
    kind: 'boolean', fallback: false, server: ['user+box'], client: false, lifecycle: 'release', addedIn: '#1674',
    purpose: "`termag ask --model fireworks:<id>` (services/askModelFlag.ts askFireworksOn), read for the asker and the target box, with ask-model-choice-enabled and fireworks-models: the ask's turn runs on that Fireworks model through the gateway, and the thread's chat keeps it. Off, a Fireworks ask is refused (fireworks_unavailable), and so is a follow-up on a thread whose chat keeps a Fireworks model, never run on Claude instead.",
  },
  'ask-model-choice-enabled': {
    kind: 'boolean', fallback: false, server: ['user+box'], client: true, lifecycle: 'release', addedIn: '#1322',
    purpose: "`termag ask --model` and `project create --model` (services/askModelFlag.ts), read for the asker and the target box: the turn launches on the tier, which the thread's chat keeps. Off, a requested model is ignored as an older box agent's is (the box's default, modelIgnored says why), and an ask thread's stored tier is not applied.",
  },
  'automation-alerts-enabled': {
    kind: 'boolean', fallback: false, server: ['user+box'], client: true, lifecycle: 'release', addedIn: '#1572',
    purpose: "Automation alerts and the outbound webhook (services/automations/alerts.ts, notices.ts, webhook.ts), read for the owner and the box: a keyword alert when a finished run's summary matches its prefix or regex, a health alert for every pause (its cause named) and the first box_unavailable skip of a streak, to the owner's Slack DM, the project's channel or a channel, and a signed POST of run.done, run.failed and automation.paused to the owner's https URL; the browser shows the fields in Run settings. Off, create and PATCH refuse a keyword, a non-DM target or a webhook (403 automation_alerts_disabled), nothing is queued, and a pause is only the row, as before.",
  },
  'automation-incoming-webhooks-enabled': {
    kind: 'boolean', fallback: false, server: ['user+box'], client: true, lifecycle: 'release', addedIn: '#2129',
    purpose: "Incoming webhooks on an automation (services/automations/incomingWebhook.ts), read for the owner and the box: the public receiver POST /api/hooks/:id[/:secret], adding and rotating a webhook trigger, and create with a webhook trigger; the browser shows the Incoming webhooks section, its Add and Rotate. Off, the receiver answers 409 webhooks_off and stores nothing, and add, rotate and create-with-webhook answer 403 incoming_webhooks_disabled; showing, revoking and removing an existing webhook still work. Turn it on after the deploy that carries it has finished, and off before rolling that deploy back.",
  },
  'automation-limits': {
    kind: 'json', fallback: null, server: ['user+box'], client: false, lifecycle: 'config', addedIn: '#483',
    purpose: 'Automation limits (minimum interval, enabled per user, run minutes, daily budget, runs per box) as tuning parameters; malformed keys fall back one by one to DEFAULT_AUTOMATION_LIMITS.',
  },
  'automation-space-folder-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: false, lifecycle: 'release', addedIn: '#0',
    purpose: "An automation in a space lives in a folder of it (state, run logs, README, the space section of the brief), read for the owner; off, only the notes file is mirrored, as before.",
  },
  'automations-enabled': {
    kind: 'boolean', fallback: false, server: ['user+box'], client: true, lifecycle: 'release', addedIn: '#483',
    purpose: 'Automations: a project whose prompt a fresh agent runs on a cron schedule, read for the owner and the box its runs land on; off, create and Run now answer 403 and the scheduler skips every occurrence.',
  },
  'automations-rework-enabled': {
    kind: 'boolean', fallback: false, server: ['user+box'], client: true, lifecycle: 'release', addedIn: '#2292',
    purpose: "The automations rework, read for the owner and the box its runs land on. Run now always wakes a sleeping box, whatever the automation's wakeBox says (services/automations/scheduler.ts wakesBox); off, a manual run on a sleeping box with wakeBox off is skipped box_unavailable, as before. In the browser, the sidebar's Automations: runs listed whatever Show sessions that aren't running says, and each automation's latest run under its card with the older ones folded (chat/sidebarAutomations.ts). A person's message to a live run, read for the sender and the chat's box, is held on the orchestrator and delivered once the run's end is written (services/automations/chatGate.ts) instead of being refused until the run ends.",
  },
  'aws-update-policy': {
    kind: 'json', fallback: null, server: ['user+box'], client: false, lifecycle: 'config', addedIn: '#1110',
    purpose: 'AWS CLI v2 update policy, the shape of claude-code-update-policy: floor, target (latest or x.y.z; the box installs only AWS\'s zip for that version, its signature verified with AWS\'s key), restart (the AWS CLI has no sessions, so none of them restarts anything), drainSec (0..3600), forceAfterHours (1..168); malformed keys fall back one by one to DEFAULT_AWS_UPDATE_POLICY (services/awsUpdatePolicy.ts: floor 2.35.3 from the advisories, restart none). mode (off, manual or auto; services/toolUpdate/gate.ts): off turns off the Software tab\'s actions (404 claude_update_off), the sweep and session restarts, and keeps the floor, and nothing else: a box\'s policy is floor only, restart none; manual, the routes are on and the sweep does nothing; auto, the sweep runs it too. A missing or malformed mode is off, and so is a value the flag source cannot serve (each logged once).',
  },
  'box-auto-update-enabled': {
    kind: 'boolean', fallback: false, server: ['user+box'], client: false, lifecycle: 'kill-switch', addedIn: '#270',
    docs: 'docs/agents/gotchas.md',
    purpose: 'The orchestrator asks a box behind the current image to pull and restart its agent; off is the fleet-wide stop.',
  },
  'box-bazel-cache-config': {
    kind: 'json', fallback: null, server: ['user+box'], client: false, lifecycle: 'config', addedIn: '#1201',
    purpose: 'The shared Bazel cache block\'s settings over code defaults, each clamped (services/bazelCache.ts parseBazelCacheConfig): remoteTimeoutSeconds, remoteRetries, jobs, downloadOutputs, flushGeneration, goHostModcache. Never the URL or bucket: unknown keys are ignored.',
  },
  'box-bazel-cache-enabled': {
    kind: 'boolean', fallback: false, server: ['user+box'], client: true, lifecycle: 'kill-switch', addedIn: '#1201',
    purpose: 'Delivers the shared Bazel cache block (/etc/bazel.bazelrc) to the owner\'s box; off removes it within about a minute. Kept as the cache\'s kill switch, not removed after rollout. The browser reads it only for What\'s new\'s entry about the cache.',
  },
  'box-cli-go-enabled': {
    kind: 'boolean', fallback: false, server: ['user+box'], client: false, lifecycle: 'release', addedIn: '#1907',
    docs: 'cli-go/README.md',
    purpose: 'Opts the owner\'s box in to the prebuilt Go CLI behind its launcher (services/cliGoDelivery.ts: a credentials-apply cli-go step; deploy/termag-cli-go-install fetches the binary); off is a remove, and the next `termag` runs Node. Unknown (the flag source not ready, an evaluation error) sends nothing.',
  },
  'box-default-size': {
    kind: 'string', fallback: '', server: ['user', 'pool'], client: false, lifecycle: 'config', addedIn: '#0',
    docs: 'docs/box-provisioning.md',
    purpose: 'The size new boxes launch at (small, medium, large), and the one the warm pool holds; any value also lets a person pick a size. Empty is BOX_INSTANCE_TYPE, as before sizes.',
  },
  'box-idle-park-hours': {
    kind: 'number', fallback: 2, server: ['user+box'], client: false, lifecycle: 'config', addedIn: '#620',
    purpose: "The default idle window in hours; anything but a whole number from 1 to 720 is the 2 h default (boxLifecyclePolicy.ts idleStopHours). Read for the owner and box.",
  },
  'box-idle-park-warn-minutes': {
    kind: 'number', fallback: 120, server: ['user+box'], client: false, lifecycle: 'config', addedIn: '#620',
    purpose: "How long before the default idle window's stop the owner is warned, in minutes (0 to a week), never more than half the window (boxLifecyclePolicy.ts warnLeadMs). Read for the owner and box.",
  },
  'box-image': {
    kind: 'string', fallback: '', server: ['user+box'], client: false, lifecycle: 'config', addedIn: '#331',
    docs: 'docs/box-hibernation.md',
    purpose: 'The AMI a user\'s boxes launch from: a pinned ami-… or a channel; empty is the published image.',
  },
  'box-orchestrator-url-migration-enabled': {
    kind: 'boolean', fallback: false, server: ['user+box'], client: false, lifecycle: 'release', addedIn: '#2489',
    purpose: 'Puts the orchestrator\'s agent socket URL (AGENT_WS_URL) in the box-update policy answer (agentWsUrl), which termag-reconcile writes into an agent config still on the legacy orchestrator URL when it is the orchestrator the checkout\'s CLI is built for; off (or unknown) sends none, and the box\'s restart-only retry has nothing to move. Evaluated on the owner + box, so one box can go first.',
  },
  'box-placement-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: true, lifecycle: 'release', addedIn: '#1662',
    purpose: 'Runs on: Auto in New session: GET /api/boxes/placement, Auto as the default box, POST /api/projects onto a parked box waking it, and the personal default. Off, New session defaults to New box and a parked box must be woken before Send, as before; the placement route answers 404 box_placement_disabled.',
  },
  'box-placement-policy': {
    kind: 'string', fallback: 'reuse-first', server: ['user'], client: false, lifecycle: 'config', addedIn: '#1662',
    purpose: "The org default for where a New session runs when nobody picks a box: reuse-first (one of your boxes, services/boxPlacement.ts) or fresh-first (New box). Anything else reads as reuse-first and is logged once (routes/boxPlacement.ts orgPlacementPolicy). A person's own setting beats it.",
  },
  'box-root-volume-cmk-enabled': {
    kind: 'boolean', fallback: false, server: ['user', 'pool'], client: false, lifecycle: 'release', addedIn: '#2451',
    docs: 'docs/box-provisioning.md',
    purpose: 'Encrypts a new box\'s root volume with the box key BOX_ROOT_VOLUME_KMS_KEY_ID names (shared with a security scanner so it scans box snapshots in place) instead of the account default aws/ebs (boxRootVolumeKms.ts). Read per launch: for the owner when a person\'s box launches (keyed as box-image keys them; no request surface, so a surface rule never applies), for the fixed pool context when a warm-pool or environment-pool box does; never read without the variable. Off, or the flag source absent, is aws/ebs. Turning it off changes new launches only: a volume keeps its key. Not in the pool spec hash, so changing it does not roll the pool.',
  },
  'box-root-volume-performance': {
    kind: 'json', fallback: null, server: ['pool'], client: false, lifecycle: 'config', addedIn: '#1216',
    docs: 'docs/box-provisioning.md',
    purpose: 'Throughput (MiB/s) and IOPS a new box\'s root gp3 volume gets above the free 125 MiB/s and 3,000 IOPS: { "throughput": n, "iops": n } (boxVolumePerformance.ts). Not an object, or neither field above the baseline, is off; each field is clamped to 125..1000 and 3,000..16,000, and per launch to 500 IOPS per GiB and 0.25 MiB/s per IOPS (throughput lowered to fit). A refusal relaunches at the baseline. Billed per volume-month while the volume exists, stopped boxes too. Read for the fixed pool context on every launch, pool or not; not in the pool spec hash, so changing it does not roll the pool, and existing boxes keep what they launched with.',
  },
  'box-send-keys-cross-box-enabled': {
    kind: 'boolean', fallback: false, server: ['user+box'], client: false, lifecycle: 'kill-switch', addedIn: '#1398',
    purpose: 'On, a box token may also type into the owner\'s agent panes on their other boxes, not only its own box and its own spawns (services/sendKeysPolicy.ts). Shared projects, non-agent panes and the idle and two-minute typing guards still apply. Read for the owner and the calling box; kept as a per-person opt-in, like slack-bot-enabled.',
  },
  'box-sharing-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: true, lifecycle: 'release', addedIn: '#397',
    docs: 'docs/agents/integration-surfaces.md',
    purpose: 'Sending and accepting new project shares; existing shares are never behind it.',
  },
  'box-stop-usage-scan-enabled': {
    kind: 'boolean', fallback: false, server: ['user+box'], client: false, lifecycle: 'release', addedIn: '#2590',
    docs: 'backend/src/services/boxStopScan.ts',
    purpose: "Every stop or hibernate of a box whose agent is connected as its owner's (the owner's, the idle park, the 60-day refresh; not a resize's own stop) first runs the token-usage sampler for the owner, while the box is still ready, waiting up to 30 s for the flag read and the scan together (services/boxStopScan.ts), so the box's last minutes reach the ledger before it goes down. Read with the owner's and the box's keys only, with no lookup: target by user or box key, not by email. A box that doesn't answer in time stops anyway. Off, a stop is as before and the last minutes wait for its next start.",
  },
  'box-token-ip-binding': {
    kind: 'string', fallback: 'log-only', server: ['user+box', 'pool'], client: false, lifecycle: 'config', addedIn: '#1764',
    purpose: "Whether a box token works only from its own box (services/boxSourceBinding.ts): every gateway check (Claude, Fireworks, MCP and API broker, GitHub) compares the address Envoy saw the request come from with the box's private IP (Instance.privateIp), and so do the orchestrator's own box-token routes where the caller's address is the box's. off: no comparison. log-only: a mismatch, a missing address or a box with no recorded IP is logged ([BOX-SOURCE]) and the request goes on. enforce: the same is refused with 403. A box token that reaches the orchestrator by the public or legacy path instead of the internal boxes ALB is not-via-box-alb: logged under log-only, refused under enforce, so enforce for a box (gateway checks included) needs it on the internal path first (Rollout). Anything else, a missing flag or the flag source down is log-only. Read per request for the box's owner and the box; an ownerless pool box for the fixed pool context.",
  },
  'box-volume-initialization-rate': {
    kind: 'number', fallback: 0, server: ['pool'], client: false, lifecycle: 'config', addedIn: '#1210',
    docs: 'docs/box-provisioning.md',
    purpose: 'MiB/s at which EBS initializes a new box\'s root volume from the image snapshot (RunInstances VolumeInitializationRate), so first reads are not lazy S3 fetches; 0 or less is off, anything else is clamped to 100..300 (boxVolumeInitRate.ts). Billed per GiB of snapshot data per launch, and used in place of fast snapshot restore where both apply. Read for the fixed pool context on every launch, pool or not; not in the pool spec hash, so changing it does not roll the pool.',
  },
  'box-wake-on-action-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: true, lifecycle: 'release', addedIn: '#1470',
    purpose: 'An action on a project whose box is parked wakes the box instead of refusing with "This box is stopped…". First user: POST /projects/:id/review (routes/review.ts), from the web and the phone: on a parked box of the caller\'s own, it starts the box through the owner-only path POST /instances/:id/start takes and holds the review start in memory (services/reviewHeld.ts), answering 202. The start runs once the box is ready, and GET …/review/held says how it is going. Someone else\'s box answers a 409 that says who can wake it. Off, the 409 is as before. Read by the browser too: the phone\'s New project lists the caller\'s parked boxes and creates a session on one, which the project create wakes (routes/projects.ts withBoxWake). An automation\'s create (POST /api/automations, New automation on the web and the phone) takes the caller\'s parked box the same way and wakes it, its project waiting for the box\'s agent; its runs keep their own wakeBox rule. New session starts Runs on: Auto\'s parked pick of the caller\'s boxes a moment after a click into the message or typing (frontend chat/composeWake.ts), claiming nothing from the warm pool before Send. A view that says its box is stopped offers the owner a Start box (frontend components/StartBoxNotice.tsx) through that same owner-only start, then says "Waking <box>…"; anyone else reads "Only <owner> can start this box." A person\'s hand-off on their stopped or hibernated box (routes/handoffs.ts startHandoff) wakes it the same way and waits in `requested` until the agent is back; the strip says "waiting for <box> to wake". GET /api/chats/:id/archived-view (routes/chats.ts) reads an archived chat\'s stored transcript for the owner, for the read-only view a reopen on a sleeping box opens at once; off, it answers 404.',
  },
  'box-warm-pool-size': {
    kind: 'number', fallback: 5, server: ['pool'], client: false, lifecycle: 'config', addedIn: '#482',
    purpose: 'How many claimable warm boxes the single-size pool holds, clamped to 0..20; 0 drains it. Only applies to that pool: sizes off for the pool, or box-warm-pool-sizes unset or malformed. When box-warm-pool-sizes serves an object, this flag is not read. Read for the fixed pool context.',
  },
  'box-warm-pool-sizes': {
    kind: 'json', fallback: null, server: ['pool'], client: false, lifecycle: 'config', addedIn: '#0',
    docs: 'docs/box-provisioning.md',
    purpose: 'How many warm boxes the pool holds of each size, e.g. {"small":4,"medium":2,"large":2}; read for the fixed pool context while box-default-size is on for it. A served object\'s counts are the pool: their sum is the total and box-warm-pool-size is ignored. A size left out takes DEFAULT_WARM_POOL_SIZES (4/2/2). The total is clamped in code to 20, filled smallest size first (15/15/15 is 15/5/0), with a warning; no size has a limit of its own. Unset or malformed (not an object, or a count that is not a whole number of 0 or more) is the single-size pool of box-warm-pool-size.',
  },
  'browser-pane-chromium-enabled': {
    kind: 'boolean', fallback: false, server: ['user+box'], client: false, lifecycle: 'release', addedIn: '#1804',
    purpose: 'On: a browser pane asked of a box with no Chromium has the agent look again and, when there is still none, install it (sudo -n snap install chromium), the pane showing the install and opening when it is done. Off: the pane says the box has no Chromium and how to add it. Only for an agent that announces browser-pane-chromium-v1; read for the project\'s owner and box at each pane request.',
  },
  'browser-pane-guest-kill-switch': {
    kind: 'boolean', fallback: false, server: ['user+box'], client: false, lifecycle: 'kill-switch', addedIn: '#520',
    purpose: 'On: no guest browser panes at all. Checked at every guest attach and every 30 s on each live guest socket, which it closes; read for the project\'s owner and box.',
  },
  'browser-pane-guest-max-concurrent': {
    kind: 'number', fallback: 5, server: ['user+box'], client: false, lifecycle: 'config', addedIn: '#520',
    purpose: 'Guest browsers per box, live plus parked; clamped to 0..10 here and in the agent (one signed-in webapp tab is about 1.3 GB); read for the owner and box.',
  },
  'browser-pane-pr-auto-share-default': {
    kind: 'boolean', fallback: false, server: ['user+box+repo'], client: false, lifecycle: 'config', addedIn: '#681',
    purpose: 'Whether a project shares the PRs its owner opens automatically (4c) until its owner saves the PR previews settings; saving keeps what the dialog showed. Read for the owner, the box and the project\'s repository, so a repository can default on.',
  },
  'browser-pane-pr-draft-shares-enabled': {
    kind: 'boolean', fallback: false, server: ['user+box+repo'], client: false, lifecycle: 'release', addedIn: '#681',
    purpose: 'A draft pull request may have a link share: shared automatically when it is opened, and from the Share preview button. Read for the owner, the box and the project\'s repository.',
  },
  'browser-pane-preview-share-ttl-hours': {
    kind: 'number', fallback: 24, server: ['user+box'], client: true, lifecycle: 'config', addedIn: '#520',
    purpose: 'A preview share\'s default lifetime in hours; clamped to 1..168 (services/previewShareRules.ts ttlHours); read for the owner and box.',
  },
  'chat-agents-panel-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: true, lifecycle: 'release', addedIn: '#2291',
    purpose: 'Simple UI chat: the agents a session starts (its termag asks and spawned sessions) leave the sidebar and are listed with its subagents in its context card instead; the session\'s card reads Needs you when one of them waits on you, else Working while one works. The browser reads it for the sidebar (its Projects and tabs views) and its rail (frontend/src/chat/agentsOutOfSidebar.ts). The server reads it for the caller on GET /api/projects/:id/chat/agents and POST …/chat/agents/keep, Keep as a session (routes/chatAgents.ts: 404 agents-panel-off while it is off), for the caller of POST /api/cli/v1/launch (`termag launch`, routes/cliLaunch.ts), which answers 404 agents-panel-off while it is off, for whoami\'s features.agentsPanel (routes/cliFeatures.ts), which tells termag-desktop to hide ask and spawn threads too, and for the project owner on every chat send: a Claude turn whose box announces chat-agents-panel-v1 hears of its Agents panel and `termag launch` in its system prompt (agent/chat-runner.js AGENTS_PANEL_PROMPT). Off, the sidebar nests them under their session, as before, and no turn hears of either.',
  },
  'chat-codex-astra-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: false, lifecycle: 'release', addedIn: '#2356',
    purpose: 'Offers GPT-6.2 Astra on Bedrock in chat, CLI and automation model pickers, and allows it at launch and in the Bedrock gateway. Requires chat-codex-enabled. Read for the person and for the box owner at the gateway. Off, a stored Astra choice stays visible in history and the person must pick an available model for the next turn.',
  },
  'chat-codex-enabled': {
    kind: 'boolean', fallback: false, server: ['user', 'user+box'], client: true, lifecycle: 'release', addedIn: '#1998',
    optIn: { title: 'Codex in chat', line: 'Choose a GPT model to use Codex in a new or existing chat with Full access.', entry: 'codex-gpt-in-chat' },
    purpose: 'Simple UI chat: Codex on OpenAI\'s GPT models is a choice in the model picker (a GPT section), for a new session and for a Claude chat\'s next message (the session switches engine, claude-chat to codex-chat, and back on a Claude pick). Its turns run `codex app-server` on the box (agent/codex-app.js, agent chat-codex-v2) on GPT models on Amazon Bedrock through the Claude gateway, with the box token (no OpenAI login); the models are the orchestrator\'s CODEX_BEDROCK_MODELS. Read for the box\'s user by the gateway\'s check too: a call under /openai/ is refused when off (services/claudeAuthz.ts). Read for the sender on the server: GET /api/providers/models lists codex-chat\'s models only when on, and a send or create that picks Codex is refused when off (403, code codex-off), and so is every send to a chat already on Codex, a follow-up that picks nothing included, so off is a kill switch; such a chat still reads, and a pick of a Claude model takes it back. The browser reads it for the picker\'s GPT section and What\'s new. Off, the picker offers Claude and Fireworks only, as before.',
  },
  'chat-codex-migration-enabled': {
    kind: 'boolean', fallback: false, server: ['user+box'], client: false, lifecycle: 'release', addedIn: '#2366',
    purpose: 'Routes qualifying regular chat turns through Codex with their existing inference provider. Requires chat-codex-enabled, an eligible author and effective access mode, and a worker that can serve the selected route. A worker advertising chat-codex-checkout-v1 is also asked whether the chat\'s checkout and settled Full-access mode can run Codex (routes/chat.ts codexCheckoutAllowsMigration, the box\'s own codexTreeRefusal and turnModeFor), so a pull request\'s review chat or an unattended Auto-capped tree keeps Claude while an owner with review-chat-approvals-enabled on still migrates on the project\'s own attended tree; an older worker keeps the coarser guard, where a send that would carry approvals never migrates. Fireworks compact additionally requires the chat\'s existing Codex thread. Off retains legacy dispatch for new turns.',
  },
  'chat-composer-resize-enabled': {
    kind: 'boolean', fallback: false, server: [], client: true, lifecycle: 'release', addedIn: '#2002',
    purpose: 'New chat: drag the prompt textarea vertically to see more of the initial message. Off, its size is unchanged.',
  },
  'chat-composer-tips-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: true, lifecycle: 'release', addedIn: '#2655',
    purpose: 'Simple UI chat: a tip card above the composer that tells a person about a feature when it would help them, with a button that turns it on, Snooze and Dismiss (frontend/src/chat/tips/registry.ts; the first is idle compaction). Read for the person on /api/composer-tips, which keeps what they saw, snoozed and dismissed (TipState) and answers 403 chat_composer_tips_disabled when off, and by the browser for the card. Each tip also needs its own feature on. Off, no tip shows.',
  },
  'chat-confined-mcp-enabled': {
    kind: 'boolean', fallback: false, server: ['user+box'], client: false, lifecycle: 'kill-switch', addedIn: '#1431',
    purpose: 'Simple UI chat: a confined turn (dontAsk, auto) of the box\'s owner gets their MCP broker connectors, rebuilt by the box from its record, with a reviewed allowlist of read tools (services/chatConfinedMcp.ts CATALOG_READ_TOOLS; dontAsk refuses every other MCP call, auto hands it to its classifier), and anyone else\'s turn on that box (a sharee\'s) gets none, a bypassPermissions one included. An automation\'s turns get them only when all the run produces stays with the owner: a private space of theirs or none, no Slack report or channel, the project shared with nobody (services/chatConfinedMcp.ts automationStaysWithOwner). Read for the owner and the box on each send and Open in full UI, and on an automation run\'s brief; needs agent chat-confined-mcp-v1. Kept as a kill switch (a trust boundary): off, or on an older agent, confined turns load no MCP server and bypass turns load the box\'s own.',
  },
  'chat-context-breakdown-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: true, lifecycle: 'release', addedIn: '#2298',
    purpose: 'Simple UI: the context ring shows Claude\'s context breakdown (system prompt, tools, MCP, agents, memory files, skills, messages, free space, the autocompact buffer) after every reply, without the person typing /context. Read for the sender of a chat message: on, the turn tells the box (contextBreakdown), whose live Claude turn asks Claude Code for it with a get_context_usage control request on stdin once it has answered (agent/chat-turn.js): no model call and no tokens, about 0.2 s before stdin closes. The box slims the answer to its categories (agent/chat-runner.js contextBreakdownEvent) and keeps the newest one on the turn record for a reload. The browser reads it only for the ring\'s hint before the first reading (it fills in after the next reply) and What\'s new. Off, or on an older agent, the ring shows a breakdown only after /context, as before. The desktop learns it from whoami (`features.contextBreakdown`, routes/cliFeatures.ts): its ring asks the thread\'s box for Claude\'s breakdown only while it is on.',
  },
  'chat-file-attachments-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: true, lifecycle: 'release', addedIn: '#1478',
    purpose: 'Simple UI: any file attached to a chat message that does not go in its text (a zip, a spreadsheet, a binary, text over the inline cap) is uploaded through POST …/chat/files and kept in the chat\'s checkout on its box (agent chat-files-v1, chat-file-put), and the message names its path. Read for the person attaching: GET …/chat says fileInput, and the upload route answers 404 when off; the browser reads it too, to hide the upload and for its What\'s new entry. Off, the composer takes images, PDFs and text files only, as before.',
    optIn: { title: 'Attach any file', line: 'Drop, paste or pick any file, up to 20 MB, and it\'s copied to your session\'s box for Claude to open.', entry: 'chat-any-file' },
  },
  'chat-generative-ui-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: true, lifecycle: 'kill-switch', addedIn: '#793',
    purpose: 'Simple UI: generative UI in the SDK chat. A ```spec fence in a reply (a json-render spec over a fixed catalog of LaunchPad components, chat/genui/catalog.ts) is drawn as those components, and their buttons and forms answer the agent with an ordinary chat message (chat/genui/action.ts). Read for the sender of a chat message: on, the turn gets the catalog\'s system prompt (services/chatGenUi.ts, agent chat-genui-v1). Off, a spec fence is a plain code block and no prompt is sent.',
  },
  'chat-generative-ui-hint-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: false, lifecycle: 'release', addedIn: '#898',
    purpose: 'Generative UI\'s prompt, split: read for the sender of a chat message that gets generative UI (chat-generative-ui-enabled). On, a box agent that files the prompt (chat-genui-v2) gets the hint too: its turn carries only the hint (a few hundred tokens: when UI helps, the components, read the reference first) and the whole prompt is a file the agent reads before its first UI. Off, or an older agent, every such turn carries the whole prompt (about 11k tokens), as before.',
  },
  'chat-handoff-ui-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: true, lifecycle: 'release', addedIn: '#2322',
    purpose: 'Simple UI chat: Hand off… in the context ring\'s popover and the session\'s ⋯ menu. The chat\'s agent writes a handoff in a turn of its own (goal, state, decisions, open questions, gotchas, next steps, refs), steered by the person\'s note; then the box clears the context and the next turn starts from that handoff, told it in the box notice ahead of the person\'s text (agent/chat-handoff.js). The transcript shows the write turn as a divider and the handoff as a card. Read for the person on POST …/chat/handoff and by the browser for the buttons; needs agent chat-handoff-v1. Off, nothing offers it and the route answers 404.',
  },
  'chat-idle-compaction-default': {
    kind: 'boolean', fallback: false, server: ['user'], client: false, lifecycle: 'config', addedIn: '#2351',
    purpose: 'Settings, Chat, Idle compaction: its value for a person who has not chosen (User.idleCompaction null). Read for the person on GET /auth/me and by the idle sweep; their own choice beats it.',
  },
  'chat-idle-compaction-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: false, lifecycle: 'kill-switch', addedIn: '#2351',
    purpose: 'Idle compaction (services/idleCompactionSetting.ts): a person may have their long Claude chats compacted once idle, before the prompt cache goes cold, by a setting in Settings, Chat (User.idleCompaction, else chat-idle-compaction-default). Read for the chat owner on GET /auth/me (idleCompaction) and PUT /auth/me/preferences, which refuses it 403 chat_idle_compaction_disabled when off, and by the idle sweep. Off, the setting is hidden and nothing is compacted for being idle. Kept as a kill switch for the background spend on boxes.',
  },
  'chat-idle-compaction-full-access-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: false, lifecycle: 'release', addedIn: '#2358',
    purpose: 'Idle compaction of Full access chats (services/idleCompactionSetting.ts idleCompactionFullAccess), a trust call: read for the chat owner by the idle sweep, and for the person on GET /auth/me (idleCompactionFullAccess, beside idleCompaction), so Settings says "Full access chats aren\'t compacted while idle" only while it is off. On, a Full access session (bypassPermissions) is compacted in its own mode with nobody watching, on a box with chat-compact-bare-v1, chat-compact-unchanged-v1 (only on the checkout its owner\'s last turn ended on) and chat-compact-isolated-v1 (none of the box user\'s or the checkout\'s Claude config: no hook, apiKeyHelper, plugin or MCP server of theirs), so its cache holds, and each such compact logs [IDLE-COMPACT-FULL-ACCESS] and sends chat.idle_compacted with fullAccess. Off, the sweep refuses it (409 unattended-mode) as before. Decided 11-24 for one person\'s own chats; widening it is a new trust call.',
  },
  'chat-multiplayer-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: true, lifecycle: 'release', addedIn: '#2665',
    purpose: "Multiplayer chat: an owner invites people by name into one of their chats, and those who join prompt the same agent, on the owner's box as the owner. Read for the chat's owner, on every member request, so one owner's rule turns it on for their chats: invites, membership, presence and typing, member access to that one chat's routes (never terminals, files or other sessions), Can approve, Can wake, and the sender line the agent reads. Off, every invite and member route answers 404 and members reach nothing; their rows stay for when it is back on. Also read for each invitee: the Invite dialog offers only people it is on for (GET /api/users/search for=chat-invite), an invite to someone it is off for is refused not-enabled, and they see no invites and can't accept one (409 not-enabled, the row stays invited).",
  },
  'chat-nested-agents-enabled': {
    kind: 'boolean', fallback: false, server: [], client: true, lifecycle: 'release', addedIn: '#1536',
    purpose: 'Simple UI: the agents an agent runs, nested under it, and Archive in Files. In a chat\'s drawer and context card, a subagent\'s own subagents and an ask\'s own subagents and asks sit under its row; in a space\'s Files, an agent\'s Claude subagents sit under it, read when its row is expanded, and a session\'s ⋮ has Archive, which moves it and the agents under it to an Archived fold (Workstream.explorerArchivedAt, POST …/workstreams/:id/explorer-archive, owner only; the session and its box are untouched) with Unarchive. Off, both lists are flat as before and Files offers no archive.',
    optIn: { title: 'Nested agents', line: 'The subagents and asks each agent starts, nested under it in the agents drawer, the context card and Files.', entry: 'nested-agents' },
  },
  'chat-plan-spend-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: false, lifecycle: 'kill-switch', addedIn: '#705',
    purpose: 'Simple UI: the session composer\'s context ring shows the box owner\'s Claude Enterprise monthly spend. Read for the project\'s owner when they send a chat message, which asks the box to read the spend from Anthropic\'s undocumented usage endpoint with its claude.ai login after the answer, at most once a minute, and to send only the numbers to the owner\'s view; off, and for a collaborator\'s send, the box never calls the endpoint and the ring shows no spend.',
  },
  'chat-selfhost-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: true, lifecycle: 'kill-switch', addedIn: '#2271',
    purpose: 'Grants managed Self-hosted chat access to approved Termag user IDs. Checked when a model is offered, when a turn is authorized, and on each inference request. The browser reads it only for its What\'s new entry, which waits until a person has the flag on.',
  },
  'chat-session-heal-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: false, lifecycle: 'release', addedIn: '#2267',
    purpose: 'Chat sends: when the chat\'s recorded Claude session has no transcript on the box, the box agent (chat-session-heal-v1) moves a transcript it finds under another directory into the turn\'s, or else starts a new session, keeps the old one as an earlier session, and the transcript says so. Read for the sender on every chat send; off, the turn resumes the recorded session as before, which fails every send with error_during_execution when the box has no transcript for it.',
  },
  'chat-session-references-enabled': {
    kind: 'boolean', fallback: false, server: [], client: true, lifecycle: 'release', addedIn: '#947',
    purpose: 'Simple UI: drag a session from the sidebar (a row or a tab) into a composer, and the message gets a reference to it at the drop point: what the sidebar calls it and the `termag ask` (with --thread for an ask\'s chat) that messages it. A session that can\'t be asked (shared, a cloud session, not on a box of yours) says why instead. No server side: the drag is all browser, and an ask checks itself.',
  },
  'chat-sidebar-recent-order-enabled': {
    kind: 'boolean', fallback: false, server: [], client: true, lifecycle: 'release', addedIn: '#1812',
    purpose: 'Order the chat sidebar spaces and their sessions by latest session activity, without manual reordering.',
  },
  'chat-subagents-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: true, lifecycle: 'release', addedIn: '#932',
    purpose: 'Simple UI: subagents in the SDK chat. Under the chrome refresh an Agent call is a row that opens the subagent\'s whole transcript in the side panel\'s agent tab, read from its box by GET …/chat/subagents/:agentId (agent chat-subagents-v1). It also answers the asks a chat sent (`termag ask` from Bash; GET …/chat/asks). Off, the call is a tool card and both routes answer 404.',
  },
  'chat-turn-notifications-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: true, lifecycle: 'release', addedIn: '#546',
    purpose: 'Simple UI: notify a person who opted in when a chat they can see finishes its turn (web push, else the open tab); off, nothing is sent and the Settings switch is hidden.',
    optIn: { title: 'Notify me when a chat is ready', line: 'A notification when a chat finishes its turn, once you switch it on in Settings.', entry: 'chat-turn-notifications' },
  },
  'chat-worktree-sessions-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: true, lifecycle: 'release', addedIn: '#701',
    purpose: 'Simple UI: New session on one of your boxes that already has the repository in one of your chat projects can start as a worktree of that project, from a freshly fetched origin/<default> or off its checkout, with its permissions; from a fetch it asks Full access or Read only as a fresh clone does (Full access only on a project with its trust tick). Read for the caller of POST /api/projects/:id/workstreams with a `fetch`: on, the fetch is honoured, and a box with worktree-fetch-attended-v1 leaves the tree unmarked (a person asked for it); off, the fetch is dropped and the add is a plain branch-off from the body\'s base, as before. Off, New session offers no worktree.',
  },
  'claude-code-update-policy': {
    kind: 'json', fallback: null, server: ['user+box', 'orchestrator'], client: false, lifecycle: 'config', addedIn: '#0',
    purpose: 'Claude Code update policy: floor, target (latest, stable or x.y.z), restart (none, idle, force), drainSec (0..3600), forceAfterHours (1..168); malformed keys fall back one by one to DEFAULT_CLAUDE_UPDATE_POLICY (services/claudeUpdatePolicy.ts). The floor goes to a v3 runner wrapper as --claude-floor. mode (off, manual or auto; services/toolUpdate/gate.ts): off turns off the Software tab\'s actions (404 claude_update_off), the sweep and session restarts, and keeps the floor, and nothing else: a box\'s policy is floor only, restart none, and a v3 runner wrapper still enforces the floor; manual, the routes are on and the sweep does nothing; auto, the sweep runs it too. A missing or malformed mode is off, and so is a value the flag source cannot serve (each logged once).',
  },
  'claude-context-tokens': {
    kind: 'number', fallback: 400000, server: ['user+box'], client: false, lifecycle: 'config', addedIn: '#1739',
    purpose: "The context size, in tokens, at which Claude Code on termag's Bedrock gateway auto-compacts, for the box's owner: delivered with the gateway settings as CLAUDE_CODE_AUTO_COMPACT_WINDOW, so every Claude Code run on the box that reads the owner's settings (panes, chats, ask threads, automations) compacts there and keeps the model's own window. 0 (or below) is the model's full window: no variable. Anything else is rounded and clamped to Claude Code's 100000..1000000 (services/claudeGateway.ts autoCompactWindow). A change reaches a box at its next credential delivery and a Claude Code process at its next launch. Read for the owner and box.",
  },
  'claude-prompt-cache-ttl': {
    kind: 'string', fallback: '', server: ['user+box'], client: false, lifecycle: 'config', addedIn: '#1785',
    purpose: "The prompt cache TTL of Claude Code on termag's Bedrock gateway, for the box's owner: `1h` or `5m`, delivered with the gateway settings as CLAUDE_CODE_PROMPT_CACHE_TTL, so the main conversation of every Claude Code run on the box that reads the owner's settings (panes, chats, ask threads, automations) writes its cache with that TTL. Empty, or any other value, leaves the variable out: Claude Code's own choice, 5 minutes on Bedrock (services/claudeGateway.ts promptCacheTtl). One value per owner and box, not per session kind; subagents read a different variable, claude-subagent-prompt-cache-ttl's. A change reaches a box at its next credential delivery and a Claude Code process at its next launch. Read for the owner and box.",
  },
  'claude-runner-anthropic-git-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: false, lifecycle: 'release', addedIn: '#287',
    purpose: 'A Claude Code cloud session fetches and pushes through Anthropic-managed git with the owner\'s claude.ai GitHub token; the termag GitHub credential becomes advisory for it.',
  },
  'claude-runner-auto-box-max-boxes': {
    kind: 'number', fallback: 5, server: ['user'], client: false, lifecycle: 'config', addedIn: '#1592',
    purpose: 'The ceiling on auto-box for an owner whose every ready box already runs 3 cloud sessions: they get another box only while they have fewer ready boxes than this. A whole number clamped to 1..20, the 5 fallback when it is not a number (services/claudeRunnerSpawn.ts clampAutoBoxMaxBoxes); it never stops a boxless owner\'s first box. Read for the owner.',
  },
  'claude-runner-auto-user-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: false, lifecycle: 'release', addedIn: '#288',
    purpose: 'The spawn route creates the termag user for a first-time Claude Code cloud session owner the allowlist admits; read on the claude:<account id> placeholder key.',
  },
  'claude-runner-slack-notices-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: false, lifecycle: 'release', addedIn: '#289',
    purpose: 'A Slack DM to a Claude Code cloud session\'s owner about what termag did or needs for it: one per owner, session and refusal, and a weekly GitHub reminder.',
  },
  'claude-subagent-prompt-cache-ttl': {
    kind: 'string', fallback: '', server: ['user+box'], client: false, lifecycle: 'config', addedIn: '#2378',
    purpose: "The prompt cache TTL of the requests Claude Code on termag's Bedrock gateway makes outside the main conversation (subagents, workflows, forks, compaction, titles), for the box's owner: `1h` or `5m`, delivered with the gateway settings as CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL. Empty, or any other value, leaves the variable out: Claude Code's own choice, 5 minutes on Bedrock (services/claudeGateway.ts promptCacheTtl). A one-hour write costs 1.6x a five-minute one, so it pays only for owners whose subagents' caches expire between their own requests; target those owners rather than everyone (\"Prompt cache TTL\"). A change reaches a box at its next credential delivery and a Claude Code process at its next launch. Read for the owner and box.",
  },
  'cli-chat-read-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: true, lifecycle: 'kill-switch', addedIn: '#2410',
    purpose: "The CLI's chat read (`termag chat read`): reading a chat's transcript from the CLI, and a box agent's browser-approved grants to read a chat (routes/cliChatRead.ts, cliChatReadApproval.ts, services/cliChatReadFlag.ts), read for the person. Off (the fallback, and while the flag source cannot answer) the three routes answer 403 `chat_read_disabled` and the approval page refuses, so it can be turned off without a bake. A kill switch kept on: the browser also reads it for the What's new entry (that entry shows while it is on).",
  },
  'codex-context-tokens': {
    kind: 'number', fallback: 0, server: ['user+box'], client: false, lifecycle: 'config', addedIn: '#2386',
    purpose: "The context size, in tokens, at which Codex chat turns (chats, asks and automations on Codex, whether on Bedrock through termag's gateway or on the Vercel AI Gateway) auto-compact, for the box's owner: delivered with the Claude gateway settings as TERMAG_CODEX_AUTO_COMPACT_TOKENS, which the box's chat runner writes into each Codex turn's config.toml as model_auto_compact_token_limit (agent/chat-runner.js codexCompactLimitOf). 0 (or below) is Codex's own, 90% of the model's window: no variable. Anything else is rounded and clamped to 64000..1000000 (services/claudeGateway.ts codexAutoCompactTokens). A turn on Bedrock compacts by 250k whatever this says, and at 250k when it is 0 (agent/chat-runner.js codexCompactLimitFor): below the 272k input at which Bedrock bills a whole request at long-context rates, which also keeps most threads' requests under the 32,000,000 bytes Bedrock refuses with Input is too long (a thread's re-sent encrypted reasoning counts bytes, not tokens). A change reaches a box at its next credential delivery and a Codex turn at its next start. Read for the owner and box.",
  },
  'codex-pane-space-memory-enabled': {
    kind: 'boolean', fallback: false, server: ['user+box'], client: true, lifecycle: 'release', addedIn: '#2464',
    purpose: 'A native Codex agent pane loads its session\'s space memory. Read for the project\'s owner and box each time the orchestrator starts a Codex pane (sendForProject, services/codexPaneMemory.ts): on, codex-session-start carries spaceMemory: true to an agent that announces codex-pane-memory-v1. The agent passes that to the pane\'s status bridge as TERMAG_PANE_SPACE_MEMORY=1 (agent/codex-resource-env.js). The bridge then gives each thread the TUI starts or resumes the index of the space its chat was started in with thread/inject_items, as reference data under Termag\'s policy, and adds a notice after a turn when the memory changed (agent/codex-pane-memory.js). Off, or with an older agent, the pane loads no space memory, as before. A pane that is already running keeps what it started with until it restarts. The browser reads it only for its What\'s new entry.',
  },
  'codex-pane-thread-resume-enabled': {
    kind: 'boolean', fallback: false, server: ['user+box'], client: false, lifecycle: 'release', addedIn: '#2465',
    docs: 'docs/agents/gotchas.md',
    purpose: 'A native Codex agent pane takes its own conversation back up: reconstruction, a workstream or project rename and a resume with no id send resumeThread on codex-session-start, to a box whose agent announces codex-pane-thread-v1 (agentRuntime.ts codexThreadFields). Read for the pane\'s owner and box (services/codexPaneThreadFlag.ts). Off, a relaunch starts a fresh conversation, as before, and sends keepThread so the box keeps the record for when the flag goes on. A dead --remote client the box reports (codexOrphan) is relaunched either way.',
  },
  'codex-update-policy': {
    kind: 'json', fallback: null, server: ['user+box'], client: false, lifecycle: 'config', addedIn: '#1076',
    purpose: 'Codex update policy, the shape of claude-code-update-policy: floor, target (latest or x.y.z; Codex has no stable tag), restart (none, idle, force), drainSec (0..3600), forceAfterHours (1..168); malformed keys fall back one by one to DEFAULT_CODEX_UPDATE_POLICY (services/codexUpdatePolicy.ts: floor 0.131.0 from the advisories, restart none). mode (off, manual or auto; services/toolUpdate/gate.ts): off turns off the Software tab\'s actions (404 claude_update_off), the sweep and session restarts, and keeps the floor, and nothing else: a box\'s policy is floor only, restart none; manual, the routes are on and the sweep does nothing; auto, the sweep runs it too. A missing or malformed mode is off, and so is a value the flag source cannot serve (each logged once).',
  },
  'comment-notifications-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: true, lifecycle: 'release', addedIn: '#2830',
    purpose: 'Comment notifications: an inbox row when someone replies in a page comment thread you are in, or starts one on a page in a space you own (services/commentNotifications/recipients.ts), live on the status socket, and the inbox routes (routes/notifications.ts). Read for the recipient when rows are written (off: none is written for them) and for the caller on GET/POST/PATCH /api/notifications (off: 404 notifications_disabled). Meaningful only where page-comments-enabled is on. Its own flag rather than page-comments-enabled because it starts with a different audience, and later waves push to devices and write to Slack.',
  },
  'cursor-spend-estimate-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: true, lifecycle: 'release', addedIn: '#2550',
    purpose: 'User spend\'s Cursor estimate: GET /api/usage/spend (routes/usageSpend.ts) and its CLI mirror (routes/cliSpendPrisma.ts) add `cursorEstimate`, the tmux poller\'s Cursor tokens this month priced at Cursor\'s last per-token Auto rate (services/cursorSpendEstimate.ts). It is display only: not in the ledger, priceRow, the month or today totals, byProvider or coverage. The browser shows it as its own line labelled an estimate. Read for the caller on the server, which decides: off, the answer has no `cursorEstimate` and the browser shows nothing. The browser reads it only for its own What\'s new entry (cursor-spend-estimate), which shows while it, usage-spend-enabled, usage-pace-enabled and simple-ui-chrome-refresh-enabled are all on (the simple UI shows the summary only in the sidebar usage widget, which needs the last two); in the flag source it is available to client-side SDKs (on in test and production, checked 2026-12-07). The combined user-spend entry (your-spend) does not name it and never mentions the estimate, so it shows to people with the estimate off. It covers only Cursor panes the orchestrator\'s own tmux poller sees (local sessions), not Cursor on a remote box, where the estimate stays null. Takes effect only where usage-spend-enabled is on.',
  },
  'cursor-update-policy': {
    kind: 'json', fallback: null, server: ['user+box'], client: false, lifecycle: 'config', addedIn: '#1080',
    purpose: 'Cursor agent update policy, the shape of claude-code-update-policy: floor and target are Cursor builds (YYYY.MM.DD-<hex>), target also latest; restart (none, idle, force), drainSec (0..3600), forceAfterHours (1..168); malformed keys fall back one by one to DEFAULT_CURSOR_UPDATE_POLICY (services/cursorUpdatePolicy.ts: floor 2025.09.17-25b418f from the CLI advisories, restart none). mode (off, manual or auto; services/toolUpdate/gate.ts): off turns off the Software tab\'s actions (404 claude_update_off), the sweep and session restarts, and keeps the floor, and nothing else: a box\'s policy is floor only, restart none; manual, the routes are on and the sweep does nothing; auto, the sweep runs it too. A missing or malformed mode is off, and so is a value the flag source cannot serve (each logged once).',
  },

  'daily-theme-enabled': {
    kind: 'boolean', fallback: false, server: [], client: true, lifecycle: 'kill-switch', addedIn: '#1338',
    docs: 'docs/daily-theme.md',
    purpose: 'Theme of the day: the "Theme of the day" option in Settings → Appearance, and whether today\'s dated reskin (frontend/src/theme/daily/<Pacific date>/) loads for a person who turned it on. Off, nothing of a day\'s theme is fetched or applied, ?dailyTheme= previews included (nor is an override remembered), and the option is hidden; a saved choice is kept. Kept as the kill switch for a bad day\'s theme, since every day is agent-written CSS and sprite code: not removed after rollout. No server side: the theme validator accepts the key either way.',
  },
  'demo-voice-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: true, lifecycle: 'release', addedIn: '#2596',
    purpose: 'Demo voice enrollment in Settings and its What’s new entry, read for the signed-in user, and the server-side guard on personal demo voice enrollment, preview and attended narration for internal users. Off, the browser hides the section and skips all account voice requests, and the server refuses enrollment, preview and narration.',
  },
  'desktop-live-chat-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: false, lifecycle: 'kill-switch', addedIn: '#1230',
    purpose: 'The termag desktop\'s live chat: POST /api/cli/v1/projects/:id/chat/messages and /chat/interrupt, turns on a chat\'s runner as web sends and stops them, under web\'s rule of who may: the chat\'s owner or a person it is shared with (routes/cliChats.ts), and whoami features.liveChat; /chat/approvals, the owner\'s Allow or Deny, as web\'s (review-chat-approvals-enabled too). Off, all three answer 404 not_found and the desktop keeps handing the session over.',
  },
  'desktop-mac-threads-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: false, lifecycle: 'release', addedIn: '#2044',
    purpose: 'Mac-only desktop threads in termag web: the termag desktop copies each thread that runs on the Mac itself (title, status, transcript, sealed under the chat transcript key) to termag through /api/cli/v1/desktop/devices (routes/cliDesktopThreads.ts), and pulls the replies termag web queues for it; whoami features.macThreads tells the desktop. Off, those routes answer 404 not_found and the desktop uploads nothing, except the delete of a Mac, which always works so turning the sync off removes its copies. Within the flag the sync is on by default, with a desktop setting to turn it off.',
  },
  'desktop-thread-sessions-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: false, lifecycle: 'release', addedIn: '#2032',
    purpose: 'A termag desktop thread started in a project\'s own checkout on a box gets a termag web session of its own (services/threadChat.ts): POST /api/cli/v1/projects/:id/chat/threads makes the thread\'s `thread-<hash>` chat, owner and device sign-in only, and the thread holds it, so web lists it, reads it and can take it back; whoami features.threadSessions tells the desktop to call it. Off, the route answers 404 not_found and the desktop calls nothing, so such a thread\'s turns stay under the project\'s Lab session.',
  },
  'devin-update-policy': {
    kind: 'json', fallback: null, server: ['user+box'], client: false, lifecycle: 'config', addedIn: '#1087',
    purpose: 'Devin CLI update policy, the shape of claude-code-update-policy: floor, target (latest or x.y.z), restart (none, idle, force), drainSec (0..3600), forceAfterHours (1..168); malformed keys fall back one by one to DEFAULT_DEVIN_UPDATE_POLICY (services/devinUpdatePolicy.ts: floor 3000.11.92, no advisory gives one; restart none). mode (off, manual or auto; services/toolUpdate/gate.ts): off turns off the Software tab\'s actions (404 claude_update_off), the sweep and session restarts, and keeps the floor, and nothing else: a box\'s policy is floor only, restart none; manual, the routes are on and the sweep does nothing; auto, the sweep runs it too. A missing or malformed mode is off, and so is a value the flag source cannot serve (each logged once).',
  },
  'docker-update-policy': {
    kind: 'json', fallback: null, server: ['user+box'], client: false, lifecycle: 'config', addedIn: '#1305',
    purpose: "Docker update policy, the shape of claude-code-update-policy: floor and target (latest or x.y.z, Docker Engine's version; the box installs only what download.docker.com lists, and moves containerd.io and the plugins to that repository's newest), restart (ignored: a run only ever happens at the box's start, before any container runs), drainSec, forceAfterHours; malformed keys fall back one by one to DEFAULT_DOCKER_UPDATE_POLICY (services/dockerUpdatePolicy.ts: floor 29.9.3, the newest Docker Engine advisory's fix, target latest, restart none). mode (off, manual or auto; services/toolUpdate/gate.ts): off turns off the Software tab's actions (404 claude_update_off), the sweep and session restarts, and keeps the floor, and nothing else: a box's policy is floor only, restart none; manual, the routes are on and the sweep does nothing; auto, the sweep runs it too. A missing or malformed mode is off, and so is a value the flag source cannot serve (each logged once).",
  },
  'effort-choice-enabled': {
    kind: 'boolean', fallback: false, server: ['user+box'], client: false, lifecycle: 'release', addedIn: '#2118',
    purpose: "The effort kept on an agent row (Workflow.effort, services/effortChoice.ts) for turns nobody sends by hand, chosen from the CLI: `project create --effort`, `automation create|edit --effort`, `termag ask --effort`. Read for the person and the box: on, a create or edit stores it (refused with effort_not_offered when the model takes none of it) and an automation's runs and an ask thread's turns run at it, on a box with chat-effort-v1 (asks: ask-effort-v1). Off, a requested effort is ignored and the answer says why (effortIgnored), and a stored one is not applied. The simple UI's own per-message effort is unaffected.",
  },
  'empty-box-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: false, lifecycle: 'release', addedIn: '#659',
    purpose: 'Lets a new box have termag setup off (the CLI\'s --no-setup, the API\'s setupEnabled: false, a repository\'s .termag/environment.json "setupEnabled": false, which the CLI states): termag manages the box but delivers no skills, agent config or credentials and takes no warm-pool box. The key keeps the feature\'s first name, "empty box". Only gates turning setup off; a box launched with it off keeps it off with the flag off.',
  },
  'environment-pool-enabled': {
    kind: 'boolean', fallback: false, server: ['pool'], client: false, lifecycle: 'kill-switch', addedIn: '#1453',
    purpose: 'Environment pools: stopped boxes per shared environment with its repositories cloned and its setup run (services/envPool.ts). Off, nothing is prepared or claimed from them, and the boxes already prepared stay stopped. Read for the fixed pool context.',
  },
  'environment-pool-sizes': {
    kind: 'json', fallback: null, server: ['pool'], client: false, lifecycle: 'config', addedIn: '#1453',
    purpose: 'How many env-stopped boxes each shared environment keeps, {"<environment name>": <count>}; an environment not listed has no pool. The total is clamped in code to 20, in name order. Read for the fixed pool context while environment-pool-enabled is on.',
  },
  'environment-selection-enabled': {
    kind: 'boolean', fallback: true, server: ['user'], client: true, lifecycle: 'kill-switch', addedIn: '#1284',
    purpose: 'Environments in the web app and their automatic steps. In the browser: the Environment pickers in New project and New session (and New session\'s ?environment=), the Environments links in both sidebars and the simple UI\'s account menu, the /environments and /chat/environments pages (which redirect home while it is off), and Share\'s "This environment\'s app". On the server, for the project\'s owner: whether a box made for a project sends environment-up after its clone (services/projectEnvironment.ts startEnvironmentAfterClone), so off, no environment\'s steps start on their own. On by default (the fallback), so a flag-source outage keeps both. termag-env on the box, the API, the CLI\'s --environment and the stored environments are not gated.',
  },
  'eventloop-stall-profile-seconds': {
    kind: 'number', fallback: 0, server: ['service'], client: false, lifecycle: 'config', addedIn: '#2074',
    docs: 'docs/agents/observability.md',
    purpose: 'How long, in seconds, an event-loop stall lasts before a worker thread pauses the orchestrator\'s main thread through node:inspector and logs the call stack holding the loop as one `[EVENTLOOP] stall stack` line (services/eventLoop/stallStack.ts), once per stall and at most once per 15 min; 0, the fallback, or anything not above 0 is off. Read for the service context every minute. The name predates the stack: it once gated a CPU profile taken after the stall.',
  },
  'fireworks-default': {
    kind: 'json', fallback: null, server: ['user+box'], client: false, lifecycle: 'release', addedIn: '#2301',
    purpose: 'Fireworks as the default inference for Claude Code sessions with no backend or model picked (services/inferenceDefault.ts resolveDefaultInference), read for the box\'s owner and the box at each pane launch, chat turn and automation run: { "surfaces": ["pane","chat","automation"], "model"?: "<fireworks id>", "fast"?: "<fireworks id>" }. model and fast absent, or not in the person\'s fireworks-models, are that flag\'s default and fast. Any "no" (flag off or unreadable, no gateway, no models, an outdated box agent, an own key missing while required or invalid, the Claude gateway off) is the Bedrock default as before, with a logged reason; an explicit Fireworks or Claude choice is never touched. Null, malformed or {"surfaces":[]}, the off variation, is off. Asks use ask-default-model instead.',
  },
  'fireworks-models': {
    kind: 'json', fallback: null, server: ['user', 'user+box'], client: false, lifecycle: 'config', addedIn: '#585',
    purpose: 'The Fireworks models termag offers a person: the pickers, a launch\'s default and fast model, windows and Claude Code\'s /model menu: { default, fast, models: [{ id, label?, context? }] }. Not an allowlist: the gateway\'s check does not read it, and Fireworks\' account governance decides which models run. Off or malformed = none offered.',
  },
  'fireworks-own-key-required-enabled': {
    kind: 'boolean', fallback: false, server: ['user', 'user+box'], client: false, lifecycle: 'release', addedIn: '#1557',
    purpose: 'What the gateway does for a box whose owner has stored no Fireworks key of their own (Settings, Credentials on your boxes). Off (the fallback): the shared inference key. On: the check refuses the call with "add your Fireworks API key in Settings". A stored key is used either way, and an invalid or expired one is refused either way.',
  },
  'fireworks-tool-search-enabled': {
    kind: 'boolean', fallback: false, server: ['user+box'], client: false, lifecycle: 'release', addedIn: '#2063',
    purpose: "MCP tool search for Claude Code on Fireworks, read for the box's owner and the box at each launch: on, a pane's Claude Code launch on the fireworks backend types TERMAG_TOOL_SEARCH=1 ahead of `termag-credentials launch-settings`, and a chat turn, compact or Open in full UI resume, an ask or an automation run on it carries `toolSearch: true` to the box's chat runner, which runs that script with it (services/chatLaunch.ts; an older agent drops the key); the script then leaves CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS out of the launch's settings, so Claude Code defers MCP tool schemas and loads one only when the model searches for it (a one-word turn on kimi-k3 with the flag source, Atlassian and Slack connected: about 109k input tokens off, 17k on). Off (the fallback), the launch is as before: every MCP tool schema in every request. A box script that predates the variable ignores it. A Claude Code session that started without tool search keeps it off until it is compacted or cleared (Claude Code's rule), and one whose endpoint refuses the request shape retries without it.",
  },
  'gh-update-policy': {
    kind: 'json', fallback: null, server: ['user+box'], client: false, lifecycle: 'config', addedIn: '#1102',
    purpose: 'GitHub CLI update policy, the shape of claude-code-update-policy: floor, target (latest or x.y.z; the box installs only the version cli.github.com\'s apt repository lists), restart (gh has no sessions, so none of them restarts anything), drainSec (0..3600), forceAfterHours (1..168); malformed keys fall back one by one to DEFAULT_GH_UPDATE_POLICY (services/ghUpdatePolicy.ts: floor 2.102.0 from the advisories, restart none). mode (off, manual or auto; services/toolUpdate/gate.ts): off turns off the Software tab\'s actions (404 claude_update_off), the sweep and session restarts, and keeps the floor, and nothing else: a box\'s policy is floor only, restart none; manual, the routes are on and the sweep does nothing; auto, the sweep runs it too. A missing or malformed mode is off, and so is a value the flag source cannot serve (each logged once).',
  },
  'github-broker-actions-logs-enabled': {
    kind: 'boolean', fallback: false, server: ['user+box'], client: false, lifecycle: 'release', addedIn: '#1661',
    purpose: 'GitHub Actions log downloads through the GitHub broker (gh run view --log, gh api .../actions/jobs/<id>/logs). Off (the fallback): the broker refuses them with a 404 that names what works (annotations, the job\'s steps, github.com), since GitHub\'s redirect to signed storage fails from the box. On: the broker\'s check answers with a 302 to a two-minute ticket on the orchestrator, which fetches the log with the owner\'s token and streams it back (services/githubActionsLogs.ts). Envoy passes a check\'s Location to the client already, so the gateway needs no change.',
  },
  'laptop-cli-go-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: true, lifecycle: 'release', addedIn: '#1930',
    docs: 'cli-go/README.md',
    purpose: 'Opts the person\'s laptops in to the prebuilt Go CLI behind the launcher: GET /api/cli/v1/cli-go/laptop (services/cliGoLaptop.ts) hands a signed-in CLI the CI artifact\'s download link, and install.sh (from `termag update`) places it. Off: the next `termag update` removes it, and the launcher is Node\'s again. Unknown (the flag source not ready, an evaluation error) answers 503, and the laptop keeps what it has. Boxes have their own, box-cli-go-enabled. The browser reads it only for What\'s new\'s entry about it.',
  },
  'light-mode-enabled': {
    kind: 'boolean', fallback: false, server: [], client: true, lifecycle: 'release', addedIn: '#819',
    purpose: 'Light mode: the Dark / Light palette picker in Settings → Appearance. Off, the picker is hidden; a palette already saved still applies. No server side: the theme validator accepts the palette key either way. Remove once the light colour values have landed everywhere.',
    optIn: { title: 'Light mode', line: 'Pick a light palette in Settings, under Appearance.', entry: 'light-mode' },
  },

  'mcp-default-connectors': {
    kind: 'json', fallback: null, server: ['user'], client: false, lifecycle: 'config', addedIn: '#913',
    purpose: 'The catalog of OAuth MCP servers the orchestrator offers every user, and its on switch: a JSON array of {name, upstream} (services/mcpConnectors.ts defaultConnectors). Settings → MCP → Available to connect, and POST /api/mcp-connectors/catalog/:name/connect. null (off) or [] offers nothing and that route answers 404; connectors already made from it stay.',
  },
  'mcp-oauth-loopback-servers': {
    kind: 'json', fallback: null, server: ['user'], client: false, lifecycle: 'config', addedIn: '#1288',
    purpose: 'The OAuth MCP servers this user links by pasting the redirect: a JSON array of server URLs as pasted into Settings (matched on scheme, host and path, trailing slash ignored; services/mcpOAuthLoopback.ts). For a listed server termag registers and signs in with http://localhost:53682/callback, and Settings → MCP shows a box for the address the browser lands on (POST /api/mcp-connectors/:id/oauth/paste, which refuses servers off the list). For providers that accept only loopback redirects for unlisted clients (New Relic); a URL comes off once the provider supports termag\'s own callback. null (off) or [] lists nothing.',
  },
  'mcp-oauth-scope-labels': {
    kind: 'json', fallback: null, server: ['user'], client: false, lifecycle: 'config', addedIn: '#1286',
    purpose: 'Labels for the OAuth scopes in Settings → MCP servers\' scope checklist, per authorization server: a JSON object keyed by issuer ("https://mcp.slack.com"), each a list of {scope, label} (services/mcpOAuthScopes.ts parseScopeLabels). A value that is not an object (null, the fallback) uses the built-in Slack table; malformed issuers and entries are skipped with a warning. Unlisted scopes show their raw name.',
  },
  'mcp-slack-revoke-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: false, lifecycle: 'release', addedIn: '#2491',
    purpose: 'Unlinking, deleting or re-pointing a Slack MCP connector revokes its access token at Slack with auth.revoke (services/mcpOAuth.ts revokeSlackToken), read for the connector\'s owner in services/mcpConnectorStore.ts revokeAtUpstream. Off, nothing is sent to Slack and the token stays valid there; the local unlink is the same either way. Slack\'s failures are logged and never block the unlink.',
  },
  'mcp-tool-policy': {
    kind: 'json', fallback: {}, server: ['user'], client: false, lifecycle: 'config', addedIn: '#1763',
    purpose: 'Which tools each MCP server\'s connectors may call, read for the connector\'s owner: a JSON object keyed by MCP server URL (matched as mcp-upstream-allowlist entries are), each value {"allow": [...]} and/or {"deny": [...]} of tool names or prefixes ending in * (services/mcpToolPolicy.ts). The broker check reads the JSON-RPC body of a request to a listed server and refuses a tools/call it doesn\'t allow with a 400 JSON-RPC error naming the tool; a batch with one refused call is refused whole, and an unreadable, encoded, over-limit or key-ambiguous (keys equal once case is folded) body to a listed server is refused. Other methods pass. A server with no entry is unrestricted, and a loaded {} restricts nothing. An entry whose value is malformed allows no tool. A value that is not an object, a key that is not an https URL, or a flag the orchestrator never loaded (no SDK key, SDK not initialised or failed, flag missing) refuses every tools/call, with the reason in the error. Settings → MCP servers says when a connector\'s tools are limited, or all blocked.',
  },
  'mcp-upstream-allowlist': {
    kind: 'json', fallback: [], server: ['user'], client: false, lifecycle: 'config', addedIn: '#1642',
    purpose: 'The MCP server URLs connectors may use, read for the connector\'s owner: a JSON array of https://host[:port][/path] strings, matched on scheme, host, port and a path prefix on a / boundary, trailing slashes ignored, no wildcards (services/mcpUpstreamAllowlist.ts). Every MCP server not on it is refused: when a connector is added, edited or connected (403 mcp_upstream_not_allowed), on every broker call (mcpAuthz, a readable 403), and in Settings → MCP → Available to connect, which hides servers off the list; Settings shows a connector off the list as blocked. API connectors (the API broker) and OAuth endpoints are not checked. The fallback, [], allows nothing; it is served only when the orchestrator never loaded the flag (no SDK key, the SDK not initialised, the flag missing), and those refusals say termag couldn\'t load its allowlist. A value that is not an array allows nothing; entries that do not parse are ignored with a log line. The flag has to exist with the list before any deploy that reads it.',
  },

  'mobile-pane-transcript-enabled': {
    kind: 'boolean', fallback: false, server: [], client: true, lifecycle: 'release', addedIn: '#2372',
    purpose: "Phone /m conversation: a pane Claude's Load earlier reads the session's transcript from the box (GET …/chat/pane-subagents, then …/chat/pane-sessions/:sessionId, as the simple UI's pane chat does) and draws its turns as the desktop does, the start of a reply longer than the screen included. Off, Load earlier shows the pane's output log.",
  },
  'multi-repo-projects-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: true, lifecycle: 'release', addedIn: '#729',
    purpose: 'Creating a project that holds several repositories (the New project dialog\'s Add another repository, and the simplified UI picker\'s multi-select); off, POST /api/projects refuses `repos`. Also `termag ask <box>/<project>:<repo>` into one of their repositories; off, every ask into a multi-repo project is refused 409 `multi_repo_disabled`. Existing multi-repo projects keep working either way.',
  },
  'node-update-policy': {
    kind: 'json', fallback: null, server: ['user+box'], client: false, lifecycle: 'config', addedIn: '#1113',
    purpose: 'Node update policy, the shape of claude-code-update-policy: floor, target (latest: the newest release of the box\'s major; or x.y.z in that major), restart (no session is restarted in this version, so none of them changes anything), drainSec (0..3600), forceAfterHours (1..168); malformed keys fall back one by one to DEFAULT_NODE_UPDATE_POLICY (services/nodeUpdatePolicy.ts: floor 24.22.3 from the security releases, restart none). mode (off, manual or auto; services/toolUpdate/gate.ts): off turns off the Software tab\'s actions (404 claude_update_off), the sweep and session restarts, and keeps the floor, and nothing else: a box\'s policy is floor only, restart none; manual, the routes are on and the sweep does nothing; auto, the sweep runs it too. A missing or malformed mode is off, and so is a value the flag source cannot serve (each logged once).',
  },
  'notice-banner': {
    kind: 'json', fallback: null, server: [], client: true, lifecycle: 'config', addedIn: '#1809',
    purpose: "The notice banner at the top of the web app's main pane (frontend/src/notice/): id, tone (info, warning, outage), title, message (**bold** and `code` only), one https link, dismissible, endsAt, parsed by frontend/src/notice/notice.ts; {}, null or a value without an id and a message shows nothing. Each notice is a variation named after its id, variation 0 is {} (No notice); dismissal is per browser, by id. Edit it only with the notice-banner skill (.claude/skills/notice-banner).",
  },
  'onboarding-mcp-step-enabled': {
    kind: 'boolean', fallback: false, server: [], client: true, lifecycle: 'release', addedIn: '#1369',
    purpose: 'The optional MCP servers step in both first-run wizards ("The MCP servers step" and "The refresh"), read by the browser for the signed-in user: on, the step shows when the mcp-default-connectors catalog offers a server; off, neither wizard has an MCP step. Settings → MCP and the returnTo: "welcome" sign-in return are not gated.',
  },
  'onboarding-refresh-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: true, lifecycle: 'release', addedIn: '#886',
    purpose: 'The redrawn first run: sign-in in LaunchPad, saying why a sign-in was refused; a three-step /welcome with a choice of termag or Lab, kept on the user (`users.uiMode`): off, /auth/me leaves it out and PUT /auth/me/preferences refuses it 403 `ui_mode_disabled`. The sign-in page has no user, so it follows what this browser last saw for a signed-in user.',
  },
  'orchestrator-claude-update-policy': {
    kind: 'json', fallback: null, server: ['orchestrator'], client: false, lifecycle: 'config', addedIn: '#1165',
    purpose: "The orchestrator host's own Claude Code target: {target: \"x.y.z\" | null}, read for the orchestrator's fixed box context. Only an exact version is a target (a tag or anything else is refused and logged); null, the default, is the floor only. A pin is run exactly, up or down to it, never below the floor (claude-code-update-policy's, raised to the image's floor file). Both the Software tab's orchestrator row and the nightly run use it. mode (off, manual or auto), read for the same context: off turns off the orchestrator row's update (404 claude_update_off) and the nightly run, and keeps the floor (the boot floor run is not gated); manual, the row is on and there is no nightly run; auto, both. A missing or malformed mode is off, and so is a value the flag source cannot serve (each logged once, \"Mode\").",
  },
  'page-comments-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: true, lifecycle: 'release', addedIn: '#2337',
    purpose: 'Comments pinned to parts of an HTML page in a space: GET/POST /:space/comments and its replies, resolve, reopen and delete routes on the browser and CLI mounts, read for the person behind the caller (a box\'s owner); and in the browser, the page frame (frontend/src/pageComments/frameProtocol.ts): an HTML file runs its own scripts in two sandboxed frames with the comment layer, where off it shows with sandbox="" and no script. Off, every comment route is a 404 comments_disabled; comments already written stay, and still follow their file on a move or go with it on a delete.',
  },
  'page-comments-send-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: true, lifecycle: 'release', addedIn: '#2601',
    purpose: 'Sending page comment threads to an agent session, on top of page-comments-enabled: POST /:space/comments/send and /unsend on the browser\'s mount (never the CLI\'s), read for the person, and the canSend the comments list answers; in the browser, the Comments panel\'s Send, the threads card in the file\'s composer, and its To: menu\'s New session (a space with no session of the person\'s gets a live composer that starts one). Off, both routes are a 404 comments_send_disabled and canSend is false; threads already sent keep their sent line. An agent and trust change (a sent batch puts other people\'s words into the sender\'s agent), so it starts with one person.',
  },
  'parallel-reviews-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: true, lifecycle: 'release', addedIn: '#786',
    purpose: 'Several review panes per workstream: Review on another PR adds a pane (up to 8) stacked under the running ones, and Review on a PR that already has one restarts only that pane. Read for the user on POST …/review; off, a review replaces the workstream\'s one pane as before. Panes already running stay listed either way.',
  },
  'pi-update-policy': {
    kind: 'json', fallback: null, server: ['user+box'], client: false, lifecycle: 'config', addedIn: '#1088',
    purpose: 'pi update policy, the shape of claude-code-update-policy: floor, target (latest or x.y.z), restart (none, idle, force), drainSec (0..3600), forceAfterHours (1..168); malformed keys fall back one by one to DEFAULT_PI_UPDATE_POLICY (services/piUpdatePolicy.ts: floor 0.79.0 from the advisories, restart none). mode (off, manual or auto; services/toolUpdate/gate.ts): off turns off the Software tab\'s actions (404 claude_update_off), the sweep and session restarts, and keeps the floor, and nothing else: a box\'s policy is floor only, restart none; manual, the routes are on and the sweep does nothing; auto, the sweep runs it too. A missing or malformed mode is off, and so is a value the flag source cannot serve (each logged once).',
  },
  'pr-live-updates-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: false, lifecycle: 'kill-switch', addedIn: '#931',
    purpose: 'PR live updates (services/prLiveUpdates.ts): when one of the user\'s sessions opens a PR (a chat\'s gh pr create, the hook\'s pr_created milestone), their PR list is read from GitHub again until it has the PR, then their browsers are told (`{type: \'workspace\', what: \'prs\'}` on the status socket) and re-read the context card, the Pull request tab, the PR pills and the PRs tile at once; a chat\'s git push or gh pr merge/ready/close/reopen/edit/review tells them after 3 s. Read for the user when one is seen. Off, nothing is re-read or sent, and the browsers keep their one-minute poll.',
  },
  'pr-receipts-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: true, lifecycle: 'release', addedIn: '#2684',
    purpose: 'PR receipts (routes/prReceipts.ts, services/prReceipts.ts): what the agent runs behind a PR cost, by model and kind of run, and which of the viewer\'s chats spent it, beside how the PR went; a receipt is the PR author\'s alone (receiptVisible). Read for the caller. The browser reads it too, for the receipt chip on a PR page\'s header and the session card (pages/chat/PrReceipt.tsx) and the costs in the PR list\'s merged lanes (components/PrsOverlay.tsx). Off, GET /api/prs/receipts and /api/prs/:owner/:name/:n/receipt answer 404 pr_receipts_disabled, and the chip and lane costs are hidden.',
  },
  'preview-links-agent-requests-enabled': {
    kind: 'boolean', fallback: false, server: ['user+box'], client: false, lifecycle: 'release', addedIn: '#1107',
    purpose: 'Preview links phase 3: `termag preview request <port>` on a box files a PreviewLinkRequest for the owner to publish or decline; read for the owner and the box. Off, the request route answers 404.',
  },
  'preview-links-enabled': {
    kind: 'boolean', fallback: false, server: ['user+box'], client: true, lifecycle: 'release', addedIn: '#1107',
    purpose: 'Preview links: publish a box port at <name>.<preview domain> (routes/previewLinks.ts, routes/cliPreviewLinks.ts), the landing page and the preview host; read for the project\'s owner and box. Off, every publish route answers 404 and live links refuse.',
  },
  'preview-links-kill-switch': {
    kind: 'boolean', fallback: false, server: ['user+box'], client: false, lifecycle: 'kill-switch', addedIn: '#1107',
    purpose: 'On: no preview host serves anything, and every preview WebSocket closes at its next recheck, without ending any link, so turning it off restores them; read for the link\'s owner and box on every session check.',
  },
  'preview-links-link-audience-enabled': {
    kind: 'boolean', fallback: false, server: ['user+box'], client: true, lifecycle: 'release', addedIn: '#1107',
    purpose: 'Preview links phase 2: the `people` and `link` audiences (named termag users, or anyone signed in to termag with the link\'s token); read for the project\'s owner and box. Off, publishing one answers 403 `audience_disabled`.',
  },
  'preview-links-ttl-hours': {
    kind: 'number', fallback: 24, server: ['user+box'], client: false, lifecycle: 'config', addedIn: '#1107',
    purpose: 'A preview link\'s default lifetime in hours, when a publish names none; clamped to 1..168 (services/previewLinkRules.ts); read for the project\'s owner and box.',
  },
  'preview-links-wake-enabled': {
    kind: 'boolean', fallback: false, server: ['user+box'], client: false, lifecycle: 'release', addedIn: '#1107',
    purpose: 'The preview\'s asleep page offers Wake for a box the idle sweep stopped, within the owner\'s guest wake budget; read for the link\'s owner and box.',
  },
  'product-event-spans': {
    kind: 'json', fallback: null, server: ['service'], client: false, lifecycle: 'config', addedIn: '#2183',
    purpose: 'Which product events (services/productEvents.ts) are also a span, beside their log record: {"events": [<event.name>, …]} or {"events": ["*"]} (services/productEventSpans.ts). A named event\'s span comes from a tracer provider of its own, so server-tracing-enabled and server-tracing-sampling never drop it, with the record\'s attributes and an event.id the record then carries too, so the two join one to one while both are written. For /insights\' move off Logs: its reads stay on Logs until the spans have the history they need. Read for the service context at start and on each change. null, malformed or no names: no spans and no event.id, the behaviour before the flag.',
  },
  'project-files-enabled': {
    kind: 'boolean', fallback: false, server: ['user', 'user+box'], client: true, lifecycle: 'kill-switch', addedIn: '#1829',
    purpose: 'Project files and My files (services/projectFiles.ts): a space per project (UserProject.filesSpaceId), made with it and granted to the boxes running its sessions; one My files per person (User.myFilesSpaceId), granted to the boxes they own while Settings keeps it on (User.myFilesOnBoxes); a new session\'s space is its project\'s files; and each chat turn on a box whose agent announces project-files-v1 carries `files`, so the turn\'s TERMAG_SPACE and TERMAG_MY_FILES make a bare `termag space put` save to Project files and `--mine` to My files. Grants go only to boxes with that capability. Needs user-projects-enabled for the same person. Read for the user (routes) and the user and box (grants, turns), and in the browser for the side panel\'s Files as Project files | My files with Move between them, Other spaces, Settings → My files, the project menu\'s Use an existing space for files… and Slack channels…, and no space pill on New session (docs/unify-ux/08, part B). A kill switch: it carries a change to the agent\'s prompt (the termag-spaces skill\'s rule reads true either way, but only this makes it act), so off is a real fix. Off, spaces work as before.',
  },
  'project-icon-emoji-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: true, lifecycle: 'release', addedIn: '#2160',
    purpose: 'Choose standard and workspace emoji as project icons.',
  },
  'python-update-policy': {
    kind: 'json', fallback: null, server: ['user+box'], client: false, lifecycle: 'config', addedIn: '#1219',
    purpose: 'Python update policy, the shape of claude-code-update-policy: floor, target (latest: the newest CPython of the box\'s minor that its uv lists; or x.y.z in that minor), restart (Python has no sessions, so none of them restarts anything), drainSec (0..3600), forceAfterHours (1..168); malformed keys fall back one by one to DEFAULT_PYTHON_UPDATE_POLICY (services/pythonUpdatePolicy.ts: floor 3.13.18, the newest 3.13 security release, restart none). mode (off, manual or auto; services/toolUpdate/gate.ts): off turns off the Software tab\'s actions (404 claude_update_off), the sweep and session restarts, and keeps the floor, and nothing else: a box\'s policy is floor only, restart none; manual, the routes are on and the sweep does nothing; auto, the sweep runs it too. A missing or malformed mode is off, and so is a value the flag source cannot serve (each logged once).',
  },
  'rename-conversations-enabled': {
    kind: 'boolean', fallback: false, server: ['user+box'], client: false, lifecycle: 'release', addedIn: '#1613',
    docs: 'docs/agents/gotchas.md',
    purpose: 'A project or workstream rename on a box carries its Claude Code and pi conversations to the new folder (agent/conversation-move.js), so `claude --resume` in the renamed checkout still lists them: the rename RPC says `conversations: true` to an agent announcing rename-conversations-v1 (services/renameConversations.ts), and the moved folders\' token-usage rows follow them to the new name. Off, or on an older agent, a rename leaves them under the old folder as before.',
  },
  'review-chat-approvals-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: false, lifecycle: 'release', addedIn: '#1920',
    purpose: "A simple UI review chat on a PR checkout runs as the lab's review pane runs its reviewer (services/reviewers.ts), not read-only, and what the reviewer would ask before running something (a command, an edit, a gh write) comes to the person in the chat as Allow or Deny (agent/chat-approvals.js). Read for the session's owner on the server: off, POST /api/projects/:id/chat/approvals (and the desktop's /api/cli/v1/projects/:id/chat/approvals) refuses an answer (403, code approvals-off) and review turns stay read-only. A waiting request with no answer is denied after 15 minutes.",
  },
  'review-chat-own-branch-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: false, lifecycle: 'release', addedIn: '#2415',
    purpose: "A simple UI review chat that copies no session (Review with Claude, Cursor or Devin; POST /api/prs/:owner/:repo/:number/workstream with a provider and no copyOf) asks the box for a branch of its own at the PR's head, named for the chat, tracking nothing and marked fork, when the PR's branch is already a local branch there or a worktree has it (agent/git-worktree-pr.js reviewBranch, worktree-pr-review-branch-v1). That branch is often the person's own, and checking it out marked it a pull request's, so every later turn on it was read-only. Read for the person starting the review. A review of their own PR on that branch leaves the PR's link where it is, as a copy's does. Off, or on an older agent, the box checks out or adopts the PR's own branch and marks it as before.",
  },
  'review-pane-confined-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: false, lifecycle: 'release', addedIn: '#1882',
    docs: 'docs/agents/gotchas.md',
    purpose: "The lab's review pane (Review with Devin, Claude or Cursor; routes/review.ts) starts its reviewer without the checkout's own startup config, which in a pull request's checkout is the PR's: Claude with --setting-sources user, Devin and Cursor in a folder of the pane's own, made afresh, with the checkout reached by path (services/reviewers.ts `confined`). Read for the person starting the review. Off, the reviewer loads the checkout's hooks, settings and MCP servers as before.",
  },
  'run-ledger-enabled': {
    kind: 'boolean', fallback: false, server: ['user', 'service'], client: false, lifecycle: 'kill-switch', addedIn: '#2383',
    purpose: "The run ledger (services/runLedger/): read for a session's owner at each chat turn end, which then becomes a row in agent_attempt_turns (and its attempt in agent_attempts), and when the session opens a PR, which is then linked to its attempts (agent_attempt_prs); and for the orchestrator's service context by the PR ingester's outcome reads. Off, nothing is written and the extra GitHub reads stop; rows already written stay. A kill switch: the ingester's reads draw on the PR-analytics token's GitHub budget.",
  },
  'session-follow-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: true, lifecycle: 'release', addedIn: '#2033',
    purpose: "Session follow (services/prFollowWatch.ts): termag reads the PRs a user's sessions follow from GitHub every minute, one light query per user and a detail read only for a PR that changed, and keeps what changed (checks, comments, Bugbot, conflicts, approvals) on the follow until one batched update is due. Read for the follow's owner each tick, and by the Following chip's API (routes/follows.ts) and auto-follow (services/prFollowAuto.ts). The browser reads it only for its What's new entry: the chip asks the API. Off, their follows are not read and nothing is sent or shown.",
  },
  'session-messages-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: false, lifecycle: 'release', addedIn: '#2133',
    purpose: "termag send (routes/cliSend.ts): an agent in one of a person's sessions, on any of their boxes, or their laptop's CLI, puts a message into another of their own chat sessions as their own prompt, framed as a <termag-message> element with the command that answers it; the chat draws it as a Message from bubble. Read for the sender on every /api/cli/v1/send route. Off, those routes answer 404 and nothing is sent.",
  },
  'session-spend-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: true, lifecycle: 'release', addedIn: '#2534',
    purpose: 'User spend per chat: GET /api/usage/spend/sessions?ids= (routes/usageSpend.ts, services/usageSpendSessions.ts, T6) answers { [workstreamId]: usd } in bulk (with ?split=1, { usd, ownUsd, asksUsd } each: the chat\'s own rows and those of its asks, for the chat figure\'s tip, on the web and device routes alike), the person\'s own ledger spend for each workstream of their own projects, month to date (UTC), counted from its creation day, with the asks it sent folded in, priced through services/usageSpend.ts priceRow. Read for the caller; off, the route answers 404 session_spend_disabled. Also read by whoami\'s `features.sessionSpend` (routes/cliFeatures.ts), which tells the desktop to show a thread\'s figure (D3); off, whoami says false. Its first read was that whoami field (#2534); this route is its second. The browser reads it for the chat headers (T11a) and, in the same flag, for the sidebar\'s session rows, each with its own figure (T11b): one batched read for every row and header on the page, each answer kept a minute (usage/useSessionSpend.ts), inside the route\'s 30 reads a minute. The desktop reads the same map at GET /api/cli/v1/usage/spend/sessions (routes/cliSpend.ts, a device sign-in only; off, the same 404). One flag for web and desktop: on, whoami already tells the desktop to show a thread\'s figure, so turn it on for a person only once D3 has landed, or with the desktop still ignoring the field; and only after usage-spend-enabled, once rows and headers have been checked for load.',
  },
  'settings-redesign-enabled': {
    kind: 'boolean', fallback: false, server: [], client: true, lifecycle: 'release', addedIn: '#2248',
    purpose: 'The redesigned Settings page: a rail of sections (Personal, Work, Connections, Other) with search, j/k and Option+arrows to flip sections, a URL per section (/settings#connectors) with the old anchors and /settings/mcp mapped onto them, and Back to chat top-left (Esc). Built as a stack of PRs, each section redesigned in its own; off, today\'s single-scroll Settings page and the Project settings dialog are unchanged. Browser only: it changes how settings are laid out, not what anyone may set. Its Projects section is Project settings moved into Settings: a project\'s ⋯ › Project settings… opens it there (/settings?project=<id>#projects) instead of the dialog. In Try early: it only changes what the person sees, and off again leaves today\'s page.',
    optIn: { title: 'Redesigned Settings', line: 'Settings with a page per section, search and keys, and each project\'s settings in it, opened from its ⋯ menu.', entry: 'settings-redesign' },
  },
  'settings-spaces-enabled': {
    kind: 'boolean', fallback: false, server: [], client: true, lifecycle: 'release', addedIn: '#2647',
    purpose: 'The Spaces section under Work in redesigned Settings: lists the person\'s spaces and opens the existing files and management dialog. Browser only; /api/spaces keeps its existing permissions.',
  },
  'simple-ui-automations-enabled': {
    kind: 'boolean', fallback: false, server: [], client: true, lifecycle: 'release', addedIn: '#852',
    purpose: 'Simple UI: an Automations button beside New session (with a count of live runs) opening /chat/automations, the list of the user\'s own and shared automations, and an automation\'s page with its run history, Run now, Pause/Enable, Resume and Archive. Shown only with automations-enabled too. Browser only: every write goes through /api/automations, which keeps gating on automations-enabled.',
    optIn: { title: 'Automations in termag', line: 'An Automations button beside New session: your automations, their runs, Run now and Pause.', entry: 'automations-in-termag' },
  },
  'simple-ui-chrome-refresh-enabled': {
    kind: 'boolean', fallback: false, server: [], client: true, lifecycle: 'release', addedIn: '#803',
    purpose: 'Simple UI: the chrome refresh, its sidebar, header and side panel redrawn with LaunchPad\'s components in termag\'s own colours and fonts (launchpad/theme.css), landing as a stack of PRs. Off, the simple UI is as it was. Browser only: it changes how the chrome looks, not what anyone may do.',
  },
  'simple-ui-decisions-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: true, lifecycle: 'release', addedIn: '#2629',
    purpose: 'Simple UI: decision review on a pull request and across a project. The Decisions tab reads decisions/<owner>/<repo>/pr-<n>.md from the project files space, records verdicts with conditional space writes, and sends questions to the owning ask thread. Off, the tab and project list stay hidden and the decisions routes answer 404. Requires simple-ui-chrome-refresh-enabled.',
  },
  'simple-ui-inflight-changes-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: true, lifecycle: 'kill-switch', addedIn: '#968',
    purpose: 'In-flight changes on the simple UI\'s context card: GET /api/projects/:id/workstreams/:ws/changes asks the box (agent git-changes-v1) for the files its checkout, or the worktree on the session\'s PR branch, has changed and not pushed or not committed, and the card lists them above the PR\'s, re-read as the session\'s tools finish. Read for the caller; off, the route answers 404 and the card shows the PR\'s files alone.',
  },
  'simple-ui-review-chat-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: true, lifecycle: 'release', addedIn: '#1716',
    purpose: 'Simple UI: Review with Claude, Cursor or Devin opens a chat, not a terminal. It starts a review session (a chat-runner session on a checkout of the PR, made as claude-chat, cursor-chat or devin-chat even in a Lab project) instead of the lab\'s review pane, opens at once on the review-start page, which wakes the box and shows the checkout, then hands over to the chat. The chat follows the session\'s trust, and posting stays termag\'s Post. Devin\'s review is a chat wherever Claude\'s is, never its review pane: on a box whose agent can\'t run Cursor or Devin yet the page waits a while for its update (the box list\'s chatEngines), and the chat\'s first message says what the box needs if it still can\'t (409, code engine-missing). Read for the caller on the server: off, POST /api/prs/:owner/:repo/:n/workstream refuses a `provider` (403, code review-chat-off).',
  },
  'simple-ui-review-clone-enabled': {
    kind: 'boolean', fallback: false, server: [], client: true, lifecycle: 'release', addedIn: '#1188',
    purpose: 'Simple UI: Review on a PR whose repository none of your projects has clones it first, into a new chat project on one of your boxes (the box of your most recently active project when it is up, else another that is up, else the most recent asleep one, woken through the owner-only start route), waits for the clone, then starts the agent review or review session there (frontend chat/reviewClone.ts). Off, that Review button is disabled and says why under it. No server side: the project goes through the create route, which decides as it always has.',
  },
  'simple-ui-reviews-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: true, lifecycle: 'release', addedIn: '#1015',
    purpose: 'Simple UI: PR reviews. The sidebar\'s Reviews section, /reviews and a PR\'s page, starting the lab\'s agent review (Devin, Claude or Cursor) or a review session on a checkout of the PR, the review card and its posting, and the follow-up round. Off, the simple UI has none of it and the lab is unchanged. Read for the caller on the server too: off, GET /api/prs/:owner/:repo/:n/files and /threads answer 404, and POST …/review refuses inline comments or a pinned head (403); the lab\'s summary-only review is unchanged. GET /api/prs reads the user\'s review rounds (pr_review_rounds) only while it is on.',
  },
  'slack-agent-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: false, lifecycle: 'release', addedIn: '#555',
    docs: 'deploy/setup.md',
    purpose: 'Slack DMs and @mentions run as Slack agent sessions (streamed, Stop button, choices, attachments) when the app is also declared an agent; off, they answer as before. Only for people DMs and @mentions answer at all (ALLOWED_SLACK_USERS).',
  },
  'slack-bot-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: false, lifecycle: 'kill-switch', addedIn: '#573',
    docs: 'deploy/setup.md',
    purpose: 'Who may use /t from Slack on the projects they own or were shared, read for the termag user the Slack account\'s email matches; off or unmatched, the bot ignores them. DMs and @mentions run claude as the backend\'s own user, so they stay with the Slack ids in ALLOWED_SLACK_USERS, who also reach any project.',
  },
  'slack-collab-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: true, lifecycle: 'release', addedIn: '#427',
    purpose: 'Slack collaboration cards to colleagues, with replies back to the session.',
  },
  'slack-interactions-enabled': {
    kind: 'boolean', fallback: true, server: ['service+slack'], client: false, lifecycle: 'kill-switch', addedIn: '#1514',
    docs: 'deploy/setup.md',
    purpose: "The Slack app's off switch, read on every Slack event and every Web API call (services/slackInteractionsFlag.ts) for the orchestrator's service context plus the Slack workspace (slack-workspace, key T…, with name and enterpriseId) and its Enterprise Grid org (slack-org, key E…): the event's own for an event, the bot's (auth.test, once per process) for the app's client, so it can be off in one workspace or org and on in another. Off, termag does nothing in Slack: events, slash commands (an ephemeral \"not available yet\"), buttons, shortcuts and views are acked and dropped, and the app's client refuses every call but auth.test, so DMs, notices, collab cards, briefings, reports and space channels stop (slack-notifications-enabled lets Slack photos' lookups and multiplayer chat's DMs through again). The Slack MCP connector keeps working: its sign-in uses the termag Slack app as OAuth client and auth.test to pin the workspace, and its calls carry each person's own token. Falls back on without a flag source; with the flag source configured but not yet answering, Slack stays off.",
  },
  'slack-notifications-enabled': {
    kind: 'boolean', fallback: false, server: ['service+slack'], client: false, lifecycle: 'kill-switch', addedIn: '#2798',
    docs: 'deploy/setup.md',
    purpose: "Lets termag's notification calls through in a Slack workspace or org where slack-interactions-enabled is off, read for the same service + Slack workspace context (services/slackInteractionsFlag.ts). On there, only slackNotifier's calls in the notification shape go: person lookups (users.lookupByEmail, users.info) for Slack photos (routes/users.ts), and one-person DMs from the bot (conversations.open for one user, chat.postMessage to a user or D… DM with no thread and only link buttons, chat.update in a D… DM) for multiplayer chat's invite and woke-your-box DMs (services/chatMemberSlack.ts). Every other caller stays refused, and events, commands, buttons and views are still acked and dropped. With interactions on it isn't read. Off (or an unknown workspace, or the flag source not yet answering), Slack is as interactions-off leaves it: auth.test only. Falls back off. Guards an outside API, so it is a kill switch.",
  },
  'slack-photos-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: true, lifecycle: 'release', addedIn: '#2666',
    purpose: "People's Slack profile photos in place of letter avatars: GET /api/users/:id/photo (routes/users.ts, services/slackPhotos.ts) answers the person's photo, looked up with Slack's users.lookupByEmail and users.info (users:read, no new scope) the first time it is asked for and again weekly (a day after a miss), at most three lookups at a time, and read from Slack's CDN by the orchestrator, so the page never calls Slack. Read for the caller on every photo request; off, the route answers 404 slack_photos_disabled and makes no Slack calls. The browser reads it in components/PersonAvatar.tsx, the one avatar for a person (the sidebar's account and usage rail, Settings, a space's share dialog, page comments): off, no avatar asks for a photo and each draws initials as before. Guards an outside API, so it may stay as a kill switch.",
  },
  'slack-router-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: false, lifecycle: 'release', addedIn: '#1346',
    purpose: 'Slack DMs and @mentions outside space channels go through the router (the requester\'s own spaces only): routed to a space orchestrator, a question, or a cross-space answer. Read for the person writing. Off: today\'s behaviour. Registered ahead of the router (M11); nothing routes yet.',
  },
  'slack-router-overview-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: false, lifecycle: 'release', addedIn: '#1346',
    purpose: 'The router answers read-only cross-space status itself (the person\'s metaterm view and their spaces\' status.md heads). Off: a cross-space question gets buttons for the spaces, including a read-only fan-out to each space orchestrator. Read for the person asking, and only where slack-router-enabled is on for them (services/spaceSlack/flags.ts); decided during the alpha.',
  },
  'space-channels-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: true, lifecycle: 'release', addedIn: '#1346',
    purpose: 'Space channels: linking Slack channels to a space (from Slack and termag), the space orchestrator, and space files from Slack. Read for the space\'s runner and for the person acting. Off: the /spaces/:space/slack routes answer 404 space_channels_off, /termag answers "not available", and linked channels stop answering.',
  },
  'space-dashboards-enabled': {
    kind: 'boolean', fallback: false, server: [], client: true, lifecycle: 'release', addedIn: '#2630',
    purpose: 'Space dashboards: in the space file view, a *.ui.json or *.ui.jsonl file is drawn as a dashboard and a Markdown file\'s ```spec fences as UI, view-only (local actions work, nothing sends), from the chat\'s generative UI catalog. Browser-only: nothing on the server reads it. Off, they show as code and as Markdown code blocks.',
  },
  'space-slack-limits': {
    kind: 'json', fallback: null, server: ['user'], client: false, lifecycle: 'config', addedIn: '#1346',
    purpose: 'Caps for space channels and the router (channelsPerSpace, concurrentTurnsPerSpace, concurrentTurnsAll, routerTurnsPerDay, turnsPerRequesterPerDay, fanOut, asksPerSpace, asksPerRequesterPerDay, cardTtlHours, newBoxesPerDay, runMinutesPerDay, streamStartsPerMinute, allowPrivate); malformed keys fall back one by one to the code defaults (services/spaceSlack/limits.ts DEFAULT_SPACE_SLACK_LIMITS).',
  },
  'spawn-lifecycle-enabled': {
    kind: 'boolean', fallback: false, server: ['user+box'], client: false, lifecycle: 'release', addedIn: '#445',
    purpose: 'The spawn sweep parks finished delegates (stops their CLI) and retires parked ones whose work landed (removes the workstream), read for the child\'s box.',
  },
  'start-in-lab-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: true, lifecycle: 'release', addedIn: '#2514',
    purpose: 'Start in Lab, a person\'s setting in Settings, Lab (User.startInLab): with it on, a page load at the bare address (the Okta tile, a bookmark, the installed app) opens Lab instead of the chat, on a desktop; a chat link and a phone still open the chat. Read for the person on GET /auth/me (startInLab) and PUT /auth/me/preferences, which refuses it 403 start_in_lab_disabled when off. Off, the setting is hidden and the bare address opens the chat for everyone. The browser reads it only for its What\'s new entry.',
  },
  'terminal-tabs-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: true, lifecycle: 'release', addedIn: '#832',
    purpose: "Terminal tabs: the workspace's ctrl pane gains a tab list, + adds another shell pane in the workstream (up to 8 slots, routes/terminalSlots.ts) and ✕ closes it. Read for the user on POST …/terminals; the tab list itself is what tmux says, so already-open tabs show either way.",
    optIn: { title: 'Terminal tabs', line: 'More than one shell in a workstream\'s terminal pane, each in a tab of its own.', entry: 'terminal-tabs' },
  },
  'thanksgiving-turkeys-enabled': {
    kind: 'boolean', fallback: false, server: [], client: true, lifecycle: 'release', addedIn: '#1153',
    purpose: 'Thanksgiving: the "Thanksgiving turkeys" option in Settings → Appearance, which swaps the starfield\'s stars for little turkeys. Off, the option is hidden and the stars come back; a saved choice is kept. No server side: the theme validator accepts the key either way. Remove after the holiday.',
  },
  'tool-auto-update-schedule': {
    kind: 'json', fallback: null, server: ['user'], client: false, lifecycle: 'config', addedIn: '#1300',
    purpose: "The automatic tool sweep's nightly schedule, for testing nightly runs in the daytime (services/toolUpdate/auto.ts parseNightlySchedule), read once per pass for the box's owner: { \"nightFromHour\": 0..23, \"nightToHour\": 0..23 (the night window in the owner's User.timeZone, end exclusive; it may wrap past midnight, e.g. 22 to 4; start equal to end keeps 0 to 6), \"everyHours\": 1..168 (between nightly runs, 24), \"quietMinutes\": 10..1440 (activity clock age for quiet, 60) }. A missing or invalid field keeps today's value; off, unset or unreadable is today's schedule. Moves only the nightly decision (session tools and sessionless ones, and the never-quiet fallback's window), never floor or resume runs, the force clock, the backoffs or the pacer. A moved value shows in the run's reason and the [TOOL-AUTO] log.",
  },
  'try-early-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: true, lifecycle: 'release', addedIn: '#1895',
    purpose: "Try early: the tab in What's new where people switch the flags marked optIn on or off for themselves, and the routes behind it, GET /api/try-early and PUT /api/try-early/:flag (routes/tryEarly.ts), read for the person. Off, the routes answer 404 try_early_disabled and the tab is hidden. Opt-ins already made stay in the person's contexts: turning one feature off for everyone is its own flag's job, and taking everyone's opt-ins away is the rules'.",
  },
  'usage-ledger-writes-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: false, lifecycle: 'kill-switch', addedIn: '#2510',
    purpose: 'User spend\'s ledger writes (tech spec fixes 1 and 4), read for the box owner by the token-usage sampler on every scan (services/tokenUsageSampler.ts). On: a usage-scan-v2 agent is asked for subagent logs (`subagents: true`), and the scan is written through the never-lower guard (services/tokenUsageGuard.ts): a bucket-day\'s day row and model set are replaced only by a set that loses no token category and prices no lower, or by a newer scanner version over the same files; a rename re-keys the old folder\'s rows; a schema flip keeps one schema per date. Off: main\'s writes. Every unflagged reader of token_usage_days (Admin > Spend, GET /api/usage, spawns, segments) sees the change, so tell the Admin-Spend owner before it widens.',
  },
  'usage-pace-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: true, lifecycle: 'release', addedIn: '#2251',
    purpose: 'Spend pace: GET /api/usage/pace answers with the person\'s Claude Enterprise seat spend against an even pace of its monthly limit, projected to the reset at the last 7 days\' rate, plus their Fireworks and Codex spend from the analytics source as estimates outside the limit. The seat reading is the last one their box sent with a chat turn (chat-plan-spend-enabled), remembered by the orchestrator; no new poller. Read for the caller; off, the route answers 404 usage_pace_disabled. The browser reads it for Settings > Usage (with settings-redesign-enabled) and, in its own PR, the sidebar widget.',
  },
  'usage-spend-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: true, lifecycle: 'release', addedIn: '#2521',
    purpose: 'User spend: GET /api/usage/spend (routes/usageSpend.ts) answers with the person\'s own spend from the token ledger, month to date (UTC) and today in the viewer\'s time zone (`?tz=`, T12), by provider, with its coverage (estimated and unpriced tokens, the unattributed share), each row priced through services/usageSpend.ts priceRow at list price. Also GET /api/usage/spend/breakdown (T5): the same rows by model, backend, or project → workstream → asks, per day, adding up to the summary. Read for the caller; off, both answer 404 usage_spend_disabled. The browser first reads it in T8 (the Chat widget headline), later the Labs and Settings views (T9, T10). The desktop reads the same summary and breakdown at GET /api/cli/v1/usage/spend and /api/cli/v1/usage/spend/breakdown (routes/cliSpend.ts, a device sign-in only; off, the same 404) and learns the flag from whoami (`features.usageSpend`, routes/cliFeatures.ts). Turn on only once usage-ledger-writes-enabled is on and has settled for the person.',
  },
  'user-projects-enabled': {
    kind: 'boolean', fallback: false, server: ['user'], client: true, lifecycle: 'release', addedIn: '#1685',
    purpose: 'The user-level project record: on, a person\'s checkouts are attached to projects (services/userProjects.ts ensureUserProjects), new checkouts attach on create, GET /api/user-projects answers and POST /api/user-projects makes one (+ New project); off, nothing reads or writes user_projects, and the routes answer 404 user_projects_disabled. The browser reads it for New session\'s project picker, and for the chat sidebar, which groups by project and opens on Projects, with no Group by Space. It also gates the sidebar\'s server-side session pins (GET/PUT/DELETE /api/session-pins, 404 session_pins_disabled when off), which the browser reads through chat/sessionPins.ts. And the redesigned sidebar\'s card actions on a chat: the archive\'s dry run, GET /api/chats/:id/archive-plan, and a person\'s rename of a session, POST /api/chats/:id/title (404 chat_actions_disabled when off; routes/chats.ts).',
  },
  'vercel-gateway-enabled': {
    kind: 'boolean', fallback: false, server: ['user', 'user+box'], client: true, lifecycle: 'release', addedIn: '#0',
    purpose: 'Offer Vercel AI Gateway credentials and models to internal users, and authorize launches and inference requests for eligible boxes.',
  },
  'whats-new-enabled': {
    kind: 'boolean', fallback: false, server: [], client: true, lifecycle: 'release', addedIn: '#928',
    purpose: 'What\'s new: the button in termag\'s sidebar foot and lab\'s sidebar head, and the dialog of entries it opens (frontend/src/whatsNew/). Browser only: the entries are bundled with the frontend, and nothing on the server reads it.',
  },
} as const satisfies Record<string, FlagSpec>;

export type FlagKey = keyof typeof FLAG_REGISTRY;
type Registry = typeof FLAG_REGISTRY;
export type BoolFlagKey = { [K in FlagKey]: Registry[K]['kind'] extends 'boolean' ? K : never }[FlagKey];
export type StringFlagKey = { [K in FlagKey]: Registry[K]['kind'] extends 'string' ? K : never }[FlagKey];
export type NumberFlagKey = { [K in FlagKey]: Registry[K]['kind'] extends 'number' ? K : never }[FlagKey];
export type JsonFlagKey = { [K in FlagKey]: Registry[K]['kind'] extends 'json' ? K : never }[FlagKey];

export function isFlagKey(key: string): key is FlagKey {
  return Object.prototype.hasOwnProperty.call(FLAG_REGISTRY, key);
}

/** The flags people may switch on or off for themselves in Try early, in registry order. */
export type OptInFlagKey = { [K in FlagKey]: Registry[K] extends { optIn: OptIn } ? K : never }[FlagKey];
export const OPT_IN_FLAGS = (Object.keys(FLAG_REGISTRY) as FlagKey[])
  .filter((key): key is OptInFlagKey => 'optIn' in FLAG_REGISTRY[key]);

export function isOptInFlag(key: string): key is OptInFlagKey {
  return (OPT_IN_FLAGS as readonly string[]).includes(key);
}

export function optInSpec(key: OptInFlagKey): OptIn {
  return (FLAG_REGISTRY[key] as { optIn: OptIn }).optIn;
}
