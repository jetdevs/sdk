/**
 * SECURITY (YMS-3553): two lists that did not ask who is asking.
 *
 * - getAssignableOrganizations gave every active organization (name, slug,
 *   description) to anybody with `user:assign_roles`, a right of every org
 *   Owner and Admin. The orgs table has no row security.
 * - getUserRolesAllOrgs gave the roles of ANY user id in every organization,
 *   with the whole organization row, to anybody with `user:read`.
 *
 * Real handlers on the real repository on a real local Postgres, as its owner,
 * so that no row security can hold a row back: the code alone must.
 */
import { getTableColumns } from 'drizzle-orm';
import { boolean, integer, pgTable, text, type PgTable } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/postgres-js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as schema from '../../db/schema';
import { orgs, roles, userRoles, users } from '../../db/schema';
import { openLocalTestDb } from '../auth/__test-support__/local-test-db';
import { createUserOrgService } from './service';
import { createUserOrgRepository } from './user-org.repository';
import { createUserOrgRouterConfig, userOrgRouterConfig } from './user-org.router-config';

const SHOP = 1;
const OTHER = 2;
const BRAND = 3; // below SHOP
const CLOSED = 4;
const CALLER = 10;
const OF_BOTH = 11;
const OF_OTHER = 12;

const handle = await openLocalTestDb();

/** One session (max: 1), so temporary tables hide any real ones and go away with it. */
async function temporary(name: string, table: PgTable, extra = '') {
  const columns = Object.values(getTableColumns(table)).map((c) => {
    const type = c.getSQLType();
    return `"${c.name}" ${type === 'serial' ? 'integer' : /^(uuid|text|integer|boolean|jsonb|varchar|timestamp|numeric)/.test(type) ? type : 'text'}`;
  });
  await handle!.client.unsafe(`CREATE TEMP TABLE "${name}" (${columns.join(', ')}${extra})`);
}

