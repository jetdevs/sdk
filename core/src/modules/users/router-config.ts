/**
 * User Router Configuration Factory
 *
 * Creates user router configuration for use with createRouterWithActor.
 * This factory pattern allows apps to inject their own dependencies while
 * reusing the core user management logic.
 *
 * @module @jetdevs/core/users
 */

import { and, ilike, isNull } from 'drizzle-orm';
import { z } from 'zod';
import type { IUserRepository } from './repository';
import { asOrgCallerReads } from './readable-user';
import { omitUserSecrets } from './user-output';
import { namesForeignOrg } from '../organizations/org-scope';
import { findRoleAssignmentRefusal } from '../rbac/assignable-role';
import type { LocalCredentialWriteGuard } from '../auth/local-credential-policy';
import {
  askCredentialOwner,
  CredentialOwnedElsewhereError,
  credentialRedirect,
  frozenCredentialMessage,
  selectCredentialOwnerResolver,
  type CredentialOwner,
  type ResolveCredentialOwner,
  type ResolveCredentialOwnerArgs,
} from '../auth/credential-owner';
import {
  announceCredentialWritten,
  type OnCredentialWritten,
} from '../auth/credential-written';
import {
  withCredentialWrite,
  type CredentialWriteGate,
} from '../auth/credential-write';
import {
    assignRoleSchema,
    changePasswordSchema,
    checkUsernameSchema,
    removeFromOrgSchema,
    removeRoleSchema,
    updateSessionPreferenceSchema,
    updateThemePreferenceSchema,
    userBulkDeleteSchema,
    userBulkUpdateSchema,
    userCreateSchema,
    userFiltersSchema,
    userUpdateSchema,
} from './schemas';

// =============================================================================
// TYPES
// =============================================================================

/**
 * Dependencies that must be provided by the consuming app
 */
export interface UserRouterDeps {
  /**
   * Repository class constructor - will be instantiated by createRouterWithActor
   */
  Repository: new (db: any) => IUserRepository;

  /**
   * Password hashing function (e.g., bcrypt.hash)
   */
  hashPassword: (password: string, rounds?: number) => Promise<string>;

  /**
   * Password comparison function (e.g., bcrypt.compare)
   */
  comparePassword: (password: string, hash: string) => Promise<boolean>;

  /**
   * Execute a function with privileged database access (bypasses RLS).
   * Required for operations like finding default roles across orgs.
   * Optional - if not provided, RLS-enabled db will be used.
   */
  withPrivilegedDb?: <T>(fn: (db: any) => Promise<T>) => Promise<T>;

  /**
   * Further columns of the app's users table that a caller who is not platform
   * staff may read of a person. Everything not named here or in
   * `readable-user.ts` stays inside. The last-seen fields need
   * `withPrivilegedDb` instead: without it nobody but platform staff and the
   * person reads them.
   */
  readableUserFields?: readonly string[];

  /**
   * Optional hook fired after a user is invited (created OR an existing user
   * re-invited into the org). Used by RPs to provision a canonical Yobo Connect
   * identity at invite time. Receives the resulting user, the target org id, and
   * the db handle. Errors should be swallowed by the implementer (non-fatal).
   */
  onUserInvited?: (args: { user: any; orgId: number | null; db: any }) => Promise<void>;

  /**
   * Optional resolver consulted before any procedure here writes a local
   * verifier — `invite` and `create` (a new user), `update` (a password on an
   * existing user) and `changePassword`. It answers WHERE the credential
   * lives; the SDK has no opinion of its own. Per kind:
   *
   * - `local`: write.
   * - `external`: `invite`/`create` throw `CredentialOwnedElsewhereError`
   *   (`code: 'OWNED_ELSEWHERE'`, carrying `accountUrl`); `update` and
   *   `changePassword` RETURN a `CredentialRedirect` (`{ redirect: accountUrl,
   *   ownedBy: 'external', … }`) without hashing or storing anything.
   * - `frozen`: `UserRouterError('FORBIDDEN', reason)`; nothing written.
   * - `none`: `invite`/`create` allocate; `update`/`changePassword` are
   *   `NOT_FOUND`.
   *
   * Absent, `canWriteLocalCredential` is adapted if given, else every
   * credential is local (today's behaviour).
   */
  resolveCredentialOwner?: ResolveCredentialOwner;

  /**
   * Legacy yes/no guard, kept for one minor. Ignored when
   * `resolveCredentialOwner` is given; otherwise adapted onto it with the same
   * outcomes as before: allow → write, refuse →
   * `UserRouterError('FORBIDDEN', reason)` and nothing written.
   */
  canWriteLocalCredential?: LocalCredentialWriteGuard;

  /**
   * Optional hook fired ONCE after a procedure here has successfully stored a
   * local verifier — `invite` and `create` when the input CARRIED a password
   * (`firstSet: true`), `update` with a password, and `changePassword`. It is
   * never fired on a refusal (`external` → redirect, `frozen` → FORBIDDEN,
   * `none` → NOT_FOUND), on a wrong current password, on an invite that only
   * added an existing user to an org, or on an invite/create with no password:
   * no verifier was written in any of those. None of these procedures runs in
   * a transaction, so it fires immediately after the write, on the same `db`
   * handle; errors propagate to the caller.
   *
   * p77: every one of those writes now runs inside `withCredentialWrite`'s
   * transaction, so the hook fires INSIDE it, on the transaction handle.
   */
  onCredentialWritten?: OnCredentialWritten;

