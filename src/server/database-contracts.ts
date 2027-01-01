/** SDK-independent contracts; never creates a connection or changes stored records. */
export class AppDatabaseError extends Error {
  constructor(public code: string, message?: string) { super(message || code); }
}
export function isAppDatabaseError(e: unknown): e is AppDatabaseError {
  return e instanceof AppDatabaseError;
}
export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
export function isValidRecordId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{2,100}$/.test(value);
}
export function safePart(value: string) { return value.replace(/[^A-Za-z0-9_-]/g, '_'); }
export function tenantTable(base: string, tenantId: string) { return base + '_' + safePart(tenantId); }
export function pageSize(value: unknown, fallback = 50, maximum = 100): number | null {
  const n = value === undefined ? fallback : Number(value);
  return Number.isInteger(n) && n >= 1 && n <= maximum ? n : null;
}
export function paginationOffset(token?: string): number {
  if (token === undefined || token === '') return 0;
  try {
    if (typeof token !== 'string' || token.length > 4096) throw new Error();
    const decoded = atob(token);
    if (!/^(0|[1-9]\d*)$/.test(decoded)) throw new Error();
    const offset = Number(decoded);
    if (!Number.isSafeInteger(offset)) throw new Error();
    return offset;
  } catch { throw new AppDatabaseError('AppDatabaseInvalidInput', 'Invalid pagination token.'); }
}
export function validDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + 'T00:00:00.000Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}
export function optionalText(value: unknown, maximum: number): string | null | undefined {
  if (value === undefined || value === null || value === '') return null;
  return typeof value === 'string' && value.trim().length <= maximum ? value.trim() : undefined;
}
export function cleanText(value: unknown, maximum: number): string | null {
  const text = optionalText(value, maximum);
  return text ? text : null;
}
export function versionCondition(record: Record<string, unknown>) {
  return { ...(record['status'] !== undefined ? { status: record['status'] } : {}),
    ...(record['version'] !== undefined ? { version: record['version'] } : {}) };
}
/** Compatible with existing JSON fingerprints; do not canonicalize persisted receipts. */
export function requestFingerprint(value: Record<string, unknown>) { return JSON.stringify(value); }
export function receiptMatches(receipt: Record<string, unknown>, tenantId: string, actorId: string, fingerprint: string) {
  return receipt['tenantId'] === tenantId && receipt['createdBy'] === actorId && receipt['fingerprint'] === fingerprint;
}
export type TransactionOperation = { op: 'add' | 'update' | 'delete'; collection: string; items: unknown[]; patch?: boolean };
/** Append-only at the SDK boundary; privileged direct SQL remains an operational boundary. */
export function validateOperations(ops: TransactionOperation[]) {
  const actors = new Map<string, Set<unknown>>();
  for (const op of ops.filter(op => op.op === 'add' && op.collection.startsWith('audit_events_'))) {
    for (const item of op.items) if (isRecord(item)) {
      const key = String(item['tenantId']);
      const set = actors.get(key) || new Set();
      set.add(item['actorId']); actors.set(key, set);
    }
  }
  for (const op of ops) {
    if (/^(audit_events|configuration_history|workflow_decisions)_/.test(op.collection) && op.op !== 'add') {
      throw new AppDatabaseError('AppDatabaseInvalidInput', 'History records are append-only.');
    }
    if (op.op === 'delete') continue;
    for (const item of op.items) {
      if (!isRecord(item)) throw new AppDatabaseError('AppDatabaseInvalidInput');
      const record = op.op === 'add' ? item : item['record'];
      if (!isRecord(record)) throw new AppDatabaseError('AppDatabaseInvalidInput');
      if (typeof record['tenantId'] === 'string' && op.collection !== 'tenants' && !op.collection.startsWith('user_tenants_') && !op.collection.endsWith('_' + safePart(record['tenantId']))) {
        throw new AppDatabaseError('AppDatabaseScopeMismatch');
      }
      if (op.op === 'add' && /^(audit_events|domain_events)_/.test(op.collection)) {
        const audit = op.collection.startsWith('audit_events_');
        const stringFields = ['id', 'tenantId', 'actorId', ...(audit ? ['action', 'resource'] : ['eventType', 'aggregateType', 'aggregateId'])];
        if (stringFields.some(key => typeof record[key] !== 'string' || !record[key]) || record['schemaVersion'] !== 1 ||
          typeof record['occurredAt'] !== 'string' || !Number.isFinite(Date.parse(record['occurredAt'])) ||
          (audit ? !record['action'] || !record['resource'] || !isRecord(record['details']) :
            !record['eventType'] || !record['aggregateType'] || !record['aggregateId'] || !isRecord(record['payload']))) {
          throw new AppDatabaseError('AppDatabaseInvalidInput', 'Invalid event contract.');
        }
        const auditActors = actors.get(String(record['tenantId']));
        if (auditActors && (auditActors.size !== 1 || !auditActors.has(record['actorId']))) {
          throw new AppDatabaseError('AppDatabaseInvalidInput', 'Inconsistent event actor.');
        }
      }
    }
  }
}
export function databaseErrorCode(cause: { code?: string; message?: string }): string {
  const known = ['AppDatabaseDuplicateId', 'AppDatabaseConditionFailed', 'AppDatabaseConflict', 'AppDatabaseQuotaExceeded'];
  return known.find(code => String(cause.message || '').includes(code)) ||
    ({ '23505': 'AppDatabaseDuplicateId', '40001': 'AppDatabaseConflict', '40P01': 'AppDatabaseConflict', '42501': 'AppDatabasePartitionAccessDenied' }[cause.code || '']) || 'AppDatabaseUnknownOutcome';
}
export const DATABASE_FAILURES: Record<string, { status: number; message: string }> = {
  AppDatabaseInvalidInput: { status: 400, message: 'The request contains invalid data.' },
  AppDatabaseScopeMismatch: { status: 403, message: 'Access to this tenant data is denied.' },
  AppDatabasePartitionAccessDenied: { status: 403, message: 'Access to this tenant data is denied.' },
  AppDatabaseConditionFailed: { status: 409, message: 'The record changed. Reload before retrying.' },
  AppDatabaseConflict: { status: 409, message: 'The record changed. Reload before retrying.' },
  AppDatabaseDuplicateId: { status: 409, message: 'A record already exists for this request.' },
  AppDatabaseQuotaExceeded: { status: 429, message: 'The database request quota is temporarily exhausted.' },
  AppDatabaseReadIncomplete: { status: 503, message: 'The database could not confirm a complete result. Narrow the query and retry.' },
  AppDatabaseUnknownOutcome: { status: 503, message: 'The database could not confirm the result. Reload and verify before retrying.' },
};