/**
 * The manual EC2 removal a terminated box can still need, by how it was
 * launched. A box the orchestrator launched through the AWS SDK (it has an
 * ec2InstanceId) is torn down by boxProvisioner.terminateBox, which stamps
 * cleanedUpAt, and needs a person only when this orchestrator has no box
 * provisioning. A box launched with `terraform apply` is never recorded with an
 * EC2 id, so nothing here can remove it; an agent dial-in (readyAt, or
 * lastConnectedAt for a host that connected without stamping readyAt) is the
 * only sign an instance exists.
 */
import { usesSharedRole, type SharedBoxRole } from './boxSharedRole';

export interface TeardownFacts {
  kind: string;
  ec2InstanceId: string | null;
  cleanedUpAt: Date | null;
  readyAt: Date | null;
  lastConnectedAt: Date | null;
  iamRoleName: string | null;
  iamInstanceProfileName: string | null;
  /** The box launched with the role every shared-role box uses, which a person must not delete. */
  iamRoleShared: boolean;
}

export const TERRAFORM_TEARDOWN_HINT = 'Run `terraform destroy` in terraform/box/ to remove the EC2';

/** What a person must do to remove the box's EC2, or null when nothing is left for them. */
/** `shared` is the configured shared role, if any (boxSharedRole.parseSharedBoxRole). */
export function manualTeardownHint(box: TeardownFacts, provisioningConfigured: boolean, shared?: SharedBoxRole): string | null {
  if (box.kind !== 'ec2') return null;
  if (box.ec2InstanceId) {
    if (box.cleanedUpAt || provisioningConfigured) return null;
    // Only a role the box owns is named: a shared role serves every other box.
    const role = !usesSharedRole(box, shared) && box.iamRoleName ? ` and its own IAM role ${box.iamRoleName}` : '';
    return `Terminate EC2 instance ${box.ec2InstanceId} in AWS, with its security group${role}; leave any IAM role shared with other boxes (this orchestrator has no box provisioning to do it)`;
  }
  return box.readyAt || box.lastConnectedAt ? TERRAFORM_TEARDOWN_HINT : null;
}
