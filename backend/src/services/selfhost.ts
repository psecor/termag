import { createHash, createHmac, randomBytes } from 'node:crypto';
import { fromTemporaryCredentials } from '@aws-sdk/credential-providers';

export const SELFHOST_CHAT_PROVIDER = 'pi-chat';
export const SELFHOST_BACKEND = 'selfhost';
export const SELFHOST_MODEL = 'glm-5.3-flash';
export const SELFHOST_MODEL_LABEL = 'GLM 5.3 Flash';
export const SELFHOST_CAPABILITY = 'chat-pi-headless-gateway-v2';

export function selfhostConfig(env: NodeJS.ProcessEnv = process.env) {
  const region = env.SELFHOST_STS_REGION ?? 'us-east-1';
  const deployment = env.SELFHOST_DEPLOYMENT_ID ?? 'glm-flash';
  const roleArn = env.SELFHOST_ROLE_ARN;
  if (!roleArn || !/^arn:aws:iam::\d{12}:role\/[A-Za-z0-9+=,.@_/-]+$/.test(roleArn)
    || !/^[a-z]{2}(?:-[a-z]+)+-\d+$/.test(region) || !/^[a-zA-Z0-9_-]+$/.test(deployment)) return null;
  try {
    const url = new URL(env.SELFHOST_UPSTREAM_URL ?? '');
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) return null;
    return { region, deployment, roleArn, upstream: url.origin };
  } catch {
    return null;
  }
}

type Credentials = { accessKeyId: string; secretAccessKey: string; sessionToken?: string; expiration?: Date };
type Config = NonNullable<ReturnType<typeof selfhostConfig>>;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const hmac = (key: string | Buffer, value: string) => createHmac('sha256', key).update(value).digest();

/** Self-hosted replays this exact STS request, including the signed audience and nonce. */
export function selfhostAssertion(
  credentials: Credentials, { region, deployment }: Pick<Config, 'region' | 'deployment'>,
  now = new Date(), nonce = randomBytes(24).toString('base64url'),
): string {
  const date = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const day = date.slice(0, 8);
  const headers: Record<string, string> = {
    'content-type': 'application/x-www-form-urlencoded',
    host: `sts.${region}.amazonaws.com`,
    'x-amz-date': date,
    'x-ld-deployment-id': deployment,
    'x-ld-nonce': nonce,
  };
  if (credentials.sessionToken) headers['x-amz-security-token'] = credentials.sessionToken;
  const names = Object.keys(headers).sort();
  const signed = names.join(';');
  const canonical = ['POST', '/', '', names.map(name => `${name}:${headers[name]}\n`).join(''), signed,
    hash('Action=GetCallerIdentity&Version=2011-06-15')].join('\n');
  const scope = `${day}/${region}/sts/aws4_request`;
  const key = hmac(hmac(hmac(hmac(`AWS4${credentials.secretAccessKey}`, day), region), 'sts'), 'aws4_request');
  const signature = hmac(key, ['AWS4-HMAC-SHA256', date, scope, hash(canonical)].join('\n')).toString('hex');
  return Buffer.from(JSON.stringify({
    Authorization: `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${signed}, Signature=${signature}`,
    'X-Amz-Date': date,
    'X-Deployment-ID': deployment,
    'X-LD-Nonce': nonce,
    ...(credentials.sessionToken ? { 'X-Amz-Security-Token': credentials.sessionToken } : {}),
  })).toString('base64');
}

/** Only the orchestrator can choose the STS session name. The GPU audit log records it in the caller ARN. */
export function selfhostCredentials() {
  const cache = new Map<string, { credentials: Promise<Credentials>; until: number }>();
  return async (config: Config, userId: string) => {
    if (!/^[A-Za-z0-9_-]{1,57}$/.test(userId)) throw new Error('Invalid Termag user ID');
    const key = `${config.roleArn}|${config.region}|${userId}`;
    const now = Date.now();
    const hit = cache.get(key);
    if (hit && hit.until > now) return hit.credentials;
    const credentials = fromTemporaryCredentials({
      clientConfig: { region: config.region },
      params: { RoleArn: config.roleArn, RoleSessionName: `termag-${userId}` },
    })();
    const entry = { credentials, until: now + 60_000 };
    cache.set(key, entry);
    if (cache.size > 256) cache.delete(cache.keys().next().value!);
    try {
      const signed = await credentials;
      entry.until = (signed.expiration?.getTime() ?? now) - 60_000;
      return signed;
    } catch (error) {
      if (cache.get(key) === entry) cache.delete(key);
      throw error;
    }
  };
}
