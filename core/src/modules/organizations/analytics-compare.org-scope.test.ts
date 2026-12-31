/**
 * org.getAnalytics `compareWithOrgs` — a caller reads only its own org.
 *
 * The handler checked `input.orgId` but passed `compareWithOrgs` straight to
 * the repository, which selects `orgs` (no row rules: isolation 'public') left
 * joined to `user_roles` for every id named. A member of org A naming org B got
 * B's name, active flag and user and role counts. Only a platform system user
 * may name an org other than its own.
 *
 * Unit tests over the router and the service, plus one test on a REAL local
 * Postgres (self-skips without one; `openLocalTestDb` refuses any host but
 * localhost) that runs the real repository under the real handler.
 */
import { randomBytes } from 'node:crypto';

import { getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { openLocalTestDb, type LocalTestDb } from '../auth/__test-support__/local-test-db';
import { orgAuditLogs, orgSettings } from '../../db/schema/organizations';
import { orgs, users } from '../../db/schema/orgs';
import { roles, userRoles } from '../../db/schema/rbac';
import { createOrgRepositoryClass } from './repository';
import { createOrgRouterConfig } from './router-config';
import { createOrgServiceClass } from './service';

const OWN_ORG = 1;
const FOREIGN_ORG = 2;

function actorOf(extra: Record<string, unknown> = {}) {
  return { userId: 7, orgId: OWN_ORG, isSystemUser: false, ...extra };
}

function routerCtx(repo: any, input: any, actor: Record<string, unknown>) {
  return {
    input,
    service: { db: {}, orgId: OWN_ORG, userId: '7' },
    actor,
    db: {},
    repo,
    ctx: {},
  } as any;
}

describe('org.getAnalytics compareWithOrgs — router', () => {
  function build() {
    const getAnalytics = vi.fn(async () => ({ ok: true }));
    class Repo {
      constructor(public db: any) {}
      getAnalytics = getAnalytics;
    }
    const cfg: any = createOrgRouterConfig({ Repository: Repo as any, withPrivilegedDb: vi.fn() } as any);
    return { cfg, getAnalytics, repo: new Repo({}) };
  }

  it('refuses a foreign org in compareWithOrgs for a caller that is not a system user', async () => {
    const { cfg, getAnalytics, repo } = build();
    await expect(
      cfg.getAnalytics.handler(routerCtx(repo, { orgId: OWN_ORG, compareWithOrgs: [FOREIGN_ORG] }, actorOf())),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(getAnalytics).not.toHaveBeenCalled();
  });

  it('refuses when one foreign org hides among own ones', async () => {
    const { cfg, getAnalytics, repo } = build();
    await expect(
      cfg.getAnalytics.handler(
        routerCtx(repo, { orgId: OWN_ORG, compareWithOrgs: [OWN_ORG, FOREIGN_ORG, OWN_ORG] }, actorOf()),
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(getAnalytics).not.toHaveBeenCalled();
  });

  it('judges by the custom-domain org (effectiveOrgId) over the session org', async () => {
    const { cfg, getAnalytics, repo } = build();
    await expect(
      cfg.getAnalytics.handler(
        routerCtx(repo, { orgId: FOREIGN_ORG, compareWithOrgs: [OWN_ORG] }, actorOf({ effectiveOrgId: FOREIGN_ORG })),
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(getAnalytics).not.toHaveBeenCalled();
  });

  it('still serves the own org with no or own-only compareWithOrgs', async () => {
    const { cfg, getAnalytics, repo } = build();
    await cfg.getAnalytics.handler(routerCtx(repo, { orgId: OWN_ORG }, actorOf()));
    await cfg.getAnalytics.handler(routerCtx(repo, { orgId: OWN_ORG, compareWithOrgs: [] }, actorOf()));
    await cfg.getAnalytics.handler(routerCtx(repo, { orgId: OWN_ORG, compareWithOrgs: [OWN_ORG] }, actorOf()));
    expect(getAnalytics).toHaveBeenCalledTimes(3);
  });

  it('still lets a platform system user compare other orgs', async () => {
    const { cfg, getAnalytics, repo } = build();
    await cfg.getAnalytics.handler(
      routerCtx(repo, { orgId: OWN_ORG, compareWithOrgs: [FOREIGN_ORG] }, actorOf({ isSystemUser: true })),
    );
    expect(getAnalytics).toHaveBeenCalledWith({}, OWN_ORG, undefined, undefined, [FOREIGN_ORG]);
  });
});

describe('org.getAnalytics compareWithOrgs — service', () => {
  function build() {
    const getAnalytics = vi.fn(async () => ({ ok: true }));
    class Repo {
      constructor(public db: any) {}
      getAnalytics = getAnalytics;
    }
    const Service = createOrgServiceClass(Repo as any);
    return { svc: new (Service as any)({}), getAnalytics };
  }

  it('refuses a foreign org in compareWithOrgs for a caller that is not a system user', async () => {
    const { svc, getAnalytics } = build();
    await expect(
      svc.getAnalytics(
        { orgId: OWN_ORG, compareWithOrgs: [FOREIGN_ORG] },
        { db: {}, orgId: OWN_ORG, actor: actorOf() },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(getAnalytics).not.toHaveBeenCalled();
  });

  it('still lets a platform system user compare other orgs', async () => {
    const { svc, getAnalytics } = build();
    await svc.getAnalytics(
      { orgId: OWN_ORG, compareWithOrgs: [FOREIGN_ORG] },
      { db: {}, orgId: OWN_ORG, actor: actorOf({ isSystemUser: true }) },
    );
    expect(getAnalytics).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// REAL local Postgres: the real repository under the real handler.
// ---------------------------------------------------------------------------

/** Columns of the real core tables, without constraints: enough for the reads. */
function ddlOf(table: PgTable): string {
  const cfg = getTableConfig(table);
  const cols = cfg.columns.map((c) => {
    const type = c.columnType === 'PgEnumColumn' ? 'text' : c.getSQLType();
    return `"${c.name}" ${type}${c.primary ? ' primary key' : ''}`;
  });
  return `create table "${cfg.name}" (${cols.join(', ')});`;
}

const admin = await openLocalTestDb();
const SCHEMA = `core_org_cmp_${randomBytes(4).toString('hex')}`;

describe.skipIf(!admin)('org.getAnalytics compareWithOrgs — real local Postgres', () => {
  let h: LocalTestDb;
  const Repo = createOrgRepositoryClass({ orgs, users, userRoles, roles, orgAuditLogs, orgSettings } as any);

  beforeAll(async () => {
    await admin!.client.unsafe(`create schema ${SCHEMA}`);
    h = (await openLocalTestDb({ searchPath: SCHEMA }))!;
    const ddl = [orgs, users, roles, userRoles, orgAuditLogs, orgSettings].map(ddlOf).join('\n');
    await h.client.unsafe(ddl).simple();
    await h.client
      .unsafe(
        `insert into orgs (id, name, is_active) values (${OWN_ORG}, 'Org A', true), (${FOREIGN_ORG}, 'Org B Secret', true);
         insert into user_roles (user_id, role_id, org_id, created_at) values
           (7, 1, ${OWN_ORG}, now()),
           (20, 2, ${FOREIGN_ORG}, now()), (21, 2, ${FOREIGN_ORG}, now()), (22, 3, ${FOREIGN_ORG}, now());`,
      )
      .simple();
  });

  afterAll(async () => {
    await h?.close();
    await admin!.client.unsafe(`drop schema if exists ${SCHEMA} cascade`);
    await admin!.close();
  });

  it('a member of org A naming org B gets refused, and B is never read', async () => {
    const cfg: any = createOrgRouterConfig({ Repository: Repo as any, withPrivilegedDb: vi.fn() } as any);
    const repo = new (Repo as any)(h.db);
    h.queries.length = 0;
    const outcome = await cfg.getAnalytics
      .handler({ ...routerCtx(repo, { orgId: OWN_ORG, compareWithOrgs: [FOREIGN_ORG] }, actorOf()), db: h.db })
      .then((r: any) => ({ returned: r.comparison }))
      .catch((e: any) => ({ refused: e.code }));
    expect(outcome).toEqual({ refused: 'FORBIDDEN' });
    expect(h.queries).toEqual([]);
  });

  it('a platform system user still gets the comparison row of org B', async () => {
    const cfg: any = createOrgRouterConfig({ Repository: Repo as any, withPrivilegedDb: vi.fn() } as any);
    const repo = new (Repo as any)(h.db);
    const r = await cfg.getAnalytics.handler({
      ...routerCtx(repo, { orgId: OWN_ORG, compareWithOrgs: [FOREIGN_ORG] }, actorOf({ isSystemUser: true })),
      db: h.db,
    });
    expect(r.comparison).toContainEqual(
      expect.objectContaining({ orgId: FOREIGN_ORG, orgName: 'Org B Secret', userCount: 3, roleCount: 2 }),
    );
  });
});
