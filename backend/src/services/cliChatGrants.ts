import { randomBytes } from 'node:crypto';

export const CHAT_GRANT_TTL_MS = 5 * 60_000;
export const CHAT_GRANT_MAX = 1000;
export const chatGrantWord = /^[A-Za-z0-9_-]{43}$/;
export const chatProjectId = /^[A-Za-z0-9_-]{1,80}$/;

interface GrantRequest {
  userId: string;
  boxId: string;
  tokenId?: string;
  projectId: string;
  workstream: string;
}

export interface ChatGrant extends GrantRequest {
  expiresAt: number;
  workstreamId?: string;
}

/** Like device authorization codes, these are local to the orchestrator process. */
export class CliChatGrants {
  private readonly grants = new Map<string, ChatGrant>();

  constructor(private readonly now = Date.now) {}

  start(request: GrantRequest): string | null {
    const now = this.now();
    for (const [id, grant] of this.grants) {
      if (grant.expiresAt <= now) this.grants.delete(id);
    }
    if (this.grants.size >= CHAT_GRANT_MAX || [...this.grants.values()].filter(g => g.boxId === request.boxId).length >= 8) return null;
    const id = randomBytes(32).toString('base64url');
    this.grants.set(id, { ...request, expiresAt: now + CHAT_GRANT_TTL_MS });
    return id;
  }

  get(id: string): ChatGrant | undefined {
    const grant = this.grants.get(id);
    if (!grant || grant.expiresAt > this.now()) return grant;
    this.grants.delete(id);
    return undefined;
  }

  approve(id: string, workstreamId: string): boolean {
    const grant = this.get(id);
    if (!grant || grant.workstreamId) return false;
    grant.workstreamId = workstreamId;
    // The person has up to five minutes to approve, then up to five to read.
    grant.expiresAt = this.now() + CHAT_GRANT_TTL_MS;
    return true;
  }

  forBox(id: string, caller: Pick<GrantRequest, 'userId' | 'boxId' | 'tokenId'>): ChatGrant | undefined {
    const grant = this.get(id);
    if (!grant || grant.userId !== caller.userId || grant.boxId !== caller.boxId || grant.tokenId !== caller.tokenId) return undefined;
    return grant;
  }
}
