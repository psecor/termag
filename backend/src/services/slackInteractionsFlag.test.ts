import { beforeEach, describe, expect, it, vi } from 'vitest';
import { WebClient } from '@slack/web-api';

const ld = vi.hoisted(() => ({ initialized: true, value: true, calls: [] as Array<{ key: string; context: unknown; fallback: boolean }> }));
vi.mock('./featureFlags', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./featureFlags')>()),
  flagsInitialized: () => ld.initialized,
  boolVariationForContext: vi.fn(async (key: string, context: unknown, fallback: boolean) => {
    ld.calls.push({ key, context, fallback });
    return ld.value;
  }),
}));
vi.mock('./termagVersion', () => ({ termagVersion: async () => ({ sha: 'abc123', source: 'git' }) }));

import { serviceSlackFlagContext, type FlagSlackWorkspace } from './featureFlags';
import {
  BOT_WORKSPACE_RETRY_MS,
  botWorkspaceLookup,
  gateSlackClient,
  isNotificationCall,
  resetSlackInteractionsForTests,
  SLACK_OFF_COMMAND_TEXT,
  SLACK_OFF_ERROR,
  slackInteractionsEnabled,
  slackInteractionsMiddleware,
  slackNotificationsEnabled,
  slackNotifier,
  workspaceOfRequest,
} from './slackInteractionsFlag';

const BOT = { team_id: 'T0BOT', enterprise_id: 'E0ORG', team: 'Main' };

/** A real WebClient whose network layer is a spy (auth.test answers as BOT), then gated. */
function gatedClient(enabled: boolean | ((ws: FlagSlackWorkspace) => boolean), workspace: FlagSlackWorkspace | null = { teamId: 'T0BOT' }) {
  const client = new WebClient('xoxb-test', { retryConfig: { retries: 0 } });
  const sent: string[] = [];
  (client as any).makeRequest = vi.fn(async (url: string) => {
    sent.push(url);
    return { status: 200, headers: {}, request: { path: url }, data: { ok: true, ...BOT } };
  });
  gateSlackClient(client, async () => workspace, async (ws) => (typeof enabled === 'function' ? enabled(ws) : enabled));
  return { client, sent };
}

