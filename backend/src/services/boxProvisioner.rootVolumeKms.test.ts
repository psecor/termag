// The root volume's KMS key: BOX_ROOT_VOLUME_KMS_KEY_ID is read
// into the config, and RunInstances names a key on the root volume exactly
// when the launch was given one (boxRootVolumeKms.ts decides, per launch);
// without one the volume takes the account's default key as before. Encrypted
// stays true either way, because hibernation needs it.
import { describe, expect, it } from 'vitest';
import { getBoxConfig, rootEbs, type BoxAmi } from './boxProvisioner';

const ami: BoxAmi = { imageId: 'ami-1', rootDeviceName: '/dev/sda1', rootVolumeGb: 120, hibernationSupported: true, termagSha: null, createdAt: null };
const hibernation = { configured: true, rootVolumeGb: 152 } as never;
const KEY = 'arn:aws:kms:us-east-2:123456789012:alias/termag-box-ebs';

const env = {
  AWS_REGION: 'us-east-2',
  AGENT_WS_URL: 'wss://termag.example.internal/termag/ws/agent',
  BOX_RESOURCE_PREFIX: 'termag-boxes',
  BOX_PERMISSIONS_BOUNDARY_ARN: 'arn:aws:iam::123456789012:policy/termag-boxes-boundary',
  BOX_VPC_ID: 'vpc-0123',
  BOX_SUBNET_ID: 'subnet-a',
};

describe('BOX_ROOT_VOLUME_KMS_KEY_ID', () => {
  it('is read, trimmed', () => {
    expect(getBoxConfig({ ...env, BOX_ROOT_VOLUME_KMS_KEY_ID: ` ${KEY} ` })?.rootVolumeKmsKeyId).toBe(KEY);
  });

  it('is unset when the variable is missing or blank', () => {
    expect(getBoxConfig(env)?.rootVolumeKmsKeyId).toBeUndefined();
    expect(getBoxConfig({ ...env, BOX_ROOT_VOLUME_KMS_KEY_ID: '  ' })?.rootVolumeKmsKeyId).toBeUndefined();
  });
});

describe('rootEbs key', () => {
  it('names the launch\'s key on the root volume, still encrypted', () => {
    expect(rootEbs({ ami, hibernation, rootVolumeKmsKeyId: KEY }, true)).toMatchObject({ Encrypted: true, KmsKeyId: KEY });
  });

  it('names no key when the launch has none, as before', () => {
    const ebs = rootEbs({ ami, hibernation }, false);
    expect(ebs).toMatchObject({ Encrypted: true });
    expect(ebs).not.toHaveProperty('KmsKeyId');
  });
});