  /**
   * p77 credential-write seam (D26). Asked AFTER the credential-owner
   * resolver and BEFORE any hash, by `invite` and `create` of a new user,
   * `update` with a password and `changePassword`. A throw refuses: nothing is
   * hashed or written, and a `CredentialWriteRefusedError` reaches tRPC as
   * `SERVICE_UNAVAILABLE`. Absent, every write is admitted (today's
   * behaviour). See `withCredentialWrite`.
   */
  credentialWriteGate?: CredentialWriteGate;
}

/**
 * Service context from createRouterWithActor
 * orgId can be null for system users accessing global data
 */
export interface UserServiceContext {
  db: any;
  orgId: number | null;
  userId: string;
}

/**
 * Handler context from createRouterWithActor
 */
export interface UserHandlerContext<TInput = any> {
  input: TInput;
  service: UserServiceContext;
  actor: any;
  db: any;
  repo: IUserRepository;
  ctx: any;
}

/**
 * Error class for user operations
 */
export class UserRouterError extends Error {
  constructor(
    public code: 'UNAUTHORIZED' | 'FORBIDDEN' | 'CONFLICT' | 'NOT_FOUND' | 'BAD_REQUEST',
    message: string
  ) {
    super(message);
    this.name = 'UserRouterError';
  }
}

/** Most users one org's user list is read for when checking a target. */
const ORG_USER_LIST_LIMIT = 5000;

/**
 * The users among `userIds` that the caller may NOT act on.
 *
 * The users table has no row security: a user id alone says nothing about
 * which org the user belongs to. A caller that is not a platform system user
 * may act on itself and on the users its own org's user list shows, read
 * through the same repository call the list uses, so an app that widens or
 * narrows its list (a hierarchy of orgs, invited members) widens or narrows
 * this check with it.
 *
 * A role assignment alone does not make a user a member: the caller can write
 * one itself. In the SDK repository the list is the org_members table.
 */
async function usersOutsideCallerOrg(
  { service, actor, repo, db }: Pick<UserHandlerContext, 'service' | 'actor' | 'repo' | 'db'>,
  userIds: number[],
): Promise<number[]> {
  if (actor?.isSystemUser === true) {
    return [];
  }
  const selfId = parseInt(service.userId);
  const others = [...new Set(userIds)].filter((id) => id !== selfId);
  if (others.length === 0) {
    return [];
  }
  const orgId = service.orgId;
  if (!orgId) {
    return others;
  }

  const listed = await repo.findAll(db, {
    limit: ORG_USER_LIST_LIMIT,
    offset: 0,
    filters: { orgId },
  });
  const inOrg = new Set(listed.map((u: any) => u.id));

  return others.filter((id) => !inOrg.has(id));
}

/**
 * Ask where the credential lives and refuse `frozen` in this module's error
 * shape. `external` and `none` are returned for the caller to route, since
 * the right answer differs per writer (throw, redirect, allocate, 404).
 */
async function ownerOrFrozen(
  resolveOwner: ResolveCredentialOwner,
  args: ResolveCredentialOwnerArgs,
): Promise<CredentialOwner> {
  const owner = await askCredentialOwner(resolveOwner, args);
  if (owner.kind === 'frozen') {
    throw new UserRouterError('FORBIDDEN', frozenCredentialMessage(owner));
  }
  return owner;
}

// =============================================================================
// ROUTER CONFIG FACTORY
// =============================================================================

/**
 * Create user router configuration for use with createRouterWithActor.
 *
 * This factory creates a configuration object that can be passed to
 * createRouterWithActor. It handles all common user management operations.
 *
 * @example
 * ```typescript
 * import { createUserRouterConfig } from '@jetdevs/core/users';
 * import { createRouterWithActor } from '@jetdevs/framework/router';
 * import { UserRepository } from '@/server/repos/user.repository';
 * import bcrypt from 'bcrypt';
 *
 * const userRouterConfig = createUserRouterConfig({
 *   Repository: UserRepository,
 *   hashPassword: (password) => bcrypt.hash(password, 10),
 *   comparePassword: bcrypt.compare,
 * });
 *
 * export const userRouter = createRouterWithActor(userRouterConfig);
 * ```
 */