beforeEach(() => {
  ld.initialized = true;
  ld.value = true;
  ld.calls.length = 0;
  resetSlackInteractionsForTests();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('serviceSlackFlagContext', () => {
  it('is the service context alone with no workspace', () => {
    expect(serviceSlackFlagContext('abc', 'production', null)).toEqual({ kind: 'service', key: 'termag-orchestrator', version: 'abc', environment: 'production' });
  });

  it('adds the workspace and its Enterprise Grid org', () => {
    expect(serviceSlackFlagContext('abc', 'production', { teamId: 'T0ABC', enterpriseId: 'E0ORG', name: 'Main' })).toEqual({
      kind: 'multi',
      service: { key: 'termag-orchestrator', version: 'abc', environment: 'production' },
      'slack-workspace': { key: 'T0ABC', name: 'Main', enterpriseId: 'E0ORG' },
      'slack-org': { key: 'E0ORG' },
    });
  });

  it('adds only the workspace outside Enterprise Grid, and drops ids not in Slack\'s shape', () => {
    expect(serviceSlackFlagContext(null, 'development', { teamId: 'T0ABC' })).toEqual({
      kind: 'multi',
      service: { key: 'termag-orchestrator', environment: 'development' },
      'slack-workspace': { key: 'T0ABC' },
    });
    expect(serviceSlackFlagContext(null, 'development', { teamId: 'not-a-team', enterpriseId: 'nope' })).toEqual({
      kind: 'service', key: 'termag-orchestrator', environment: 'development',
    });
  });
});

describe('slackInteractionsEnabled', () => {
  it('reads the flag for the service + Slack context, falling back on', async () => {
    ld.value = false;
    expect(await slackInteractionsEnabled({ teamId: 'T0ABC' })).toBe(false);
    expect(ld.calls).toEqual([{
      key: 'slack-interactions-enabled',
      context: expect.objectContaining({
        kind: 'multi',
        service: expect.objectContaining({ key: 'termag-orchestrator', version: 'abc123' }),
        'slack-workspace': { key: 'T0ABC' },
      }),
      fallback: true,
    }]);
  });

  it('is off while a flag source is configured but has no flags yet, without evaluating', async () => {
    ld.initialized = false;
    expect(await slackInteractionsEnabled({ teamId: 'T0ABC' })).toBe(false);
    expect(ld.calls).toEqual([]);
  });
});

describe('workspaceOfRequest', () => {
  it('prefers Bolt\'s context, then the payload', () => {
    expect(workspaceOfRequest({ teamId: 'T1', enterpriseId: 'E1' }, { team_id: 'T2' })).toEqual({ teamId: 'T1', enterpriseId: 'E1' });
    expect(workspaceOfRequest({}, { team_id: 'T2', enterprise_id: 'E2' })).toEqual({ teamId: 'T2', enterpriseId: 'E2' });
    expect(workspaceOfRequest(undefined, { team: { id: 'T3' }, enterprise: { id: 'E3' } })).toEqual({ teamId: 'T3', enterpriseId: 'E3' });
    expect(workspaceOfRequest(undefined, {})).toBeNull();
  });
});

describe('botWorkspaceLookup', () => {
  it('asks auth.test once and keeps the answer', async () => {
    const test = vi.fn(async () => BOT);
    const lookup = botWorkspaceLookup({ auth: { test } });
    expect(await lookup()).toEqual({ teamId: 'T0BOT', enterpriseId: 'E0ORG', name: 'Main' });
    await lookup();
    expect(test).toHaveBeenCalledOnce();
  });

  it('after a failure is null, and asks again only once BOT_WORKSPACE_RETRY_MS has passed', async () => {
    let t = 1_000_000;
    const test = vi.fn().mockRejectedValueOnce(new Error('ratelimited')).mockResolvedValue(BOT);
    const lookup = botWorkspaceLookup({ auth: { test } }, () => t);
    expect(await lookup()).toBeNull();
    t += BOT_WORKSPACE_RETRY_MS - 1;
    expect(await lookup()).toBeNull();
    expect(test).toHaveBeenCalledOnce();
    t += 1;
    expect(await lookup()).toEqual(expect.objectContaining({ teamId: 'T0BOT' }));
    expect(test).toHaveBeenCalledTimes(2);
  });

  it('treats an auth.test answer with no team as a failure', async () => {
    const lookup = botWorkspaceLookup({ auth: { test: async () => ({ ok: true }) } });
    expect(await lookup()).toBeNull();
  });

  it('works through a gated client while the switch is off (auth.test is let through)', async () => {
    const client = new WebClient('xoxb-test', { retryConfig: { retries: 0 } });
    const sent: string[] = [];
    (client as any).makeRequest = vi.fn(async (url: string) => {
      sent.push(url);
      return { status: 200, headers: {}, request: { path: url }, data: { ok: true, ...BOT } };
    });
    const lookup = botWorkspaceLookup(client);
    const seen: Array<FlagSlackWorkspace | null> = [];
    gateSlackClient(client, lookup, async (ws) => { seen.push(ws); return false; });
    await expect(client.chat.postMessage({ channel: 'C1', text: 'hi' })).rejects.toMatchObject({ data: { error: SLACK_OFF_ERROR } });
    expect(sent).toEqual(['auth.test']);
    expect(seen).toEqual([{ teamId: 'T0BOT', enterpriseId: 'E0ORG', name: 'Main' }]);
  });
});

describe('gateSlackClient', () => {
  it('on: every method goes through', async () => {
    const { client, sent } = gatedClient(true);
    await client.chat.postMessage({ channel: 'C1', text: 'hi' });
    await client.views.publish({ user_id: 'U1', view: { type: 'home', blocks: [] } });
    expect(sent).toEqual(['chat.postMessage', 'views.publish']);
  });

  it('off: refuses bound methods with a Slack-shaped error, and sends nothing', async () => {
    const { client, sent } = gatedClient(false);
    await expect(client.chat.postMessage({ channel: 'C1', text: 'hi' })).rejects.toMatchObject({
      code: 'slack_webapi_platform_error',
      data: { ok: false, error: SLACK_OFF_ERROR },
    });
    await expect(client.conversations.create({ name: 'x' })).rejects.toMatchObject({ data: { error: SLACK_OFF_ERROR } });
    await expect(client.apiCall('chat.postEphemeral', { channel: 'C1', user: 'U1', text: 'x' })).rejects.toMatchObject({ data: { error: SLACK_OFF_ERROR } });
    expect(sent).toEqual([]);
  });

  it('off: auth.test still goes through, for the Slack MCP sign-in\'s workspace pin', async () => {
    const { client, sent } = gatedClient(false);
    expect((await client.auth.test()).team_id).toBe('T0BOT');
    expect(sent).toEqual(['auth.test']);
  });

  it('decides for the client\'s workspace', async () => {
    const { client, sent } = gatedClient((ws) => ws?.enterpriseId === 'E0ON', { teamId: 'T1', enterpriseId: 'E0ON' });
    await client.chat.postMessage({ channel: 'C1', text: 'hi' });
    expect(sent).toEqual(['chat.postMessage']);
  });

  it('fails closed: with the workspace unknown, refuses even where the flag would say on', async () => {
    const enabled = vi.fn(async () => true);
    const client = new WebClient('xoxb-test', { retryConfig: { retries: 0 } });
    const sent: string[] = [];
    (client as any).makeRequest = vi.fn(async (url: string) => { sent.push(url); return { status: 200, headers: {}, request: { path: url }, data: { ok: true } }; });
    gateSlackClient(client, async () => null, enabled);
    await expect(client.chat.postMessage({ channel: 'C1', text: 'hi' })).rejects.toMatchObject({ data: { error: SLACK_OFF_ERROR } });
    expect(sent).toEqual([]);
    expect(enabled).not.toHaveBeenCalled();
  });

  it('decides per call, so turning the switch back on needs no restart', async () => {
    let on = false;
    const { client, sent } = gatedClient(() => on);
    await expect(client.chat.postMessage({ channel: 'C1', text: 'a' })).rejects.toBeTruthy();
    on = true;
    await client.chat.postMessage({ channel: 'C1', text: 'b' });
    expect(sent).toEqual(['chat.postMessage']);
  });

  it('is idempotent', async () => {
    const { client, sent } = gatedClient(true);
    gateSlackClient(client, async () => null, async () => false);
    await client.chat.postMessage({ channel: 'C1', text: 'hi' });
    expect(sent).toEqual(['chat.postMessage']);
  });
});

describe('slackInteractionsMiddleware', () => {
  it('off: acks a slash command with the notice, and runs no listener', async () => {
    const ack = vi.fn(async () => {});
    const next = vi.fn(async () => {});
    await slackInteractionsMiddleware(async () => false)({ command: { command: '/t' }, ack, next });
    expect(ack).toHaveBeenCalledWith({ response_type: 'ephemeral', text: SLACK_OFF_COMMAND_TEXT });
    expect(next).not.toHaveBeenCalled();
  });

  it('off: acks an action or view with nothing, and drops an event (no ack)', async () => {
    const ack = vi.fn(async () => {});
    const next = vi.fn(async () => {});
    await slackInteractionsMiddleware(async () => false)({ body: { type: 'block_actions' }, ack, next });
    expect(ack).toHaveBeenCalledWith();
    await slackInteractionsMiddleware(async () => false)({ body: { type: 'event_callback' }, next });
    expect(next).not.toHaveBeenCalled();
  });

  it('fails closed: a request naming no workspace is dropped without asking the flag', async () => {
    const enabled = vi.fn(async () => true);
    const ack = vi.fn(async () => {});
    const next = vi.fn(async () => {});
    await slackInteractionsMiddleware(enabled)({ command: { command: '/t' }, body: {}, ack, next });
    expect(next).not.toHaveBeenCalled();
    expect(enabled).not.toHaveBeenCalled();
    expect(ack).toHaveBeenCalledWith({ response_type: 'ephemeral', text: SLACK_OFF_COMMAND_TEXT });
  });

  it('decides for the request\'s workspace and org', async () => {
    const seen: Array<FlagSlackWorkspace | null> = [];
    const next = vi.fn(async () => {});
    const mw = slackInteractionsMiddleware(async (ws) => { seen.push(ws); return ws?.teamId === 'T0ON'; });
    await mw({ context: { teamId: 'T0ON', enterpriseId: 'E0ORG' }, body: {}, next });
    await mw({ context: { teamId: 'T0OFF' }, body: {}, next });
    expect(next).toHaveBeenCalledOnce();
    expect(seen).toEqual([{ teamId: 'T0ON', enterpriseId: 'E0ORG' }, { teamId: 'T0OFF', enterpriseId: null }]);
  });

  it('on: gates the listener\'s client and runs the listener', async () => {
    const listenerClient = new WebClient('xoxb-test');
    const next = vi.fn(async () => {});
    await slackInteractionsMiddleware(async () => true)({ context: { teamId: 'T0ON' }, body: { type: 'event_callback' }, client: listenerClient, next });
    expect(next).toHaveBeenCalledOnce();
    const wrapped = (listenerClient as any).makeRequest;
    gateSlackClient(listenerClient, async () => null);
    expect((listenerClient as any).makeRequest).toBe(wrapped);
  });
});

describe('slackNotificationsEnabled', () => {
  it('reads its own flag for the same service + Slack context, falling back off', async () => {
    ld.value = true;
    expect(await slackNotificationsEnabled({ teamId: 'T0ABC' })).toBe(true);
    expect(ld.calls).toEqual([{
      key: 'slack-notifications-enabled',
      context: expect.objectContaining({ kind: 'multi', 'slack-workspace': { key: 'T0ABC' } }),
      fallback: false,
    }]);
  });

  it('is off while a flag source is configured but has no flags yet, without evaluating', async () => {
    ld.initialized = false;
    expect(await slackNotificationsEnabled({ teamId: 'T0ABC' })).toBe(false);
    expect(ld.calls).toEqual([]);
  });
});

describe('isNotificationCall', () => {
  const link = { type: 'actions', elements: [{ type: 'button', action_id: 'chat_member_join', text: { type: 'plain_text', text: 'Join' }, url: 'https://t.example' }] };

  it('takes person lookups and one-person DMs', () => {
    expect(isNotificationCall('users.lookupByEmail', { email: 'a@b.com' })).toBe(true);
    expect(isNotificationCall('users.info', { user: 'U0ABC' })).toBe(true);
    expect(isNotificationCall('users.info', { user: 'W0ABC' })).toBe(true);
    expect(isNotificationCall('conversations.open', { users: 'U0ABC' })).toBe(true);
    expect(isNotificationCall('chat.postMessage', { channel: 'U0ABC', text: 'hi', blocks: [{ type: 'section', text: { type: 'mrkdwn', text: 'x' } }, link] })).toBe(true);
    expect(isNotificationCall('chat.postMessage', { channel: 'D0ABC', text: 'hi', blocks: JSON.stringify([link]) })).toBe(true);
    expect(isNotificationCall('chat.update', { channel: 'D0ABC', ts: '1.2', text: 'hi' })).toBe(true);
  });

  it('refuses channels, group DMs, threads, broadcasts and other methods', () => {
    expect(isNotificationCall('chat.postMessage', { channel: 'C0ABC', text: 'hi' })).toBe(false);
    expect(isNotificationCall('chat.postMessage', { channel: 'G0ABC', text: 'hi' })).toBe(false);
    expect(isNotificationCall('chat.postMessage', { channel: '#general', text: 'hi' })).toBe(false);
    expect(isNotificationCall('chat.postMessage', { channel: 'U0ABC', thread_ts: '1.2', text: 'hi' })).toBe(false);
    expect(isNotificationCall('chat.postMessage', { channel: 'D0ABC', reply_broadcast: true, text: 'hi' })).toBe(false);
    expect(isNotificationCall('chat.update', { channel: 'C0ABC', ts: '1.2', text: 'hi' })).toBe(false);
    expect(isNotificationCall('chat.update', { channel: 'U0ABC', ts: '1.2', text: 'hi' })).toBe(false);
    expect(isNotificationCall('conversations.open', { users: 'U0ABC,U0DEF' })).toBe(false);
    expect(isNotificationCall('conversations.open', { channel: 'G0ABC' })).toBe(false);
    expect(isNotificationCall('users.lookupByEmail', {})).toBe(false);
    expect(isNotificationCall('users.info', { user: 'C0ABC' })).toBe(false);
    for (const m of ['chat.postEphemeral', 'views.publish', 'views.open', 'conversations.create', 'conversations.invite', 'conversations.members', 'reactions.add', 'chat.getPermalink']) {
      expect(isNotificationCall(m, { channel: 'D0ABC', user: 'U0ABC', users: 'U0ABC' }), m).toBe(false);
    }
  });

  it('refuses a DM with a control other than a link button, or legacy attachments', () => {
    const plain = { type: 'actions', elements: [{ type: 'button', action_id: 'briefing_run_again', text: { type: 'plain_text', text: 'Run again' }, value: 'run' }] };
    const menu = { type: 'section', text: { type: 'mrkdwn', text: 'x' }, accessory: { type: 'static_select', action_id: 'm', options: [] } };
    expect(isNotificationCall('chat.postMessage', { channel: 'U0ABC', blocks: [link, plain] })).toBe(false);
    expect(isNotificationCall('chat.postMessage', { channel: 'U0ABC', blocks: [menu] })).toBe(false);
    expect(isNotificationCall('chat.postMessage', { channel: 'U0ABC', blocks: [{ type: 'input', element: { type: 'plain_text_input' } }] })).toBe(false);
    expect(isNotificationCall('chat.postMessage', { channel: 'U0ABC', blocks: 'not json' })).toBe(false);
    expect(isNotificationCall('chat.postMessage', { channel: 'U0ABC', text: 'hi', attachments: [{ text: 'x' }] })).toBe(false);
    expect(isNotificationCall('chat.update', { channel: 'D0ABC', ts: '1.2', blocks: [plain] })).toBe(false);
  });
});

describe('the notification path (slackNotifier through gateSlackClient)', () => {
  function gated(o: { interactions: boolean; notifications: boolean; workspace?: FlagSlackWorkspace | null }) {
    const client = new WebClient('xoxb-test', { retryConfig: { retries: 0 } });
    const sent: Array<{ method: string; body: Record<string, unknown> }> = [];
    (client as any).makeRequest = vi.fn(async (url: string, body: Record<string, unknown>) => {
      sent.push({ method: url, body });
      return { status: 200, headers: {}, request: { path: url }, data: { ok: true, channel: { id: 'D0DM' }, user: { id: 'U0ABC' } } };
    });
    const asked = { interactions: [] as Array<FlagSlackWorkspace>, notifications: [] as Array<FlagSlackWorkspace> };
    const ws = o.workspace === undefined ? { teamId: 'T03NX240W' } : o.workspace;
    gateSlackClient(client, async () => ws,
      async w => { asked.interactions.push(w); return o.interactions; },
      async w => { asked.notifications.push(w); return o.notifications; });
    return { client, notifier: slackNotifier(client)!, sent, asked };
  }
  const off = { data: { error: SLACK_OFF_ERROR } };
  const invite = { channel: 'U0ABC', text: 'Sammy invited you', blocks: [{ type: 'actions', elements: [{ type: 'button', action_id: 'chat_member_join', text: { type: 'plain_text', text: 'Join' }, url: 'https://t.example/p/x?invite=m1' }] }] };

  it('interactions off, notifications on: lookups and one-person DMs from the notifier go', async () => {
    const { notifier, sent, asked } = gated({ interactions: false, notifications: true });
    await notifier.users.lookupByEmail({ email: 'a@b.com' });
    await notifier.users.info({ user: 'U0ABC' });
    await notifier.conversations.open({ users: 'U0ABC' });
    await notifier.chat.postMessage(invite);
    await notifier.chat.postMessage({ channel: 'D0DM', text: 'hi' });
    await notifier.chat.update({ channel: 'D0DM', ts: '1.2', text: 'hi' });
    expect(sent.map(s => s.method)).toEqual(['users.lookupByEmail', 'users.info', 'conversations.open', 'chat.postMessage', 'chat.postMessage', 'chat.update']);
    expect(sent[3].body).toMatchObject({ channel: 'U0ABC', text: 'Sammy invited you' });
    expect(asked.notifications).toEqual(Array(6).fill({ teamId: 'T03NX240W' }));
  });

  it('interactions off, notifications on: the same calls on the app client itself stay refused', async () => {
    const { client, sent } = gated({ interactions: false, notifications: true });
    await expect(client.users.lookupByEmail({ email: 'a@b.com' })).rejects.toMatchObject(off);
    await expect(client.users.info({ user: 'U0ABC' })).rejects.toMatchObject(off);
    await expect(client.chat.postMessage(invite)).rejects.toMatchObject(off);
    expect(sent).toEqual([]);
  });

  it('interactions off, notifications on: the notifier is still refused outside the notification shape', async () => {
    const { notifier, sent } = gated({ interactions: false, notifications: true });
    await expect(notifier.chat.postMessage({ channel: 'C0CHAN', text: 'hi' })).rejects.toMatchObject(off);
    await expect(notifier.chat.postMessage({ channel: 'U0ABC', thread_ts: '1.2', text: 'a reply' })).rejects.toMatchObject(off);
    await expect(notifier.chat.postMessage({ channel: 'U0ABC', text: 'x', blocks: [{ type: 'actions', elements: [{ type: 'button', action_id: 'briefing_run_again', text: { type: 'plain_text', text: 'Run again' } }] }] })).rejects.toMatchObject(off);
    await expect(notifier.conversations.open({ users: 'U0ABC,U0DEF' })).rejects.toMatchObject(off);
    await expect(notifier.chat.update({ channel: 'C0CHAN', ts: '1.2', text: 'hi' })).rejects.toMatchObject(off);
    expect(sent).toEqual([]);
  });

  it('a call made right after a notifier call, outside it, is not let through', async () => {
    const { client, notifier, sent } = gated({ interactions: false, notifications: true });
    const viaNotifier = notifier.chat.postMessage({ channel: 'U0ABC', text: 'hi' });
    const direct = client.chat.postMessage({ channel: 'U0ABC', text: 'hi' });
    await viaNotifier;
    await expect(direct).rejects.toMatchObject(off);
    expect(sent.map(s => s.method)).toEqual(['chat.postMessage']);
  });

  it('both off: the notifier is refused like everything else, and auth.test still goes', async () => {
    const { client, notifier, sent } = gated({ interactions: false, notifications: false });
    await expect(notifier.users.lookupByEmail({ email: 'a@b.com' })).rejects.toMatchObject(off);
    await expect(notifier.chat.postMessage(invite)).rejects.toMatchObject(off);
    await client.auth.test();
    expect(sent.map(s => s.method)).toEqual(['auth.test']);
  });

  it('interactions on: everything goes as before, and notifications is not asked', async () => {
    const { client, notifier, sent, asked } = gated({ interactions: true, notifications: false });
    await notifier.chat.postMessage({ channel: 'C0CHAN', text: 'hi' });
    await client.chat.postMessage({ channel: 'C0CHAN', text: 'hi' });
    expect(sent.map(s => s.method)).toEqual(['chat.postMessage', 'chat.postMessage']);
    expect(asked.notifications).toEqual([]);
  });

  it('fails closed: with the workspace unknown, the notifier is refused without asking either flag', async () => {
    const { notifier, sent, asked } = gated({ interactions: true, notifications: true, workspace: null });
    await expect(notifier.users.lookupByEmail({ email: 'a@b.com' })).rejects.toMatchObject(off);
    await expect(notifier.chat.postMessage(invite)).rejects.toMatchObject(off);
    expect(sent).toEqual([]);
    expect(asked).toEqual({ interactions: [], notifications: [] });
  });

  it('decides per workspace: notifications on for one workspace leaves another refused', async () => {
    const client = new WebClient('xoxb-test', { retryConfig: { retries: 0 } });
    const sent: string[] = [];
    (client as any).makeRequest = vi.fn(async (url: string) => { sent.push(url); return { status: 200, headers: {}, request: { path: url }, data: { ok: true } }; });
    let ws: FlagSlackWorkspace = { teamId: 'T0OTHER' };
    gateSlackClient(client, async () => ws, async () => false, async w => w.teamId === 'T03NX240W');
    const notifier = slackNotifier(client)!;
    await expect(notifier.users.info({ user: 'U0ABC' })).rejects.toMatchObject(off);
    ws = { teamId: 'T03NX240W' };
    await notifier.users.info({ user: 'U0ABC' });
    expect(sent).toEqual(['users.info']);
  });

  it('is null without a client, and a missing method rejects rather than throwing', async () => {
    expect(slackNotifier(null)).toBeNull();
    expect(slackNotifier(undefined)).toBeNull();
    await expect(slackNotifier({})!.chat.postMessage({ channel: 'U0ABC' })).rejects.toThrow(/no chat.postMessage/);
  });
});

describe('the DMs’ link buttons while interactions are off', () => {
  it('acks a Join / Decline / Open chat click with nothing, so Slack shows no error, and runs no listener', async () => {
    for (const action_id of ['chat_member_join', 'chat_member_decline', 'chat_member_open']) {
      const ack = vi.fn(async () => {});
      const next = vi.fn(async () => {});
      await slackInteractionsMiddleware(async () => false)({
        body: { type: 'block_actions', team: { id: 'T03NX240W' }, actions: [{ action_id, type: 'button', url: 'https://t.example' }] },
        context: { teamId: 'T03NX240W' }, ack, next,
      });
      expect(ack).toHaveBeenCalledWith();
      expect(next).not.toHaveBeenCalled();
    }
  });
});
