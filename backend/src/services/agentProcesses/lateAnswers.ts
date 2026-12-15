/**
 * A late answer (userTasks.ts): one that reached termag after its question or
 * needs-person ended. It is kept as a `late-answer` record on its instance,
 * and nothing is sent to the engine: the instance has moved on. Its keys
 * (`instance:<pid>`, `step:<activityId>`, `task:<id>` or `incident:<id>`) put
 * it among the instance's records, so a later agent step's brief, `termag
 * process show` and a decision point's lookback see it as they see any record.
 *
 * `LateAnswerSink` is the seam: the records entry point (Q9's `writeRecord`)
 * can take this over and route the record like any other of its kind.
 */
import { LATE_ANSWER_KIND } from './model';
import type { LateAnswer, LateAnswerResult, LateAnswerSink, NeedsYouStore } from './userTasks';

export { LATE_ANSWER_KIND };

export interface LateAnswerDeps {
  store: Pick<NeedsYouStore, 'addRecord'>;
}

export function lateAnswerSink(deps: LateAnswerDeps): LateAnswerSink {
  return {
    async record(a: LateAnswer): Promise<LateAnswerResult | 'duplicate'> {
      const answer = a.choice ?? a.text ?? '';
      const recordId = await deps.store.addRecord({
        processId: a.process.id, kind: LATE_ANSWER_KIND, direction: 'in', producer: `person:${a.answeredBy}`, trust: 'person',
        keys: [`instance:${a.processInstanceId}`, `step:${a.activityId}`, `${a.kind === 'question' ? 'task' : 'incident'}:${a.itemId}`],
        payload: {
          kind: a.kind, itemId: a.itemId, activityId: a.activityId, stepName: a.stepName, question: a.question, processInstanceId: a.processInstanceId,
          choice: a.choice, text: a.text, note: a.note, answeredBy: a.answeredBy, answeredAt: a.answeredAt, endedAt: a.endedAt, ended: a.ended,
        },
        summary: `A late answer to ${a.question ?? a.stepName ?? a.activityId}: ${answer.slice(0, 200)}`,
        // One late answer per person and item.
        dedupeKey: `late-answer:${a.itemId}:${a.answeredBy}`,
      });
      if (recordId === 'duplicate') return 'duplicate';
      return { recordId };
    },
  };
}