export function createUserRouterConfig(deps: UserRouterDeps) {
  const resolveOwner = selectCredentialOwnerResolver(deps);

  return withSafeUserOutput(deps, {
    // -------------------------------------------------------------------------
    // GET ALL USERS WITH STATS (org-scoped)
    // -------------------------------------------------------------------------
    getAllWithStats: {
      type: 'query' as const,
      permission: 'user:read',
      input: userFiltersSchema,
      repository: deps.Repository,
      handler: async ({ input, service, actor, repo, db }: UserHandlerContext<z.infer<typeof userFiltersSchema>>) => {
        if (namesForeignOrg(input.orgId, actor)) {
          throw new UserRouterError('FORBIDDEN', 'Access denied to this organization');
        }

        const effectiveOrgId = input.orgId ?? (service.orgId ?? undefined);

        // With no org to filter by, the list would be every user.
        if (!effectiveOrgId && actor?.isSystemUser !== true) {
          throw new UserRouterError('BAD_REQUEST', 'Organization context required');
        }

        const users = await repo.findAll(db, {
          limit: input.limit,
          offset: input.offset,
          filters: {
            search: input.search,
            isActive: input.isActive,
            roleId: input.roleId,
            orgId: effectiveOrgId,
          },
        });

        const totalCount = await repo.count(db, {
          search: input.search,
          isActive: input.isActive,
          roleId: input.roleId,
          orgId: effectiveOrgId,
        });

        // Get roles for users
        const userIds = users.map(u => u.id);
        const rolesByUser = await repo.getUserRolesBatch(db, userIds, service.orgId ?? undefined);

        // Get membership statuses for the org (if org-scoped)
        const orgId = service.orgId;
        const statusMap = orgId
          ? await repo.getMembershipStatuses(db, userIds, orgId)
          : new Map<number, string>();

        const usersWithRoles = users.map(user => {
          // Filter to only active roles
          const allRoles = rolesByUser.get(user.id) || [];
          const activeRoles = allRoles.filter((r: any) => r.isActive !== false);

          return {
            ...user,
            roles: activeRoles,
            roleCount: activeRoles.length,
            orgCount: orgId ? 1 : undefined,
            lastLoginAt: (user as any).lastLoginAt ?? null,
            membershipStatus: orgId
              ? (statusMap.get(user.id) || 'active')
              : undefined,
          };
        });

        return {
          users: usersWithRoles,
          totalCount,
          hasMore: input.offset + input.limit < totalCount,
        };
      },
    },

    // -------------------------------------------------------------------------
    // GET ALL USERS (simple list)
    // -------------------------------------------------------------------------
    getAll: {
      type: 'query' as const,
      permission: 'user:read',
      repository: deps.Repository,
      handler: async ({ service, actor, repo, db }: UserHandlerContext) => {
        if (!service.orgId && actor?.isSystemUser !== true) {
          throw new UserRouterError('BAD_REQUEST', 'Organization context required');
        }

        return repo.findAll(db, {
          limit: 100,
          offset: 0,
          // Convert null to undefined for repository compatibility
          filters: { isActive: true, orgId: service.orgId ?? undefined },
        });
      },
    },

    // -------------------------------------------------------------------------
    // GET ALL USERS SYSTEM-WIDE (admin only)
    // -------------------------------------------------------------------------
    getAllUsersSystem: {
      type: 'query' as const,
      permission: 'admin:manage',
      crossOrg: true, // Required to see user roles across ALL organizations, not just current org
      input: userFiltersSchema,
      repository: deps.Repository,
      handler: async ({ input, service, repo, db }: UserHandlerContext<z.infer<typeof userFiltersSchema>>) => {
        const users = await repo.findAll(db, {
          limit: input.limit,
          offset: input.offset,
          filters: {
            search: input.search,
            isActive: input.isActive,
            roleId: input.roleId,
            orgId: input.orgId,
          },
        });

        const totalCount = await repo.count(db, {
          search: input.search,
          isActive: input.isActive,
          roleId: input.roleId,
          orgId: input.orgId,
        });

        // Get roles for users (no org filter for system-wide)
        const userIds = users.map(u => u.id);
        const rolesByUser = await repo.getUserRolesBatch(db, userIds);

        // Get effective membership statuses across all orgs
        const statusMap = await repo.getMembershipStatusesAllOrgs(db, userIds);

        const usersWithRoles = users.map(user => {
          // Filter to only active roles
          const allRoles = rolesByUser.get(user.id) || [];
          const activeRoles = allRoles.filter((r: any) => r.isActive !== false);

          return {
            ...user,
            roles: activeRoles,
            roleCount: activeRoles.length,
            membershipStatus: statusMap.get(user.id) || undefined,
          };
        });

        // Post-query filter by membership status
        let filteredUsers = usersWithRoles;

        if (input.membershipStatus) {
          // Explicit filter: show only users with this specific membership status
          filteredUsers = filteredUsers.filter(u => u.membershipStatus === input.membershipStatus);
        } else if (!input.includeRemoved) {
          // Default behavior: exclude only explicitly 'removed' users.
          // Users with no org_members records (membershipStatus undefined) are still shown
          // since they may be pre-existing users or system users without membership entries.
          filteredUsers = filteredUsers.filter(u => u.membershipStatus !== 'removed');
        }

        return {
          users: filteredUsers,
          totalCount,
          hasMore: input.offset + input.limit < totalCount,
        };
      },
    },

    // -------------------------------------------------------------------------
    // GET USER BY ID
    // -------------------------------------------------------------------------
    getById: {
      type: 'query' as const,
      permission: 'user:read',
      input: z.number(),
      repository: deps.Repository,
      handler: async ({ input, service, actor, repo, db }: UserHandlerContext<number>) => {
        // A user of another org reads as "not found", the same as a missing id.
        if ((await usersOutsideCallerOrg({ service, actor, repo, db }, [input])).length > 0) {
          throw new UserRouterError('NOT_FOUND', `User with ID ${input} not found`);
        }

        const user = await repo.findById(db, input);
        if (!user) {
          throw new UserRouterError('NOT_FOUND', `User with ID ${input} not found`);
        }

        // Convert null to undefined for repository compatibility
        const roles = await repo.getUserRoles(db, input, service.orgId ?? undefined);
        return { ...user, roles };
      },
    },

    // -------------------------------------------------------------------------
    // INVITE USER (create or add existing to org)
    // -------------------------------------------------------------------------
    invite: {
      permission: 'user:create',
      input: userCreateSchema,
      invalidates: ['users'],
      entityType: 'user',
      repository: deps.Repository,
      handler: async ({ input, service, actor, repo, db }: UserHandlerContext<z.infer<typeof userCreateSchema>>) => {
        if (namesForeignOrg(input.orgId, actor)) {
          throw new UserRouterError('FORBIDDEN', 'Access denied to this organization');
        }

        // The caller picks the role. An org-level caller may not hand out a
        // system role or a role that carries a platform permission.
        if (input.roleId) {
          const refusal = await findRoleAssignmentRefusal(db, actor, service.orgId, input.roleId);
          if (refusal) {
            throw new UserRouterError('FORBIDDEN', refusal);
          }
        }

        /**
         * Find the global "Standard User" role.
         *
         * The "Standard User" role is a GLOBAL role with org_id = NULL.
         * Uses privileged db connection to bypass RLS since global roles
         * have org_id = NULL and would be filtered out by RLS policies.
         *
         * NO fallback logic - returns undefined if not found.
         */
        const findDefaultRoleId = async (): Promise<number | undefined> => {
          try {
            // Import roles table lazily to avoid circular dependencies
            const { roles } = await import('../../db/schema');

            // Query for the global "Standard User" role (org_id IS NULL)
            const queryGlobalRole = async (queryDb: any) => {
              const [defaultRole] = await queryDb
                .select({ id: roles.id })
                .from(roles)
                .where(and(
                  ilike(roles.name, 'Standard User'),
                  isNull(roles.orgId)  // GLOBAL role - org_id IS NULL
                ))
                .limit(1);

              return defaultRole;
            };

            // MUST use privileged db to bypass RLS (global roles have org_id = NULL)
            if (!deps.withPrivilegedDb) {
              console.warn('withPrivilegedDb not provided - cannot look up global Standard User role');
              return undefined;
            }

            const defaultRole = await deps.withPrivilegedDb(queryGlobalRole);
            return defaultRole?.id;
          } catch (error) {
            console.error('Error finding global Standard User role:', error);
            return undefined;
          }
        };

        // Check if user with email already exists
        const existing = await repo.findByEmail(db, input.email);

        if (existing) {
          // User exists - add to org with role
          // Use provided roleId or find global "Standard User" role
          let roleIdToAssign = input.roleId;
          if (!roleIdToAssign) {
            roleIdToAssign = await findDefaultRoleId();
          }

          if (roleIdToAssign && service.orgId) {
            const hasRole = await repo.hasRoleInOrg(db, existing.id, roleIdToAssign, service.orgId);
            if (!hasRole) {
              await repo.assignRole(db, {
                userId: existing.id,
                roleId: roleIdToAssign,
                orgId: service.orgId,
                assignedBy: parseInt(service.userId),
              });
            }
          }
          await deps.onUserInvited?.({ user: existing, orgId: service.orgId ?? null, db });

          // The person was found by email and may belong to another org. The
          // caller gets back what it sent, not that person's stored record.
          if (actor?.isSystemUser === true) {
            return existing;
          }
          return { id: existing.id, email: existing.email } as typeof existing;
        }

        // Server-side closure: a new user is a new identity, and may carry a
        // local verifier. Ask WHERE it lives before allocating either;
        // `local` and `none` both allocate.
        const inviteOwner = await ownerOrFrozen(resolveOwner, {
          db,
          operation: 'invite',
          user: null,
          email: input.email,
        });
        if (inviteOwner.kind === 'external') {
          throw new CredentialOwnedElsewhereError(inviteOwner, 'invite');
        }

        // Derive name from firstName/lastName if not provided
        const derivedName = input.name ||
          [input.firstName, input.lastName].filter(Boolean).join(' ').trim() ||
          input.email.split('@')[0];  // Fallback to email username

        // Role - use provided roleId or find global "Standard User" role.
        // Resolved BEFORE the seam: it is a read, and the seam's clock runs.
        let roleIdToAssign = input.roleId;
        if (!roleIdToAssign) {
          roleIdToAssign = await findDefaultRoleId();
        }

        // p77 seam: allocating a user goes through the gate, and the hash,
        // the insert, the role and the announcement share one bounded tx.
        const newUser = await withCredentialWrite(deps, { operation: 'invite', db }, async (tx) => {
          const hashedPassword = input.password
            ? await deps.hashPassword(input.password, 10)
            : undefined;

          const created = await repo.create(tx, {
            name: derivedName,
            firstName: input.firstName,
            lastName: input.lastName,
            email: input.email,
            phone: input.phone,
            username: input.username,
            password: hashedPassword,
            isActive: input.isActive,
            currentOrgId: service.orgId,
          });

          if (roleIdToAssign && service.orgId) {
            await repo.assignRole(tx, {
              userId: created.id,
              roleId: roleIdToAssign,
              orgId: service.orgId,
              assignedBy: parseInt(service.userId),
            });
          }

          // Only an invite that CARRIED a password stored a verifier.
          if (hashedPassword) {
            await announceCredentialWritten(deps.onCredentialWritten, {
              db: tx,
              userId: created.id,
              operation: 'invite',
              actorUserId: parseInt(service.userId),
              firstSet: true,
              at: new Date(),
            });
          }
          return created;
        });

        await deps.onUserInvited?.({ user: newUser, orgId: service.orgId ?? null, db });

        return newUser;
      },
    },

    // -------------------------------------------------------------------------
    // CREATE USER (system-wide admin)
    // -------------------------------------------------------------------------
    create: {
      permission: 'admin:manage',
      crossOrg: true,
      input: userCreateSchema,
      invalidates: ['users'],
      entityType: 'user',
      repository: deps.Repository,
      handler: async ({ input, service, actor, repo, db }: UserHandlerContext<z.infer<typeof userCreateSchema>>) => {
        if (namesForeignOrg(input.orgId, actor)) {
          throw new UserRouterError('FORBIDDEN', 'Access denied to this organization');
        }

        if (input.roleId) {
          const refusal = await findRoleAssignmentRefusal(db, actor, input.orgId ?? service.orgId, input.roleId);
          if (refusal) {
            throw new UserRouterError('FORBIDDEN', refusal);
          }
        }

        // Check if user with email already exists
        const existing = await repo.findByEmail(db, input.email);
        if (existing) {
          throw new UserRouterError('CONFLICT', 'User with this email already exists');
        }

        // Server-side closure: same question as `invite`.
        const createOwner = await ownerOrFrozen(resolveOwner, {
          db,
          operation: 'create',
          user: null,
          email: input.email,
        });
        if (createOwner.kind === 'external') {
          throw new CredentialOwnedElsewhereError(createOwner, 'create');
        }

        // Derive name from firstName/lastName if not provided
        const derivedName = input.name ||
          [input.firstName, input.lastName].filter(Boolean).join(' ').trim() ||
          input.email.split('@')[0];  // Fallback to email username

        // p77 seam: gate, then hash + insert + announcement + role in one
        // bounded transaction.
        return withCredentialWrite(deps, { operation: 'create', db }, async (tx) => {
          const hashedPassword = input.password
            ? await deps.hashPassword(input.password, 10)
            : undefined;

          const newUser = await repo.create(tx, {
            name: derivedName,
            firstName: input.firstName,
            lastName: input.lastName,
            email: input.email,
            phone: input.phone,
            username: input.username,
            password: hashedPassword,
            isActive: input.isActive,
            currentOrgId: input.orgId,
          });

          // Only a create that CARRIED a password stored a verifier.
          if (hashedPassword) {
            await announceCredentialWritten(deps.onCredentialWritten, {
              db: tx,
              userId: newUser.id,
              operation: 'create',
              actorUserId: parseInt(service.userId),
              firstSet: true,
              at: new Date(),
            });
          }

          // Assign role if provided
          if (input.roleId && input.orgId) {
            await repo.assignRole(tx, {
              userId: newUser.id,
              roleId: input.roleId,
              orgId: input.orgId,
              assignedBy: parseInt(service.userId),
            });
          }

          return newUser;
        });
      },
    },

    // -------------------------------------------------------------------------
    // UPDATE USER
    // -------------------------------------------------------------------------
    update: {
      input: userUpdateSchema,
      crossOrg: true,
      invalidates: ['users'],
      entityType: 'user',
      repository: deps.Repository,
      handler: async ({ input, service, actor, repo, db }: UserHandlerContext<z.infer<typeof userUpdateSchema>>) => {
        // This route checks no permission in the router, so a user can edit
        // its own profile. Editing someone else needs `user:update`, and the
        // target must belong to the caller's org.
        if (actor?.isSystemUser !== true && input.id !== parseInt(service.userId)) {
          const permissions: string[] = actor?.permissions ?? [];
          if (!permissions.includes('user:update')) {
            throw new UserRouterError('FORBIDDEN', 'Permission required: user:update');
          }
          if ((await usersOutsideCallerOrg({ service, actor, repo, db }, [input.id])).length > 0) {
            throw new UserRouterError('NOT_FOUND', `User with ID ${input.id} not found`);
          }
        }

        // DEBUG: Log incoming input to trace password flow
        console.log('[SDK User Update] Input received:', JSON.stringify({
          id: input.id,
          hasPassword: !!input.password,
          passwordLength: input.password?.length,
          allKeys: Object.keys(input),
        }));

        const { id, password, ...updateData } = input;

        // DEBUG: Log after destructuring
        console.log('[SDK User Update] After destructuring:', JSON.stringify({
          hasPassword: !!password,
          passwordLength: password?.length,
          updateDataKeys: Object.keys(updateData),
        }));

        // Verify user exists
        const existing = await repo.findById(db, id);
        if (!existing) {
          throw new UserRouterError('NOT_FOUND', `User with ID ${id} not found`);
        }

        // Hash password if provided
        const finalUpdateData = { ...updateData } as typeof updateData & { password?: string };
        if (password) {
          // Server-side closure: an admin setting a password IS a local
          // verifier write. Ask WHERE the credential lives before hashing.
          const owner = await ownerOrFrozen(resolveOwner, {
            db,
            operation: 'update',
            user: existing,
            email: existing.email ?? null,
          });
          if (owner.kind === 'external') {
            // Not ours to set: nothing is hashed or stored, the caller is
            // told where the credential is managed.
            return credentialRedirect(owner);
          }
          if (owner.kind === 'none') {
            throw new UserRouterError('NOT_FOUND', `User with ID ${id} not found`);
          }

          // p77 seam: gate, then hash + write + announcement in one bounded tx.
          return withCredentialWrite(deps, { operation: 'update', db }, async (tx) => {
            finalUpdateData.password = await deps.hashPassword(password, 10);
            const updated = await repo.update(tx, id, finalUpdateData);
            await announceCredentialWritten(deps.onCredentialWritten, {
              db: tx,
              userId: id,
              operation: 'update',
              actorUserId: parseInt(service.userId),
              firstSet: !existing.password,
              at: new Date(),
            });
            return updated;
          });
        }

        // No password: not a credential write, so not through the seam.
        return repo.update(db, id, finalUpdateData);
      },
    },

    // -------------------------------------------------------------------------
    // DELETE USER (soft delete)
    // -------------------------------------------------------------------------
    delete: {
      permission: 'user:delete',
      input: z.number(),
      invalidates: ['users'],
      entityType: 'user',
      repository: deps.Repository,
      handler: async ({ input, service, actor, repo, db }: UserHandlerContext<number>) => {
        if ((await usersOutsideCallerOrg({ service, actor, repo, db }, [input])).length > 0) {
          throw new UserRouterError('NOT_FOUND', `User with ID ${input} not found`);
        }

        // Verify user exists
        const existing = await repo.findById(db, input);
        if (!existing) {
          throw new UserRouterError('NOT_FOUND', `User with ID ${input} not found`);
        }

        // Prevent self-deletion
        if (input === parseInt(service.userId)) {
          throw new UserRouterError('FORBIDDEN', 'Cannot delete your own account');
        }

        return repo.softDelete(db, input);
      },
    },

    // -------------------------------------------------------------------------
    // BULK UPDATE USERS
    // -------------------------------------------------------------------------
    bulkUpdate: {
      permission: 'user:update',
      input: userBulkUpdateSchema,
      invalidates: ['users'],
      entityType: 'user',
      repository: deps.Repository,
      handler: async ({ input, service, actor, repo, db }: UserHandlerContext<z.infer<typeof userBulkUpdateSchema>>) => {
        if (input.userIds.length === 0) {
          return { updated: 0 };
        }

        if ((await usersOutsideCallerOrg({ service, actor, repo, db }, input.userIds)).length > 0) {
          throw new UserRouterError('FORBIDDEN', 'Some users are not in this organization');
        }

        const updated = await repo.bulkUpdate(db, input.userIds, {
          isActive: input.isActive,
        });

        return { updated: updated.length };
      },
    },

    // -------------------------------------------------------------------------
    // BULK DELETE USERS
    // -------------------------------------------------------------------------
    bulkDelete: {
      permission: 'user:delete',
      input: userBulkDeleteSchema,
      invalidates: ['users'],
      entityType: 'user',
      repository: deps.Repository,
      handler: async ({ input, service, actor, repo, db }: UserHandlerContext<z.infer<typeof userBulkDeleteSchema>>) => {
        // Filter out self-deletion
        const userIds = input.userIds.filter(id => id !== parseInt(service.userId));

        if (userIds.length === 0) {
          return { deleted: 0 };
        }

        if ((await usersOutsideCallerOrg({ service, actor, repo, db }, userIds)).length > 0) {
          throw new UserRouterError('FORBIDDEN', 'Some users are not in this organization');
        }

        const deleted = await repo.bulkUpdate(db, userIds, { isActive: false });
        return { deleted: deleted.length };
      },
    },

    // -------------------------------------------------------------------------
    // UPDATE SESSION PREFERENCE
    // -------------------------------------------------------------------------
    updateSessionPreference: {
      input: updateSessionPreferenceSchema,
      invalidates: ['users'],
      entityType: 'user',
      repository: deps.Repository,
      handler: async ({ input, service, repo, db }: UserHandlerContext<z.infer<typeof updateSessionPreferenceSchema>>) => {
        const userId = parseInt(service.userId);
        return repo.updateSessionTimeout(db, userId, input.sessionTimeoutMinutes);
      },
    },

    // -------------------------------------------------------------------------
    // CHANGE PASSWORD
    // -------------------------------------------------------------------------
    changePassword: {
      input: changePasswordSchema,
      invalidates: ['users'],
      entityType: 'user',
      repository: deps.Repository,
      handler: async ({ input, service, repo, db }: UserHandlerContext<z.infer<typeof changePasswordSchema>>) => {
        const userId = parseInt(service.userId);
        const user = await repo.findById(db, userId);

        if (!user) {
          throw new UserRouterError('NOT_FOUND', 'User not found');
        }

        // Server-side closure: route BEFORE the compare, so a user whose
        // credential lives elsewhere learns nothing about a stale local hash.
        const owner = await ownerOrFrozen(resolveOwner, {
          db,
          operation: 'change-password',
          user,
          email: user.email ?? null,
        });
        if (owner.kind === 'external') {
          return { success: false as const, ...credentialRedirect(owner) };
        }
        if (owner.kind === 'none') {
          throw new UserRouterError('NOT_FOUND', 'User not found');
        }

        // Verify current password
        const isValid = user.password
          ? await deps.comparePassword(input.currentPassword, user.password)
          : false;

        if (!isValid) {
          throw new UserRouterError('UNAUTHORIZED', 'Current password is incorrect');
        }

        // p77 seam: gate, then hash + write + announcement in one bounded tx.
        await withCredentialWrite(deps, { operation: 'change-password', db }, async (tx) => {
          const hashedPassword = await deps.hashPassword(input.newPassword, 10);
          await repo.updatePassword(tx, userId, hashedPassword);

          // The compare above succeeded, so a verifier existed: never a first set.
          await announceCredentialWritten(deps.onCredentialWritten, {
            db: tx,
            userId,
            operation: 'change-password',
            actorUserId: userId,
            firstSet: false,
            at: new Date(),
          });
        });

        return { success: true };
      },
    },

    // -------------------------------------------------------------------------
    // GET CURRENT USER SETTINGS
    // -------------------------------------------------------------------------
    getCurrentUserSettings: {
      type: 'query' as const,
      repository: deps.Repository,
      handler: async ({ service, repo, db }: UserHandlerContext) => {
        const userId = parseInt(service.userId);
        const settings = await repo.getUserSettings(db, userId);

        if (!settings) {
          throw new UserRouterError('NOT_FOUND', 'User settings not found');
        }

        return settings;
      },
    },

    // -------------------------------------------------------------------------
    // UPDATE THEME PREFERENCE
    // -------------------------------------------------------------------------
    updateThemePreference: {
      input: updateThemePreferenceSchema,
      invalidates: ['users'],
      entityType: 'user',
      repository: deps.Repository,
      handler: async ({ input, service, repo, db }: UserHandlerContext<z.infer<typeof updateThemePreferenceSchema>>) => {
        const userId = parseInt(service.userId);
        return repo.updateThemePreference(db, userId, input.theme);
      },
    },

    // -------------------------------------------------------------------------
    // CHECK USERNAME AVAILABILITY
    // -------------------------------------------------------------------------
    checkUsername: {
      type: 'query' as const,
      input: checkUsernameSchema,
      repository: deps.Repository,
      handler: async ({ input, repo, db }: UserHandlerContext<z.infer<typeof checkUsernameSchema>>) => {
        const isAvailable = await repo.isUsernameAvailable(db, input.username, input.excludeUserId);

        if (isAvailable) {
          return { available: true, suggestions: [] };
        }

        const suggestions = await repo.generateUsernameSuggestions(db, input.username, 3);
        return { available: false, suggestions };
      },
    },

    // -------------------------------------------------------------------------
    // GET MY PERMISSIONS
    // -------------------------------------------------------------------------
    getMyPermissions: {
      type: 'query' as const,
      repository: deps.Repository,
      handler: async ({ service, repo, db }: UserHandlerContext) => {
        const userId = parseInt(service.userId);
        // Convert null to undefined for repository compatibility
        return repo.getUserPermissions(db, userId, service.orgId ?? undefined);
      },
    },

    // -------------------------------------------------------------------------
    // ASSIGN ROLE
    // -------------------------------------------------------------------------
    assignRole: {
      permission: 'admin:role_management',
      input: assignRoleSchema,
      invalidates: ['users', 'roles'],
      entityType: 'user_role',
      repository: deps.Repository,
      handler: async ({ input, service, actor, repo, db }: UserHandlerContext<z.infer<typeof assignRoleSchema>>) => {
        if (namesForeignOrg(input.orgId, actor)) {
          throw new UserRouterError('FORBIDDEN', 'Access denied to this organization');
        }

        const orgId = input.orgId || service.orgId;

        if (!orgId) {
          throw new UserRouterError('BAD_REQUEST', 'Organization context required for role assignment');
        }

        const refusal = await findRoleAssignmentRefusal(db, actor, orgId, input.roleId);
        if (refusal) {
          throw new UserRouterError('FORBIDDEN', refusal);
        }

        // Check if already has role
        const hasRole = await repo.hasRoleInOrg(db, input.userId, input.roleId, orgId);
        if (hasRole) {
          throw new UserRouterError('CONFLICT', 'User already has this role in this organization');
        }

        await repo.assignRole(db, {
          userId: input.userId,
          roleId: input.roleId,
          orgId,
          assignedBy: parseInt(service.userId),
        });

        return { success: true };
      },
    },

    // -------------------------------------------------------------------------
    // REMOVE ROLE
    // -------------------------------------------------------------------------
    removeRole: {
      permission: 'admin:role_management',
      input: removeRoleSchema,
      invalidates: ['users', 'roles'],
      entityType: 'user_role',
      repository: deps.Repository,
      handler: async ({ input, service, actor, repo, db }: UserHandlerContext<z.infer<typeof removeRoleSchema>>) => {
        if (namesForeignOrg(input.orgId, actor)) {
          throw new UserRouterError('FORBIDDEN', 'Access denied to this organization');
        }

        const orgId = input.orgId || service.orgId;

        if (!orgId) {
          throw new UserRouterError('BAD_REQUEST', 'Organization context required for role removal');
        }

        const removed = await repo.removeRole(db, input.userId, input.roleId, orgId);

        if (removed === 0) {
          throw new UserRouterError('NOT_FOUND', 'Role assignment not found');
        }

        return { success: true };
      },
    },

    // -------------------------------------------------------------------------
    // REMOVE FROM ORGANIZATION
    // -------------------------------------------------------------------------
    removeFromOrg: {
      permission: 'admin:role_management',
      input: removeFromOrgSchema,
      invalidates: ['users', 'roles'],
      entityType: 'user_role',
      repository: deps.Repository,
      handler: async ({ input, service, actor, repo, db }: UserHandlerContext<z.infer<typeof removeFromOrgSchema>>) => {
        if (namesForeignOrg(input.orgId, actor)) {
          throw new UserRouterError('FORBIDDEN', 'Access denied to this organization');
        }

        const orgId = input.orgId || service.orgId;

        if (!orgId) {
          throw new UserRouterError('BAD_REQUEST', 'Organization context required for user removal');
        }

        const removed = await repo.removeAllRolesInOrg(db, input.userId, orgId);
        return { removed };
      },
    },
  });
}

