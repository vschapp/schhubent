import { db } from '@/server/appdeploy-sdk';
import { AppDatabaseError, tenantTable } from '@/server/database-contracts';

type Row = Record<string, any>;
/** Reuse the existing SDK and partitions. No independent connection or authorization engine. */
export function tenantRepository(tenantId: string, base: string) {
  const table = tenantTable(base, tenantId);
  return {
    async get<T extends Row = Row>(ids: string[], schoolId?: string): Promise<(T | undefined)[]> {
      const rows = await db.get<T>(table, ids, { consistent: true });
      return rows.map((row, index) => row && row['id'] === ids[index] && row['tenantId'] === tenantId &&
        (schoolId === undefined || row['schoolId'] === schoolId) ? row : undefined);
    },
    async scan(maximum = 2000, pageLimit = 100): Promise<{ items: Row[]; truncated: boolean }> {
      const items: Row[] = [];
      let nextToken: string | undefined;
      let scanned = 0;
      do {
        const page = await db.list<Row>(table, { limit: Math.min(pageLimit, maximum - scanned), ...(nextToken ? { nextToken } : {}) });
        scanned += page.items.length;
        items.push(...page.items.filter((row: Row) => row?.['tenantId'] === tenantId));
        nextToken = page.nextToken;
      } while (nextToken && scanned < maximum);
      return { items, truncated: Boolean(nextToken) };
    },
    async complete(maximum = 10000) {
      const result = await this.scan(maximum, 1000);
      if (result.truncated) throw new AppDatabaseError('AppDatabaseReadIncomplete');
      return result.items;
    },
  };
}