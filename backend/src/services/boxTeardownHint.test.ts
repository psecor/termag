import { describe, expect, it } from 'vitest';
import { manualTeardownHint, TERRAFORM_TEARDOWN_HINT, type TeardownFacts } from './boxTeardownHint';

const facts = (over: Partial<TeardownFacts> = {}): TeardownFacts => ({
  kind: 'ec2', ec2InstanceId: null, cleanedUpAt: null, readyAt: null, lastConnectedAt: null, iamRoleName: null, iamInstanceProfileName: null, iamRoleShared: false, ...over,
});

describe('manualTeardownHint', () => {
  it('names the box\'s own IAM role for deletion, and never a shared one', () => {
    const own = manualTeardownHint(facts({ ec2InstanceId: 'i-1', iamRoleName: 'termag-box-b1' }), false)!;
    expect(own).toContain('i-1');
    expect(own).toContain('its own IAM role termag-box-b1');
    const shared = manualTeardownHint(facts({ ec2InstanceId: 'i-1', iamRoleName: 'termag-shared-box', iamRoleShared: true }), false)!;
    expect(shared).toContain('i-1');
    expect(shared).not.toContain('termag-shared-box');
    expect(shared).toContain('leave any IAM role shared');
  });

  it('treats a role under the configured shared names as shared even when its row lost the flag', () => {
    const shared = { roleName: 'termag-shared-box', instanceProfileName: 'termag-shared-profile' };
    const hint = manualTeardownHint(facts({ ec2InstanceId: 'i-1', iamRoleName: 'termag-shared-box', iamRoleShared: false }), false, shared)!;
    expect(hint).not.toContain('termag-shared-box');
    const byProfile = manualTeardownHint(facts({ ec2InstanceId: 'i-1', iamRoleName: 'other', iamInstanceProfileName: 'termag-shared-profile' }), false, shared)!;
    expect(byProfile).not.toContain('its own IAM role');
  });

  it('is empty once the teardown ran or provisioning will run it', () => {
    expect(manualTeardownHint(facts({ ec2InstanceId: 'i-1', cleanedUpAt: new Date() }), false)).toBeNull();
    expect(manualTeardownHint(facts({ ec2InstanceId: 'i-1' }), true)).toBeNull();
  });

  it('says `terraform destroy` for a box with no EC2 id whose agent connected, readyAt stamped or not', () => {
    expect(manualTeardownHint(facts({ readyAt: new Date() }), true)).toBe(TERRAFORM_TEARDOWN_HINT);
    expect(manualTeardownHint(facts({ lastConnectedAt: new Date() }), false)).toBe(TERRAFORM_TEARDOWN_HINT);
  });

  it('is empty for a box that never connected, and for a non-EC2 box', () => {
    expect(manualTeardownHint(facts(), false)).toBeNull();
    expect(manualTeardownHint(facts({ kind: 'external', ec2InstanceId: 'i-1' }), false)).toBeNull();
  });
});
