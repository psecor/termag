/** A memory RecordStore (records.ts) for unit and engine tests; it behaves as recordsPrisma.ts's does. */
import type { DeliveryRow, RecordRow, RecordStore, StoredRecord } from './records';

export function memoryRecordStore(now: () => Date = () => new Date()) {
  const records: StoredRecord[] = [];
  const deliveries: DeliveryRow[] = [];
  let n = 0;
  const store: RecordStore = {
    async insert(row: RecordRow) {
      const had = records.find((r) => r.userProjectId === row.userProjectId && r.dedupeKey === row.dedupeKey);
      if (had) return { record: had, created: false };
      // Strictly increasing times, so "newest" is well defined within one test.
      const last = records.at(-1)?.receivedAt.getTime() ?? 0;
      const record: StoredRecord = { ...row, id: `rec${++n}`, receivedAt: new Date(Math.max(now().getTime(), last + 1)) };
      records.push(record);
      return { record, created: true };
    },
    async addDelivery(d) { deliveries.push(d); },
    async deliveries(recordId) { return deliveries.filter((d) => d.recordId === recordId); },
    async heldFor(userProjectId, kind, key, processInstanceId, since) {
      const hit = records
        .filter((r) => r.userProjectId === userProjectId && r.kind === kind && r.direction === 'in' && r.keys.includes(key) && r.receivedAt >= since)
        .filter((r) => !deliveries.some((d) => d.recordId === r.id && d.processInstanceId === processInstanceId && (d.result === 'correlated' || d.result === 'started')));
      return hit.at(-1) ?? null;
    },
    async refusedStarts(now, limit) {
      return deliveries
        .filter((d) => d.result === 'refused' && d.correlation.retry === true && Number(d.correlation.deadline) > now.getTime())
        .map((delivery) => ({ record: records.find((r) => r.id === delivery.recordId)!, delivery }))
        .filter((x) => x.record)
        .slice(0, limit);
    },
    async supersedeRefusedStarts(recordId, processId, beforeAttempt) {
      for (const d of deliveries) if (d.recordId === recordId && d.result === 'refused' && d.correlation.process === processId && Number(d.correlation.attempt ?? 1) < beforeAttempt) d.correlation = { ...d.correlation, retry: false };
    },
    async recentWaitNames(since, limit) {
      const rows = records.filter((r) => r.receivedAt >= since && r.direction === 'in');
      return rows.length > limit ? null : new Set(rows.flatMap((r) => r.keys.map((k) => `${r.kind}/${k}`)));
    },
    async lookback(userProjectId, q) {
      return records
        .filter((r) => r.userProjectId === userProjectId && r.receivedAt >= q.since && (!q.kinds || q.kinds.includes(r.kind)) && !q.excludeIds?.includes(r.id))
        .filter((r) => r.keys.some((k) => q.keys.includes(k)) || r.entities.some((e) => q.entities.includes(e)))
        .reverse().slice(0, q.limit);
    },
    async deleteBefore(before, limit) {
      const old = records.filter((r) => r.receivedAt < before).slice(0, limit);
      for (const r of old) {
        records.splice(records.indexOf(r), 1);
        for (let i = deliveries.length - 1; i >= 0; i--) if (deliveries[i].recordId === r.id) deliveries.splice(i, 1);
      }
      return old.length;
    },
  };
  return { store, records, deliveries };
}