/**
 * Where a person stands in the answer of a procedure: the answer itself, a
 * list, or `users` of a page. "none": no other person in it. The type asks for
 * every procedure, so a new one says what it answers.
 */
type UserAnswer = 'person' | 'list' | 'page' | 'none';

const USER_ANSWERS = {
  getAllWithStats: 'page',
  getAllUsersSystem: 'page',
  getAll: 'list',
  getById: 'person',
  invite: 'person',
  create: 'person',
  update: 'person',
  delete: 'person',
  // Counts, yes or no.
  bulkUpdate: 'none', bulkDelete: 'none', assignRole: 'none', removeRole: 'none', removeFromOrg: 'none', checkUsername: 'none',
  // About the caller.
  getCurrentUserSettings: 'none', updateSessionPreference: 'none', updateThemePreference: 'none', changePassword: 'none',
  getMyPermissions: 'none',
} as const satisfies Record<string, UserAnswer>;

/**
 * Every procedure's result passes through `omitUserSecrets`: a users row must
 * never reach a client with its password verifier, whichever repository (SDK
 * or an app subclass) produced it. A person in it is then cut to what the
 * caller may read (`readable-user.ts`).
 */
function withSafeUserOutput<C extends Record<keyof typeof USER_ANSWERS, { handler: (...args: any[]) => any }>>(
  deps: Pick<UserRouterDeps, 'withPrivilegedDb' | 'readableUserFields'>,
  config: C & Record<Exclude<keyof C, keyof typeof USER_ANSWERS>, never>,
): C {
  for (const [name, procedure] of Object.entries(config) as Array<[keyof typeof USER_ANSWERS, C[keyof typeof USER_ANSWERS]]>) {
    const handler = procedure.handler;
    const answer: UserAnswer = USER_ANSWERS[name];
    if (!answer) throw new Error(`user router: say in USER_ANSWERS what ${name} answers about a person`);
    procedure.handler = (async (context: UserHandlerContext) => {
      const result: any = omitUserSecrets(await handler(context));
      const read = (rows: any[]) => asOrgCallerReads({
        actor: context.actor,
        userId: parseInt(context.service.userId),
        orgId: context.service.orgId,
        withPrivilegedDb: deps.withPrivilegedDb,
        fields: deps.readableUserFields,
      }, rows);

      if (answer === 'list') return read(result);
      if (answer === 'page') return { ...result, users: await read(result.users) };
      // `update` can answer with a redirect to where the credential lives.
      if (answer === 'person' && typeof result?.id === 'number') return (await read([result]))[0];
      return result;
    }) as typeof handler;
  }
  return config;
}

