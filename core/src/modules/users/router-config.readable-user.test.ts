/**
 * SECURITY (YMS-3553, CAD-1226): what an org Owner or Admin reads about a person.
 *
 * Every user procedure that answers with a person gave the whole users row but
 * the password: how they sign in (Connect subject and issuer, credential
 * authority, sign-in method) and the organization they work in now, which can
 * be another one. Shape of cadra-web's administrator-reads.ts.
 *
 * Real handlers on the real repositories on a real local Postgres.
 */
import { drizzle } from 'drizzle-orm/postgres-js';
import { pgTable, serial, text, timestamp, integer, boolean, uuid } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as schema from '../../db/schema';
import { orgMembers, orgs, permissions, rolePermissions, roles, userRoles } from '../../db/schema';
import { openLocalTestDb } from '../auth/__test-support__/local-test-db';
import { temporaryTable } from '../auth/__test-support__/temporary-table';
import { createUserOrgRepository } from '../user-org/user-org.repository';
import { createUserOrgRouterConfig } from '../user-org/user-org.router-config';
import { createUserRepositoryClass } from './repository';
import { createUserRouterConfig } from './router-config';

const HERE = 1;
const ELSEWHERE = 77;
const ADMIN = 10;
const OF_TWO = 11;
const OF_HERE = 12;
const WHEN = '2026-03-04T05:06:07.000Z';
/** Whatever says how they sign in, when they did, or where else they are. */
const HIDDEN = /sub-|issuer\.example|credential|connect|wizard|2026-03-04|77|colour/i;
const READABLE = [
  'id', 'uuid', 'name', 'firstName', 'lastName', 'email', 'phone', 'username', 'avatar', 'isActive', 'createdAt',
  'roles', 'roleCount', 'orgCount', 'membershipStatus',
];

/** An app's users table: core's columns that matter here, and two of its own. */
const appUsers = pgTable('users', {
  id: serial('id'), uuid: uuid('uuid'), email: text('email'), name: text('name'), firstName: text('first_name'), lastName: text('last_name'),
  username: text('username'), phone: text('phone'), avatar: text('avatar'), password: text('password'), isActive: boolean('is_active'),
  connectSub: text('connect_sub'), connectIssuer: text('connect_issuer'), credentialAuthority: text('credential_authority'),
  primaryAuthMethod: text('primary_auth_method'), currentOrgId: integer('current_org_id'), wizardData: text('wizard_data'),
  createdAt: timestamp('created_at', { withTimezone: true }), updatedAt: timestamp('updated_at', { withTimezone: true }),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }), colour: text('colour'),
});

const handle = await openLocalTestDb();