describe.skipIf(!handle)('organization lists are cut to the caller (YMS-3553)', () => {
  const db = handle ? drizzle(handle.client, { schema }) : (null as any);
  const { client } = handle ?? ({} as any);

  beforeAll(async () => {
    await temporary('orgs', orgs, ', "parent_org_id" integer');
    await temporary('users', users);
    await temporary('roles', roles);
    await temporary('user_roles', userRoles);
    await client`INSERT INTO orgs (id, name, slug, description, is_active, parent_org_id) VALUES
      (${SHOP}, 'Shop', 'shop', 'ours', true, NULL), (${OTHER}, 'Other', 'other', 'not ours', true, NULL),
      (${BRAND}, 'Brand', 'brand', 'below Shop', true, ${SHOP}), (${CLOSED}, 'Closed', 'closed', NULL, false, ${SHOP})`;
    await client`INSERT INTO roles (id, name, is_global_role, is_system_role, is_active) VALUES
      (5, 'Owner', true, false, true), (6, 'Super User', false, true, true)`;
    await client`INSERT INTO user_roles (id, user_id, org_id, role_id, is_active) VALUES
      (1, ${CALLER}, ${SHOP}, 5, true), (2, ${OF_BOTH}, ${SHOP}, 5, true), (3, ${OF_BOTH}, ${OTHER}, 5, true),
      (4, ${OF_OTHER}, ${OTHER}, 5, true), (5, ${OF_BOTH}, NULL, 6, true), (6, ${OF_BOTH}, ${BRAND}, 5, true),
      (7, ${CALLER}, ${OTHER}, 5, true)`;
  });
  afterAll(() => handle?.close());

  const merchant = { userId: CALLER, orgId: SHOP, isSystemUser: false };
  const staff = { ...merchant, isSystemUser: true };
  const ask = (name: string, input: unknown, actor: any, config: any = userOrgRouterConfig, service: any = { orgId: actor.orgId, userId: String(CALLER) }) =>
    config[name].handler({ input, actor, service, db, repo: new config[name].repository(db), ctx: {} });
  const names = (rows: any[]) => rows.map((r) => r.name);

  /** An app whose orgs table says which organization stands below which. */
  const appOrgs = pgTable('orgs', {
    id: integer('id'), name: text('name'), slug: text('slug'), description: text('description'),
    isActive: boolean('is_active'), parentOrgId: integer('parent_org_id'),
  });
  const withParent = createUserOrgRouterConfig({
    Repository: createUserOrgRepository({ tables: { userRoles, users, roles, orgs: appOrgs } }) as any,
  });

  it('getAssignableOrganizations: a merchant gets her own organization, not the list of all', async () => {
    expect(names(await ask('getAssignableOrganizations', undefined, merchant))).toEqual(['Shop']);
  });

  it('getAssignableOrganizations: and the active ones below hers, when the app has them', async () => {
    expect(names(await ask('getAssignableOrganizations', undefined, merchant, withParent))).toEqual(['Brand', 'Shop']);
    expect(names(await ask('getAssignableOrganizations', undefined, { ...merchant, orgId: BRAND }, withParent))).toEqual(['Brand']);
  });

  it('getUserRolesAllOrgs: a merchant gets the roles in her own organization, of the organization id and name', async () => {
    const rows = await ask('getUserRolesAllOrgs', { userId: OF_BOTH }, merchant);
    expect(rows.map((r: any) => r.orgId)).toEqual([SHOP]);
    expect(rows[0].org).toEqual({ id: SHOP, name: 'Shop' });
    expect(rows[0].role).toMatchObject({ id: 5, name: 'Owner', isGlobalRole: true });
  });

  it('getUserRolesAllOrgs: nothing for somebody of another organization, and of her own roles only those here', async () => {
    expect(await ask('getUserRolesAllOrgs', { userId: OF_OTHER }, merchant)).toEqual([]);
    expect(await ask('getUserRolesAllOrgs', { userId: 999 }, merchant)).toEqual([]);
    expect((await ask('getUserRolesAllOrgs', { userId: CALLER }, merchant)).map((r: any) => r.orgId)).toEqual([SHOP]);
  });

  it('getUserRolesAllOrgs: with the organizations below hers, when the app has them', async () => {
    const rows = await ask('getUserRolesAllOrgs', { userId: OF_BOTH }, merchant, withParent);
    expect(rows.map((r: any) => r.orgId).sort()).toEqual([SHOP, BRAND]);
  });

  it('platform staff see every organization and every role, as before', async () => {
    expect(names(await ask('getAssignableOrganizations', undefined, staff))).toEqual(['Brand', 'Other', 'Shop']);
    const rows = await ask('getUserRolesAllOrgs', { userId: OF_BOTH }, staff);
    expect(rows.map((r: any) => r.orgId).sort()).toEqual([SHOP, OTHER, BRAND, null]);
    expect(rows.find((r: any) => r.orgId === OTHER).org).toMatchObject({ id: OTHER, slug: 'other', description: 'not ours' });
  });

  it('without an organization a merchant is refused, not shown everything', async () => {
    const nowhere = { ...merchant, orgId: null };
    await expect(ask('getAssignableOrganizations', undefined, nowhere)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(ask('getUserRolesAllOrgs', { userId: OF_BOTH }, nowhere)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('the service cuts the same way', async () => {
    const service = new (createUserOrgService())();
    const as = (actor: object) => ({ db, orgId: SHOP, actor: { userId: String(CALLER), ...actor } });
    expect(names(await service.getAssignableOrganizations(as({})))).toEqual(['Shop']);
    expect((await service.getUserRolesAllOrgs(OF_BOTH, as({}))).map((r) => r.orgName)).toEqual(['Shop']);
    expect(await service.getAssignableOrganizations(as({ isSystemUser: true }))).toHaveLength(3);
    expect(await service.getUserRolesAllOrgs(OF_BOTH, as({ isSystemUser: true }))).toHaveLength(4);
  });
});