// =============================================================================
// SDK PRE-BUILT REPOSITORY
// =============================================================================

import {
    orgMembers,
    orgs,
    permissions,
    rolePermissions,
    roles,
    userRoles,
    users,
} from '../../db/schema';
import { createUserRepositoryClass } from './repository';

/**
 * SDK User Repository
 *
 * A repository class configured with the SDK's own schema tables,
 * including orgMembers for org-scoped user filtering.
 *
 * @example
 * ```typescript
 * import { SDKUserRepository } from '@jetdevs/core/users';
 *
 * // Create repository instance
 * const repo = new SDKUserRepository(db);
 * const user = await repo.findById(db, userId);
 * ```
 */
export const SDKUserRepository = createUserRepositoryClass({
  users,
  userRoles,
  roles,
  orgs,
  permissions,
  rolePermissions,
  orgMembers,
});

// =============================================================================
// PRE-BUILT ROUTER CONFIG
// =============================================================================

/**
 * Default password hasher - THROWS ERROR in production
 *
 * This function exists only to prevent runtime crashes when apps don't configure
 * password hashing. It will throw an error to force apps to provide proper bcrypt.
 *
 * @deprecated Always provide your own bcrypt implementation via createUserRouterConfig
 */
async function defaultHashPassword(password: string, _rounds?: number): Promise<string> {
  // SECURITY: Throw error to prevent weak password hashing
  // Apps MUST provide bcrypt implementation
  throw new Error(
    '[SECURITY ERROR] Password hashing not configured! ' +
    'You must provide hashPassword and comparePassword functions using bcrypt. ' +
    'Example: createUserRouterConfig({ hashPassword: (p) => bcrypt.hash(p, 10), comparePassword: bcrypt.compare })'
  );
}

