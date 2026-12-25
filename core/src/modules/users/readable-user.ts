/**
 * What a caller who is not platform staff reads about a person.
 *
 * A users row also says how the person signs in (Connect subject and issuer,
 * credential authority and version, sign-in method) and where else they are
 * (current organization). None of that is the organization's, so a key leaves
 * the server only when it is named here, and a column added later stays
 * inside. Platform staff read the rows as before.
 *
 * An app that replaces a user procedure and returns a person must pass it
 * through `asOrgCallerReads` too, naming its own fields in `fields`.
 *
 * @module @jetdevs/core/users
 */

import { and, eq, inArray, isNotNull, ne } from 'drizzle-orm';
import { orgMembers, userRoles } from '../../db/schema';
import { isPlatformStaff } from '../rbac/assignable-role';

const READABLE_USER_KEYS = [
  'id', 'uuid', 'name', 'firstName', 'lastName', 'email', 'phone', 'username', 'avatar', 'isActive', 'createdAt',
  // Their place in the caller's organization, computed by the router.
  'roles', 'roleCount', 'orgCount', 'membershipStatus',
] as const;

/**
 * These are about every organization the person is in. They are read only when
 * that is the caller's organization alone, or by the person.
 */
export const LAST_SEEN_KEYS = ['lastLoginAt', 'lastSeenAt'] as const;

export interface OrgCaller {
  actor: { isSystemUser?: boolean } | null | undefined;
  userId: number;
  orgId: number | null | undefined;
  /**
   * A database that sees every organization. Without it nobody can be shown to
   * be in the caller's organization alone, and the last-seen fields stay out.
   */
  withPrivilegedDb?: <T>(fn: (db: any) => Promise<T>) => Promise<T>;
  /** Further columns of the app's users table that an organization may read. */
  fields?: readonly string[];
}

/** The ids of `userIds` whose last sign-in the caller may read. */
export async function readersOfLastSeen(caller: OrgCaller, userIds: number[]): Promise<Set<number>> {
  const allowed = new Set(userIds.filter((id) => id === caller.userId));
  const others = [...new Set(userIds)].filter((id) => id !== caller.userId);
  const { orgId, withPrivilegedDb } = caller;
  if (!orgId || !withPrivilegedDb || others.length === 0) {
    return allowed;
  }
  const elsewhere = await withPrivilegedDb(async (db) => [
    ...(await db
      .select({ userId: orgMembers.userId })
      .from(orgMembers)
      .where(and(inArray(orgMembers.userId, others), ne(orgMembers.orgId, orgId), ne(orgMembers.status, 'removed')))),
    ...(await db
      .select({ userId: userRoles.userId })
      .from(userRoles)
      .where(and(
        inArray(userRoles.userId, others),
        isNotNull(userRoles.orgId),
        ne(userRoles.orgId, orgId),
        eq(userRoles.isActive, true),
      ))),
  ]);
  const shared = new Set(elsewhere.map((row: { userId: number }) => row.userId));
  others.forEach((id) => shared.has(id) || allowed.add(id));
  return allowed;
}

/** `rows` as the caller may read them. */
export async function asOrgCallerReads<T extends { id: number }>(caller: OrgCaller, rows: T[]): Promise<T[]> {
  if (isPlatformStaff(caller.actor)) {
    return rows;
  }
  const keys = new Set<string>([...READABLE_USER_KEYS, ...(caller.fields ?? [])]);
  const seen = rows.filter((row) => LAST_SEEN_KEYS.some((key) => key in row));
  const lastSeen = await readersOfLastSeen(caller, seen.map((row) => row.id));

  return rows.map((row) =>
    Object.fromEntries(
      Object.entries(row).filter(([key]) =>
        keys.has(key) || ((LAST_SEEN_KEYS as readonly string[]).includes(key) && lastSeen.has(row.id))),
    ) as T);
}
