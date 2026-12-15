// AWS answers the code asks for on purpose, kept off the error count. The AWS
// SDK instrumentation sets an ERROR status and records an exception on every
// rejected call, before any hook of ours runs, so an existence check (S3
// HeadObject 404 on `files/download`) or an idempotent teardown step (IAM
// NoSuchEntity on a role already deleted, EC2 DependencyViolation while a
// terminated box's ENI detaches) became an error group of its own: in Nov 2026
// the HeadObject 404 alone was the largest one.
//
// ExpectedAwsErrorProcessor wraps an AWS span's setStatus and recordException
// as it starts (after ErrorDescriptionProcessor, so it wraps that one's
// wrappers): the ERROR status is held until the exception arrives, and an
// exception expectedAwsError names is dropped with its status. The span keeps
// its http.response.status_code and gets `aws.error.code` and
// `termag.aws.expected_error`, so the calls can still be counted. The code
// that made the call is what decides it was fine (it treats the answer as
// done, absent or retry); a rule here is only for an answer it already
// handles that way.
import type { Context, Exception, SpanStatus } from '@opentelemetry/api';
import { SpanStatusCode } from '@opentelemetry/api';
import type { ReadableSpan, Span, SpanProcessor } from '@opentelemetry/sdk-trace-base';
import { awsErrorCode } from '../boxTeardownPolicy';

type Rule = { service: string; operations: RegExp; codes: ReadonlySet<string> };

const RULES: readonly Rule[] = [
  // Existence checks (spaceObjects.head / read): absent is an answer, the route's 404.
  { service: 'S3', operations: /^(HeadObject|GetObject)$/, codes: new Set(['NotFound', 'NoSuchKey']) },
  // Teardown and backfill steps: a role, profile or policy already gone is done (boxProvisioner.deleteBoxRole).
  { service: 'IAM', operations: /^(Delete|Remove|Detach|List|Get)/, codes: new Set(['NoSuchEntity', 'NoSuchEntityException']) },
  // An instance already gone (terminateInstance, waitForTerminated).
  { service: 'EC2', operations: /^(TerminateInstances|DescribeInstances)$/, codes: new Set(['InvalidInstanceID.NotFound']) },
  // The box SG: already gone is done; DependencyViolation is the ENI still detaching, which deleteSgWithRetry waits out.
  { service: 'EC2', operations: /^DeleteSecurityGroup$/, codes: new Set(['InvalidGroup.NotFound', 'DependencyViolation']) },
  { service: 'EC2', operations: /^RevokeSecurityGroupIngress$/, codes: new Set(['InvalidGroup.NotFound', 'InvalidPermission.NotFound']) },
  // A volume never modified answers with an error, not an empty list (boxDisk.latestModification).
  { service: 'EC2', operations: /^DescribeVolumesModifications$/, codes: new Set(['InvalidVolumeModification.NotFound']) },
];

/** The error's code when it is an answer the calling code expects from this AWS operation, else null. */
export function expectedAwsError(service: unknown, operation: unknown, err: unknown): string | null {
  if (typeof service !== 'string' || typeof operation !== 'string') return null;
  let code = awsErrorCode(err);
  // S3 answers a HEAD with no body, so the SDK has only the status to name it by.
  if (!code && service === 'S3') {
    const status = (err as { $metadata?: { httpStatusCode?: unknown } } | null)?.$metadata?.httpStatusCode;
    if (status === 404) code = 'NotFound';
  }
  if (!code) return null;
  for (const r of RULES) {
    if (r.service === service && r.operations.test(operation) && r.codes.has(code)) return code;
  }
  return null;
}

export class ExpectedAwsErrorProcessor implements SpanProcessor {
  onStart(span: Span, _ctx: Context): void {
    const attrs = (span as unknown as ReadableSpan).attributes;
    if (attrs['rpc.system'] !== 'aws-api') return;
    const service = attrs['rpc.service'];
    const operation = attrs['rpc.method'];
    const setStatus = span.setStatus.bind(span);
    const recordException = span.recordException.bind(span);
    const end = span.end.bind(span);
    let held: SpanStatus | null = null;
    span.setStatus = (status: SpanStatus) => {
      if (status.code !== SpanStatusCode.ERROR) return setStatus(status);
      held = status;
      return span;
    };
    span.recordException = (exception: Exception, time) => {
      const code = expectedAwsError(service, operation, exception);
      const status = held;
      held = null;
      if (code) {
        span.setAttributes({ 'aws.error.code': code, 'termag.aws.expected_error': true });
        return;
      }
      if (status) setStatus(status);
      recordException(exception, time);
    };
    span.end = (time) => {
      if (held) setStatus(held);
      held = null;
      end(time);
    };
  }
  onEnd(): void {}
  forceFlush(): Promise<void> { return Promise.resolve(); }
  shutdown(): Promise<void> { return Promise.resolve(); }
}