/**
 * Default password comparator - THROWS ERROR in production
 *
 * @deprecated Always provide your own bcrypt implementation via createUserRouterConfig
 */
async function defaultComparePassword(password: string, hash: string): Promise<boolean> {
  // SECURITY: Throw error to prevent weak password comparison
  // Apps MUST provide bcrypt implementation
  throw new Error(
    '[SECURITY ERROR] Password comparison not configured! ' +
    'You must provide hashPassword and comparePassword functions using bcrypt. ' +
    'Example: createUserRouterConfig({ hashPassword: (p) => bcrypt.hash(p, 10), comparePassword: bcrypt.compare })'
  );
}

/**
 * Pre-built user router configuration
 *
 * @deprecated DO NOT USE IN PRODUCTION - This will throw an error when password
 * operations are attempted. Always use createUserRouterConfig with bcrypt.
 *
 * Uses the SDK's own UserRepository and schema but has NO password hashing
 * configured. Any password operation will throw a security error.
 *
 * @example
 * ```typescript
 * // REQUIRED: Production usage with bcrypt
 * import { createUserRouterConfig, SDKUserRepository } from '@jetdevs/core/users';
 * import { createRouterWithActor } from '@jetdevs/framework/router';
 * import bcrypt from 'bcrypt';
 *
 * const userRouterConfig = createUserRouterConfig({
 *   Repository: SDKUserRepository,
 *   hashPassword: (password) => bcrypt.hash(password, 10),
 *   comparePassword: bcrypt.compare,
 * });
 *
 * export const userRouter = createRouterWithActor(userRouterConfig);
 * ```
 */
export const userRouterConfig = createUserRouterConfig({
  Repository: SDKUserRepository,
  hashPassword: defaultHashPassword,
  comparePassword: defaultComparePassword,
});
