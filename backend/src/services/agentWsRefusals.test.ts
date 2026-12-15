import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  agentVersionFromHeaders, refusalAttributes, refusalLine, RefusalThrottle, recordAgentWsRefusal, REFUSAL_LOG_EVERY_MS,
  type AgentWsRefusal,
} from './agentWsRefusals';

const revoked: AgentWsRefusal = {
  cause: 'revoked-token',
  reason: 'invalid or revoked token',
  tokenId: 'tok_1',
  userId: 'usr_1',
  unixUser: 'alice',
  revokedAt: new Date('2026-11-17T23:00:00Z'),
  agentVersion: '1.0.0+abcdef012345',
  peer: '127.0.0.1',
};

describe('agentVersionFromHeaders', () => {
  it('reads a version, and nothing that is not one', () => {
    expect(agentVersionFromHeaders({ 'x-termag-agent': '1.0.0+abcdef012345' })).toBe('1.0.0+abcdef012345');
    expect(agentVersionFromHeaders({})).toBeNull();
    expect(agentVersionFromHeaders({ 'x-termag-agent': '1.0 evil=1' })).toBeNull();
    expect(agentVersionFromHeaders({ 'x-termag-agent': 'x'.repeat(65) })).toBeNull();
  });
});

describe('refusalAttributes / refusalLine', () => {
  it('carries why and whose, never the token', () => {
    const a = refusalAttributes(revoked, 3);
    expect(a).toMatchObject({
      'event.name': 'termag.agent_ws.refused',
      'termag.agent_ws.cause': 'revoked-token',
      'termag.agent_ws.reason': 'invalid or revoked token',
      'termag.ws.close_code': 1008,
      'termag.agent_token.id': 'tok_1',
      'user.id': 'usr_1',
      'termag.unix_user': 'alice',
      'termag.agent_token.revoked_at': '2026-11-17T23:00:00.000Z',
      'termag.agent.version': '1.0.0+abcdef012345',
      'termag.agent_ws.suppressed': 3,
    });
    expect(a).not.toHaveProperty('termag.instance.id');
    const line = refusalLine(revoked);
    expect(line).toBe('[AGENT-WS] refused cause=revoked-token reason="invalid or revoked token" token=tok_1 user=usr_1 unix=alice revokedAt=2026-11-17T23:00:00.000Z agent=1.0.0+abcdef012345 peer=127.0.0.1');
    expect(refusalLine({ cause: 'unknown-token', reason: 'invalid or revoked token' })).toBe('[AGENT-WS] refused cause=unknown-token reason="invalid or revoked token" agent=unknown');
    expect(line).not.toMatch(/tmag_/);
  });
});

describe('RefusalThrottle', () => {
  it('logs a loop once per window, with how many it held back', () => {
    const t = new RefusalThrottle(60_000);
    const key = RefusalThrottle.keyOf(revoked);
    expect(t.log(key, 0)).toEqual({ log: true, suppressed: 0 });
    expect(t.log(key, 5_000).log).toBe(false);
    expect(t.log(key, 10_000).log).toBe(false);
    expect(t.log(RefusalThrottle.keyOf({ ...revoked, tokenId: 'tok_2' }), 10_000).log).toBe(true);
    expect(t.log(key, 60_000)).toEqual({ log: true, suppressed: 2 });
  });

  it('keys an unknown token by its peer', () => {
    expect(RefusalThrottle.keyOf({ cause: 'unknown-token', reason: 'r', peer: '10.0.0.1' })).toBe('unknown-token|peer:10.0.0.1');
  });
});

describe('recordAgentWsRefusal', () => {
  afterEach(() => vi.restoreAllMocks());
  it('writes one journal line per window and never throws', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const r = { ...revoked, tokenId: 'tok_record' };
    recordAgentWsRefusal(r, 1_000);
    recordAgentWsRefusal(r, 2_000);
    recordAgentWsRefusal(r, 1_000 + REFUSAL_LOG_EVERY_MS);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[1][0]).toContain('(1 more since the last line)');
  });
});
