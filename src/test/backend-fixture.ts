/** In-memory Data API double: runs the real SDK, routing and domain handlers without touching hosted records. */
export const store = new Map<string, Map<string, any>>();
export const calls: any[] = [];
export function seed(collection: string, rows: any[]) {
  store.set(collection, new Map(rows.map(row => [row.id, structuredClone(row)])));
}
export function rows(collection: string): any[] { return [...(store.get(collection)?.values() || [])]; }
export function clear() { store.clear(); calls.length = 0; }
export const admin = {
  auth: { async getUser(token: string) { return token === 'test-session' ? { data: { user: { id: 'actor-01', email: 'actor@example.test', user_metadata: {} } }, error: null } : { data: {}, error: { message: 'Invalid session' } }; } },
  from(_table: string) {
    let collection = '', ids: string[] | undefined, start = 0, end = 999;
    const query = {
      select(_fields: string) { return query; },
      eq(_field: string, value: string) { collection = value; return query; },
      in(_field: string, value: string[]) { ids = value; return query; },
      order(_field: string, _options: any) { return query; },
      range(a: number, b: number) { start = a; end = b; return query; },
      then(resolve: any) {
        const result = rows(collection).filter(row => !ids || ids.includes(row.id)).slice(start, Math.min(end + 1, start + 1000));
        return Promise.resolve({ data: result.map(row => ({ id: row.id, data: row })), error: null }).then(resolve);
      },
    };
    return query;
  },
  async rpc(_name: string, { ops }: any) {
    calls.push(structuredClone(ops));
    const draft = structuredClone(store);
    try {
      for (const op of ops) {
        const table = draft.get(op.collection) || new Map();
        draft.set(op.collection, table);
        for (const item of op.items) {
          if (op.op === 'delete') { table.delete(item); continue; }
          const old = table.get(item.id);
          if (op.op === 'add') {
            if (old) throw new Error('AppDatabaseDuplicateId');
            table.set(item.id, item);
          } else {
            if (item.if && (!old || Object.entries(item.if).some(([key, value]) => JSON.stringify(old[key] ?? null) !== JSON.stringify(value)))) throw new Error('AppDatabaseConditionFailed');
            const record = op.patch ? { ...old, ...item.record } : item.record;
            if (op.patch) for (const key of Object.keys(record)) if (record[key] === null) delete record[key];
            table.set(item.id, { ...record, id: item.id });
          }
        }
      }
      store.clear(); for (const [table, records] of draft) store.set(table, records);
      return { error: null };
    } catch (cause) { return { error: { message: cause instanceof Error ? cause.message : 'Unknown' } }; }
  },
  storage: { from() { return { async createSignedUrl() { return { data: null }; }, async upload() { return { error: null }; }, async remove() { return { error: null }; } }; } },
};