describe.skipIf(!handle)('what an organization reads about a person (YMS-3553)', () => {
  const { client } = handle ?? ({} as any);
  const db = handle ? drizzle(client, { schema }) : (null as any);
  const tables = { userRoles, users: appUsers, roles, orgs };
  const deps = {
    Repository: createUserRepositoryClass({ ...tables, permissions, rolePermissions, orgMembers } as any) as any,
    hashPassword: async (p: string) => p,
    comparePassword: async () => true,
  };
  const withPrivilegedDb = async (fn: (db: any) => Promise<any>) => fn(db);
  const user: any = createUserRouterConfig({ ...deps, withPrivilegedDb });
  const orgRepository = { Repository: createUserOrgRepository({ tables }) as any };
  const userOrg: any = createUserOrgRouterConfig({ ...orgRepository, getPrivilegedDb: () => db });

  const admin = { userId: ADMIN, orgId: HERE, isSystemUser: false, permissions: ['user:read', 'user:update', 'user:delete'] };
  const staff = { ...admin, isSystemUser: true };
  const ask = (config: any, name: string, input: unknown, actor: any = admin) =>
    config[name].handler({ input, actor, service: { db, orgId: actor.orgId, userId: String(actor.userId) }, db, repo: new config[name].repository(db), ctx: {} });
  const PAGE = { limit: 100, offset: 0 };
  const people = (answer: any): any[] => (Array.isArray(answer) ? answer : Array.isArray(answer?.users) ? answer.users : [answer]);
  const about = (answer: any, id: number) => people(answer).filter((person) => person.id === id)[0];

  /** The calls an administrator can make that answer with a person. */
  const READS: Array<[string, (id: number, actor?: any) => Promise<any>]> = [
    ['getAllWithStats', (_id, actor) => ask(user, 'getAllWithStats', PAGE, actor)],
    ['getAll', (_id, actor) => ask(user, 'getAll', undefined, actor)],
    ['getById', (id, actor) => ask(user, 'getById', id, actor)],
    ['update', (id, actor) => ask(user, 'update', { id, name: `Person ${id}` }, actor)],
    ['invite of somebody on the list', (id) => ask(user, 'invite', { email: `p${id}@example.test` })],
  ];

  beforeAll(async () => {
    await temporaryTable(client, 'users', appUsers);
    await temporaryTable(client, 'orgs', orgs);
    await temporaryTable(client, 'roles', roles);
    await temporaryTable(client, 'user_roles', userRoles);
    await temporaryTable(client, 'org_members', orgMembers);
    await client`INSERT INTO orgs (id, name, is_active) VALUES (${HERE}, 'Here', true), (${ELSEWHERE}, 'Elsewhere', true)`;
    await client`INSERT INTO roles (id, name, is_global_role, is_system_role, is_active) VALUES (5, 'Member', true, false, true)`;
    for (const [id, now] of [[ADMIN, HERE], [OF_TWO, ELSEWHERE], [OF_HERE, HERE]]) {
      await client`INSERT INTO users (id, email, name, is_active, connect_sub, connect_issuer, credential_authority, primary_auth_method, current_org_id, wizard_data, created_at, last_seen_at, colour)
        VALUES (${id!}, ${`p${id}@example.test`}, ${`Person ${id}`}, true, ${`sub-${id}`}, 'https://issuer.example', 'connect', 'email', ${now!}, 'wizard', '2025-01-01', ${WHEN}, 'colour')`;
      await client`INSERT INTO user_roles (id, user_id, org_id, role_id, is_active) VALUES (${id!}, ${id!}, ${HERE}, 5, true)`;
      await client`INSERT INTO org_members (id, user_id, org_id, status) VALUES (${id!}, ${id!}, ${HERE}, 'active')`;
    }
    await client`INSERT INTO org_members (id, user_id, org_id, status) VALUES (99, ${OF_TWO}, ${ELSEWHERE}, 'invited')`;
  });
  afterAll(() => handle?.close());

  it.each(READS)('%s: nothing of the sign-in or the other organization of a person of two', async (_name, call) => {
    const person = about(await call(OF_TWO), OF_TWO);
    expect(person.email).toBe(`p${OF_TWO}@example.test`);
    expect(Object.keys(person).filter((key) => !READABLE.includes(key))).toEqual([]);
    expect(JSON.stringify(person)).not.toMatch(HIDDEN);
  });

  it('getUsersByRole: the last sign-in of a person of two is not told, of one of hers it is', async () => {
    const holders = await ask(userOrg, 'getUsersByRole', { roleId: 5 });
    expect(about(holders, OF_TWO)).toMatchObject({ email: `p${OF_TWO}@example.test`, orgId: HERE, lastSeenAt: null });
    expect(about(holders, OF_HERE).lastSeenAt.toISOString()).toBe(WHEN);
  });

  it('a person of this organization alone: the last sign-in as before, nothing of how they sign in', async () => {
    for (const name of ['getAllWithStats', 'getById']) {
      const person = about(await ask(user, name, name === 'getById' ? OF_HERE : PAGE), OF_HERE);
      expect(person.lastSeenAt.toISOString()).toBe(WHEN);
      expect(JSON.stringify(person)).not.toMatch(/sub-|issuer\.example|credential|connect|colour/i);
    }
  });

  it('without a database that sees every organization only she herself reads her last sign-in', async () => {
    const closed: any = createUserRouterConfig(deps);
    const answer = await ask(closed, 'getAllWithStats', PAGE);
    expect(people(answer).filter((p) => 'lastSeenAt' in p).map((p) => p.id)).toEqual([ADMIN]);
    const holders = await ask(createUserOrgRouterConfig(orgRepository), 'getUsersByRole', { roleId: 5 });
    expect(holders.filter((h: any) => h.lastSeenAt).map((h: any) => h.id)).toEqual([ADMIN]);
  });

  it('an app names the columns of its own that an organization may read', async () => {
    const app: any = createUserRouterConfig({ ...deps, readableUserFields: ['colour'] });
    expect(await ask(app, 'getById', OF_TWO)).toMatchObject({ colour: 'colour' });
  });

  it.each(READS.slice(0, 4))('%s: platform staff read a person as before', async (_name, call) => {
    expect(about(await call(OF_TWO, staff), OF_TWO)).toMatchObject({ connectSub: `sub-${OF_TWO}`, currentOrgId: ELSEWHERE, colour: 'colour' });
  });

  it('update keeps the answer that says where the credential lives', async () => {
    const elsewhere: any = createUserRouterConfig({
      ...deps,
      resolveCredentialOwner: async () => ({ kind: 'external', accountUrl: 'https://account.example', issuer: 'i', providerId: 'p', resetUrl: 'r' }) as any,
    });
    expect(await ask(elsewhere, 'update', { id: ADMIN, password: 'x'.repeat(12) })).toMatchObject({ redirect: 'https://account.example', ownedBy: 'external' });
  });
});
