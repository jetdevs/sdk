/**
 * Test support: a table for one session. It hides a real one of the same name
 * and goes away with the connection (`openLocalTestDb` keeps one).
 */
import type postgres from 'postgres';
import { getTableColumns } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';

/** Columns and types of the Drizzle table; no constraints, enums as text. */
export async function temporaryTable(client: postgres.Sql, name: string, table: PgTable, extra = ''): Promise<void> {
  const columns = Object.values(getTableColumns(table)).map((column) => {
    const type = column.getSQLType();
    const known = /^(uuid|text|integer|boolean|jsonb|varchar|timestamp|numeric)/.test(type);
    return `"${column.name}" ${type === 'serial' ? 'integer' : known ? type : 'text'}`;
  });
  await client.unsafe(`CREATE TEMP TABLE "${name}" (${columns.join(', ')}${extra})`);
}
