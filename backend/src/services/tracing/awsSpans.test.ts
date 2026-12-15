import { describe, expect, it } from 'vitest';
import { SpanKind, SpanStatusCode } from '@opentelemetry/api';
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { ErrorDescriptionProcessor } from './scrub';
import { ExpectedAwsErrorProcessor, expectedAwsError } from './awsSpans';

const awsError = (name: string, status: number) => Object.assign(new Error(`${name} message`), { name, $metadata: { httpStatusCode: status } });

function provider() {
  const exporter = new InMemorySpanExporter();
  const p = new BasicTracerProvider({
    spanProcessors: [new ErrorDescriptionProcessor(), new ExpectedAwsErrorProcessor(), new SimpleSpanProcessor(exporter)],
  });
  return { tracer: p.getTracer('test'), exported: () => exporter.getFinishedSpans() };
}

/** What @opentelemetry/instrumentation-aws-sdk does with a rejected call, in its order. */
function failedCall(tracer: ReturnType<typeof provider>['tracer'], service: string, operation: string, err: Error) {
  const span = tracer.startSpan(`${service}.${operation}`, {
    kind: SpanKind.CLIENT,
    attributes: { 'rpc.system': 'aws-api', 'rpc.service': service, 'rpc.method': operation },
  });
  span.setAttribute('http.response.status_code', (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode ?? 0);
  span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
  span.recordException(err);
  span.end();
}

describe('expectedAwsError', () => {
  it('names the answers the calling code handles as absent or done', () => {
    // S3 answers a HEAD without a body; the SDK may name it only by its status.
    expect(expectedAwsError('S3', 'HeadObject', awsError('NotFound', 404))).toBe('NotFound');
    expect(expectedAwsError('S3', 'HeadObject', { $metadata: { httpStatusCode: 404 } })).toBe('NotFound');
    expect(expectedAwsError('S3', 'GetObject', awsError('NoSuchKey', 404))).toBe('NoSuchKey');
    for (const op of ['DeleteRole', 'DeleteInstanceProfile', 'RemoveRoleFromInstanceProfile', 'DetachRolePolicy', 'ListRolePolicies', 'DeleteRolePolicy', 'GetRolePolicy']) {
      expect(expectedAwsError('IAM', op, awsError('NoSuchEntity', 404))).toBe('NoSuchEntity');
    }
    expect(expectedAwsError('EC2', 'TerminateInstances', awsError('InvalidInstanceID.NotFound', 400))).toBe('InvalidInstanceID.NotFound');
    expect(expectedAwsError('EC2', 'DescribeInstances', awsError('InvalidInstanceID.NotFound', 400))).toBe('InvalidInstanceID.NotFound');
    expect(expectedAwsError('EC2', 'DeleteSecurityGroup', awsError('DependencyViolation', 400))).toBe('DependencyViolation');
    expect(expectedAwsError('EC2', 'DeleteSecurityGroup', awsError('InvalidGroup.NotFound', 400))).toBe('InvalidGroup.NotFound');
    expect(expectedAwsError('EC2', 'RevokeSecurityGroupIngress', awsError('InvalidPermission.NotFound', 400))).toBe('InvalidPermission.NotFound');
    expect(expectedAwsError('EC2', 'DescribeVolumesModifications', awsError('InvalidVolumeModification.NotFound', 400))).toBe('InvalidVolumeModification.NotFound');
  });

  it('leaves every other answer an error', () => {
    // The same codes from an operation that doesn't expect them.
    expect(expectedAwsError('IAM', 'CreateRole', awsError('NoSuchEntity', 404))).toBeNull();
    expect(expectedAwsError('IAM', 'PutRolePolicy', awsError('NoSuchEntity', 404))).toBeNull();
    expect(expectedAwsError('S3', 'PutObject', awsError('NotFound', 404))).toBeNull();
    expect(expectedAwsError('S3', 'CopyObject', awsError('NoSuchKey', 404))).toBeNull();
    expect(expectedAwsError('EC2', 'RunInstances', awsError('DependencyViolation', 400))).toBeNull();
    // Other answers from the expected operations.
    expect(expectedAwsError('S3', 'HeadObject', awsError('Forbidden', 403))).toBeNull();
    expect(expectedAwsError('S3', 'HeadObject', { $metadata: { httpStatusCode: 500 } })).toBeNull();
    expect(expectedAwsError('IAM', 'DeleteRole', awsError('DeleteConflict', 409))).toBeNull();
    expect(expectedAwsError('EC2', 'TerminateInstances', awsError('OperationNotPermitted', 400))).toBeNull();
    expect(expectedAwsError('EC2', 'DeleteSecurityGroup', awsError('UnauthorizedOperation', 403))).toBeNull();
    expect(expectedAwsError(undefined, 'HeadObject', awsError('NotFound', 404))).toBeNull();
    expect(expectedAwsError('S3', 'HeadObject', null)).toBeNull();
  });
});

describe('ExpectedAwsErrorProcessor', () => {
  it('drops the exception and the ERROR status of an expected answer, and says what it was', () => {
    const { tracer, exported } = provider();
    failedCall(tracer, 'S3', 'HeadObject', awsError('NotFound', 404));
    const [span] = exported();
    expect(span.status.code).toBe(SpanStatusCode.UNSET);
    expect(span.events.filter(e => e.name === 'exception')).toEqual([]);
    expect(span.attributes).toMatchObject({ 'aws.error.code': 'NotFound', 'termag.aws.expected_error': true, 'http.response.status_code': 404 });
  });

  it('records any other failure as before, described by ErrorDescriptionProcessor', () => {
    const { tracer, exported } = provider();
    failedCall(tracer, 'S3', 'HeadObject', awsError('AccessDenied', 403));
    const [span] = exported();
    expect(span.status.code).toBe(SpanStatusCode.ERROR);
    const events = span.events.filter(e => e.name === 'exception');
    expect(events).toHaveLength(1);
    expect(events[0].attributes?.['exception.type']).toBe('AccessDenied');
    // AWS SDK errors are on scrub.ts's quotable allowlist (#2626), so the description is
    // the type plus the redacted SDK text.
    expect(String(events[0].attributes?.['exception.message'])).toMatch(/^AccessDenied\b.*: AccessDenied message$/);
    expect(span.attributes['termag.aws.expected_error']).toBeUndefined();
  });

  it('keeps an ERROR status set with no exception after it', () => {
    const { tracer, exported } = provider();
    const span = tracer.startSpan('EC2.DeleteSecurityGroup', { attributes: { 'rpc.system': 'aws-api', 'rpc.service': 'EC2', 'rpc.method': 'DeleteSecurityGroup' } });
    span.setStatus({ code: SpanStatusCode.ERROR });
    span.end();
    expect(exported()[0].status.code).toBe(SpanStatusCode.ERROR);
  });

  it('leaves spans that are not AWS calls alone', () => {
    const { tracer, exported } = provider();
    const span = tracer.startSpan('GET /x', { attributes: { 'rpc.service': 'S3', 'rpc.method': 'HeadObject' } });
    span.setStatus({ code: SpanStatusCode.ERROR, message: 'boom' });
    span.recordException(awsError('NotFound', 404));
    span.end();
    const [s] = exported();
    expect(s.status.code).toBe(SpanStatusCode.ERROR);
    expect(s.events.filter(e => e.name === 'exception')).toHaveLength(1);
  });
});
