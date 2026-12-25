/**
 * User Organization Router Configuration
 *
 * This provides a router configuration factory that can be used
 * with createRouterWithActor from @jetdevs/framework/router.
 *
 * The configuration defines all the procedures for user-organization
 * relationship management while allowing apps to inject their own
 * repository implementation.
 *
 * @module @jetdevs/core/user-org
 *
 * @example
 * ```typescript
 * // Option 1: Factory pattern with custom repository (full control)
 * import { createUserOrgRouterConfig, createUserOrgRepository } from '@jetdevs/core/user-org';
 * import { createRouterWithActor } from '@jetdevs/framework/router';
 * import { TRPCError } from '@trpc/server';
 * import * as schema from '@/db/schema';
 *
 * const UserOrgRepository = createUserOrgRepository({
 *   tables: { userRoles: schema.userRoles, users: schema.users, roles: schema.roles, orgs: schema.orgs },
 * });
 *
 * export const userOrgRouter = createRouterWithActor(
 *   createUserOrgRouterConfig({ Repository: UserOrgRepository, TRPCError })
 * );
 *
 * // Option 2: Pre-built router config (zero boilerplate) - uses SDK schema
 * import { userOrgRouterConfig } from '@jetdevs/core/user-org';
 * import { createRouterWithActor } from '@jetdevs/framework/router';
 *
 * export const userOrgRouter = createRouterWithActor(userOrgRouterConfig);
 * ```
 */

import { orgs, roles, userRoles, users } from '../../db/schema';
import type { HandlerContext } from '../../trpc/routers/types';
import {
    assignRoleSchema,
    getAvailableRolesSchema,
    getAvailableServiceRolesSchema,
    getUserRolesAllOrgsSchema,
    getUsersByRoleSchema,
    removeRoleSchema,
    switchOrgSchema,
    validateOrgAccessSchema,
} from './schemas';
import { createUserOrgRepository } from './user-org.repository';
import { namesForeignOrg } from '../organizations/org-scope';
import { readersOfLastSeen } from '../users/readable-user';
import { findRoleAssignmentRefusal, isPlatformStaff, loadRoleAssignability } from '../rbac/assignable-role';

/**
 * TRPCError-like constructor interface
 */
export interface TRPCErrorConstructor {
  new (opts: { code: string; message: string }): Error;
}

// =============================================================================
// DEFAULT TRPC ERROR
// =============================================================================

/**
 * Simple error class for when TRPCError is not provided
 */
class DefaultTRPCError extends Error {
  code: string;
  constructor(opts: { code: string; message: string }) {
    super(opts.message);
    this.name = 'TRPCError';
    this.code = opts.code;
  }
}

// =============================================================================
// ROUTER CONFIG FACTORY
// =============================================================================

/**
 * Context required for user-org router operations
 */
export interface UserOrgRouterContext {
  session?: {
    user?: {
      currentOrgId?: number;
      id?: string | number;
    };
  };
}

/**
 * Service/Actor context for user-org operations
 */
export interface UserOrgServiceContext {
  userId: string;
  orgId?: number;
}

/**
 * Factory dependencies for createUserOrgRouterConfig
 */
export interface UserOrgRouterFactoryDeps {
  /** Repository class to instantiate (required) */
  Repository: new (db: any) => any;
  /** TRPCError class for throwing typed errors (optional - uses default if not provided) */
  TRPCError?: TRPCErrorConstructor;
  /**
   * Get privileged database client that bypasses RLS.
   * Required for getUserOrganizations to work for non-superusers,
   * since the crossOrg flag only bypasses RLS for system users.
   */
  getPrivilegedDb?: () => any;
}

/**
 * Creates a router configuration for user-org operations.
 *
 * This configuration can be passed to createRouterWithActor from the framework.
 *
 * @example
 * ```ts
 * import { createRouterWithActor } from '@jetdevs/framework/router';
 * import { createUserOrgRouterConfig, createUserOrgRepository } from '@jetdevs/core/user-org';
 * import { TRPCError } from '@trpc/server';
 * import * as schema from '@/db/schema';
 *
 * const UserOrgRepository = createUserOrgRepository({
 *   tables: { userRoles: schema.userRoles, users: schema.users, roles: schema.roles, orgs: schema.orgs },
 * });
 *
 * const userOrgRouter = createRouterWithActor(createUserOrgRouterConfig({
 *   Repository: UserOrgRepository,
 *   TRPCError,
 * }));
 * ```
 */
/**
 * A platform-wide assignment (orgId null) applies in every org, so only
 * platform staff may add or remove one. Only a system role (Super User) may
 * be ADDED platform-wide. Removal is not limited to system roles: a
 * non-system role held platform-wide (an old Admin grant) must stay
 * removable by platform staff, or it can never be cleaned up (YMS-2105).
 * Returns the error to throw, or null when the call may go on. A numeric
 * orgId is not this function's concern.
 */
export async function refusePlatformWideAssignment(
  db: any,
  actor: { isSystemUser?: boolean } | null | undefined,
  orgId: number | null,
  roleId: number,
  action: 'assign' | 'remove' = 'assign',
): Promise<{ code: 'FORBIDDEN' | 'BAD_REQUEST' | 'NOT_FOUND'; message: string } | null> {
  if (orgId !== null) {
    return null;
  }
  if (!isPlatformStaff(actor)) {
    return { code: 'FORBIDDEN', message: 'Only platform staff can change a platform-wide role' };
  }
  if (action === 'remove') {
    return null;
  }
  const role = await loadRoleAssignability(db, roleId);
  if (!role) {
    return { code: 'NOT_FOUND', message: 'Role not found' };
  }
  if (!role.isSystemRole) {
    return { code: 'BAD_REQUEST', message: 'Only a system role can be held platform-wide' };
  }
  return null;
}

export function createUserOrgRouterConfig(deps: UserOrgRouterFactoryDeps) {
  const { Repository, TRPCError = DefaultTRPCError, getPrivilegedDb } = deps;

  /**
   * The organization a list is cut to: null (every organization) for platform
   * staff, the caller's own for everybody else. `crossOrg` does not decide
   * this, and row security does not either: orgs and users have none.
   */
  const listScope = ({ actor, service }: Pick<HandlerContext, 'actor' | 'service'>): number | null => {
    if (isPlatformStaff(actor)) {
      return null;
    }
    const ownOrgId =
      (actor as any)?.effectiveOrgId ?? (actor as any)?.orgId ?? service.orgId ?? null;
    if (!ownOrgId) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'No current organization context',
      });
    }
    return ownOrgId;
  };

  return {
    // -------------------------------------------------------------------------
    // GET CURRENT USER'S ORGANIZATION CONTEXT
    // -------------------------------------------------------------------------
    getCurrentOrg: {
      type: 'query' as const,
      repository: Repository,
      handler: async (context: HandlerContext) => {
        const { service, repo, ctx } = context;
        const userId = parseInt(service.userId);
        const currentOrgId =
          (ctx.session?.user as any)?.currentOrgId || null;

        return repo!.getCurrentOrg(userId, currentOrgId);
      },
    },

    // -------------------------------------------------------------------------
    // GET ALL ORGANIZATIONS USER HAS ACCESS TO
    // -------------------------------------------------------------------------
    getUserOrganizations: {
      type: 'query' as const,
      crossOrg: true, // Required to see user's roles across ALL organizations, not just current one
      repository: Repository,
      handler: async (context: HandlerContext) => {
        const { service, repo } = context;
        const userId = parseInt(service.userId);

        // getUserOrganizations MUST bypass RLS to see all orgs the user belongs to.
        // The crossOrg flag only bypasses RLS for system users, so for regular
        // multi-org users we need to use the privileged db directly.
        if (getPrivilegedDb) {
          const privilegedDb = getPrivilegedDb();
          if (privilegedDb) {
            const privilegedRepo = new Repository(privilegedDb);
            return privilegedRepo.getUserOrganizations(userId);
          }
        }

        // Fallback to RLS-scoped db (only works for system users via crossOrg)
        return repo!.getUserOrganizations(userId);
      },
    },

    // -------------------------------------------------------------------------
    // SWITCH CURRENT ORGANIZATION
    // -------------------------------------------------------------------------
    switchOrg: {
      input: switchOrgSchema,
      invalidates: ['user-org'],
      entityType: 'user_org',
      crossOrg: true, // Required to validate access to target org (which may differ from current)
      repository: Repository,
      handler: async (context: HandlerContext<{ orgId: number }>) => {
        const { input, service, repo } = context;
        const userId = parseInt(service.userId);

        // Validate user has access to target org
        const hasAccess = await repo!.validateOrgAccess(userId, input.orgId);
        if (!hasAccess) {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'You do not have access to this organization',
          });
        }

        // Get the org info before switching
        const org = await repo!.getOrgById(input.orgId);

        // Perform the switch
        await repo!.switchOrg(userId, input.orgId, service.userId);

        return {
          success: true,
          org: {
            id: input.orgId,
            name: org?.name || 'Organization',
          }
        };
      },
    },

    // -------------------------------------------------------------------------
    // ASSIGN ROLE TO USER IN ORGANIZATION
    // -------------------------------------------------------------------------
    assignRole: {
      permission: 'user:assign_roles',
      input: assignRoleSchema,
      invalidates: ['user-org', 'roles'],
      entityType: 'user_role',
      crossOrg: true, // Required to assign roles in organizations other than the current one
      repository: Repository,
      handler: async (context: HandlerContext<{ userId: number; orgId: number | null; roleId: number }>) => {
        const { input, service, actor, repo } = context;

        // A platform-wide (org NULL) assignment: platform staff, system roles only.
        const platformRefusal = await refusePlatformWideAssignment(context.db, actor, input.orgId, input.roleId);
        if (platformRefusal) {
          throw new TRPCError(platformRefusal);
        }

        // `crossOrg` lets platform staff assign in any org; everyone else
        // assigns only in their own.
        if (namesForeignOrg(input.orgId, actor)) {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'Access denied to this organization',
          });
        }

        // An org-level caller may not hand out a system role or a role that
        // carries a platform permission.
        const refusal = await findRoleAssignmentRefusal(context.db, actor, input.orgId, input.roleId);
        if (refusal) {
          throw new TRPCError({ code: 'FORBIDDEN', message: refusal });
        }

        // System roles are never per company: a system role is held
        // platform-wide (orgId null) or not at all.
        if (input.orgId !== null) {
          const assignability = await loadRoleAssignability(context.db, input.roleId);
          if (assignability?.isSystemRole) {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message: 'System roles are platform-wide',
            });
          }
        }

        // P2-SR-005: Validate role is not a service role
        // Service roles are intended for API keys, not user assignments
        const role = await repo!.getRoleById(input.roleId);
        if (!role) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Role not found',
          });
        }
        if (role.roleCategory === 'service') {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'Cannot assign service roles to users. Service roles are intended for API keys only.',
          });
        }

        // Check if role assignment already exists
        const existing = await repo!.findRoleAssignment(
          input.userId,
          input.roleId,
          input.orgId
        );
        if (existing && existing.isActive) {
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'User already has this role in this organization',
          });
        }

        // If exists but inactive, reactivate
        if (existing && !existing.isActive) {
          await repo!.reactivateRoleAssignment(
            input.userId,
            input.roleId,
            input.orgId
          );
          return { success: true, reactivated: true };
        }

        // Create new assignment
        const assignedBy = parseInt(service.userId);
        await repo!.createRoleAssignment({
          userId: input.userId,
          orgId: input.orgId,
          roleId: input.roleId,
          assignedBy,
        });

        return { success: true };
      },
    },

    // -------------------------------------------------------------------------
    // REMOVE ROLE FROM USER IN ORGANIZATION
    // -------------------------------------------------------------------------
    removeRole: {
      permission: 'user:assign_roles',
      input: removeRoleSchema,
      invalidates: ['user-org', 'roles'],
      entityType: 'user_role',
      crossOrg: true, // Required to remove roles from organizations other than the current one
      repository: Repository,
      handler: async (context: HandlerContext<{ userId: number; orgId: number | null; roleId: number }>) => {
        const { input, actor, repo } = context;

        const platformRefusal = await refusePlatformWideAssignment(context.db, actor, input.orgId, input.roleId, 'remove');
        if (platformRefusal) {
          throw new TRPCError(platformRefusal);
        }

        if (namesForeignOrg(input.orgId, actor)) {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'Access denied to this organization',
          });
        }

        // An org-level caller may not take away a system role (Super User).
        // Other roles, including Owner/Admin that carry admin:* permissions,
        // stay removable by the org's own admins.
        const role = await loadRoleAssignability(context.db, input.roleId);
        if (role?.isSystemRole) {
          if (!isPlatformStaff(actor)) {
            throw new TRPCError({
              code: 'FORBIDDEN',
              message: 'This role can only be removed by platform staff',
            });
          }
          // Removing your own system role locks you out of the platform.
          if (Number((actor as any)?.userId) === input.userId) {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message: "You can't remove your own system role",
            });
          }
          // Someone must keep the role, or nobody can hand it out again.
          const others = await repo!.countActiveRoleHolders(input.roleId, {
            userId: input.userId,
            orgId: input.orgId,
          });
          if (others === 0) {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message: "Can't remove the last holder of this role",
            });
          }
        }

        const deleted = await repo!.deleteRoleAssignment(
          input.userId,
          input.roleId,
          input.orgId
        );
        if (!deleted) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Role assignment not found',
          });
        }

        return { success: true };
      },
    },

    // -------------------------------------------------------------------------
    // VALIDATE USER HAS ACCESS TO SPECIFIC ORGANIZATION
    // -------------------------------------------------------------------------
    validateOrgAccess: {
      type: 'query' as const,
      input: validateOrgAccessSchema,
      crossOrg: true, // Required to validate access to any org, not just current
      repository: Repository,
      handler: async (context: HandlerContext<{ orgId: number }>) => {
        const { input, service, repo } = context;
        const userId = parseInt(service.userId);
        const hasAccess = await repo!.validateOrgAccess(userId, input.orgId);
        return { hasAccess };
      },
    },

    // -------------------------------------------------------------------------
    // GET USER'S PERMISSIONS IN CURRENT ORGANIZATION
    // -------------------------------------------------------------------------
    getUserOrgPermissions: {
      type: 'query' as const,
      repository: Repository,
      handler: async (context: HandlerContext) => {
        const { service, repo, ctx } = context;
        const userId = parseInt(service.userId);
        const currentOrgId =
          (ctx.session?.user as any)?.currentOrgId || null;
        return repo!.getUserPermissionsInOrg(userId, currentOrgId);
      },
    },

    // -------------------------------------------------------------------------
    // GET USERS BY ROLE IN ORGANIZATION
    // -------------------------------------------------------------------------
    // Lists members' names and emails: the Users & roles admin screen only.
    // Without a permission any org member could read it.
    //
    // Returns one row per holding (user + org + assigned at/by).
    // Platform staff see every org, including platform-wide (org NULL)
    // holdings such as Super User. Everyone else sees their own org only, and
    // `lastSeenAt` only of a person who is in no other org: it is about all of
    // them. That needs `getPrivilegedDb`; without it the date is null.
    // `crossOrg` gives platform staff a database that sees all orgs.
    getUsersByRole: {
      type: 'query' as const,
      input: getUsersByRoleSchema,
      permission: 'user:read',
      crossOrg: true,
      repository: Repository,
      handler: async (context: HandlerContext<{ roleId: number }>) => {
        const { input, repo, actor, service } = context;
        const orgId = listScope(context);
        const holders = await repo!.getRoleHolders(input.roleId, orgId);
        if (orgId === null) {
          return holders;
        }
        const privilegedDb = getPrivilegedDb?.();
        const lastSeen = await readersOfLastSeen(
          {
            actor,
            userId: parseInt(service.userId),
            orgId,
            ...(privilegedDb && { withPrivilegedDb: (fn) => fn(privilegedDb) }),
          },
          holders.filter((h: any) => h.lastSeenAt != null).map((h: any) => h.id),
        );
        return holders.map((h: any) => (lastSeen.has(h.id) ? h : { ...h, lastSeenAt: null }));
      },
    },

    // -------------------------------------------------------------------------
    // GET AVAILABLE ROLES FOR AN ORGANIZATION
    // -------------------------------------------------------------------------
    getAvailableRoles: {
      type: 'query' as const,
      input: getAvailableRolesSchema,
      // Role picker on the admin user screens. Needs role:read, and the org
      // in the input must be the caller's own unless it is platform staff.
      permission: 'role:read',
      cache: { ttl: 300, tags: ['roles'] },
      crossOrg: true, // Required to see global roles (orgId = null)
      repository: Repository,
      handler: async (context: HandlerContext<{ orgId: number; category?: 'user' | 'service' }>) => {
        const { input, repo, actor } = context;
        if (namesForeignOrg(input.orgId, actor)) {
          throw new TRPCError({ code: 'FORBIDDEN', message: 'Access denied to this organization' });
        }
        // Default to 'user' category for backwards compatibility
        return repo!.getAvailableRolesForOrg(input.orgId, { category: input.category });
      },
    },

    // -------------------------------------------------------------------------
    // GET AVAILABLE SERVICE ROLES FOR AN ORGANIZATION
    // -------------------------------------------------------------------------
    getAvailableServiceRoles: {
      type: 'query' as const,
      input: getAvailableServiceRolesSchema,
      // Role picker on the admin user screens. Needs role:read, and the org
      // in the input must be the caller's own unless it is platform staff.
      permission: 'role:read',
      cache: { ttl: 300, tags: ['roles', 'service-roles'] },
      crossOrg: true, // Required to see global service roles (orgId = null)
      repository: Repository,
      handler: async (context: HandlerContext<{ orgId: number }>) => {
        const { input, repo, actor } = context;
        if (namesForeignOrg(input.orgId, actor)) {
          throw new TRPCError({ code: 'FORBIDDEN', message: 'Access denied to this organization' });
        }
        return repo!.getAvailableServiceRoles(input.orgId);
      },
    },

    // -------------------------------------------------------------------------
    // GET ASSIGNABLE ORGANIZATIONS
    // -------------------------------------------------------------------------
    // `user:assign_roles` is a right of every org Owner and Admin: platform
    // staff see every org, everyone else their own and the ones below it.
    getAssignableOrganizations: {
      type: 'query' as const,
      permission: 'user:assign_roles',
      cache: { ttl: 300, tags: ['orgs'] },
      repository: Repository,
      handler: async (context: HandlerContext) => {
        const { repo } = context;
        return repo!.getAssignableOrganizations(listScope(context));
      },
    },

    // -------------------------------------------------------------------------
    // GET USER'S ROLES ACROSS ALL ORGANIZATIONS
    // -------------------------------------------------------------------------
    // Any user id can be asked for. Platform staff see every org; everyone
    // else the roles in their own org and the ones below it.
    getUserRolesAllOrgs: {
      type: 'query' as const,
      permission: 'user:read',
      input: getUserRolesAllOrgsSchema,
      crossOrg: true, // Platform staff see the user's roles across ALL organizations
      repository: Repository,
      handler: async (context: HandlerContext<{ userId: number }>) => {
        const { input, repo } = context;
        return repo!.getUserRolesAllOrgs(input.userId, listScope(context));
      },
    },
  };
}

/**
 * Type for the router configuration
 */
export type UserOrgRouterConfig = ReturnType<typeof createUserOrgRouterConfig>;

// =============================================================================
// SDK REPOSITORY (Pre-built using SDK's own schema)
// =============================================================================

/**
 * SDK User-Org Repository
 *
 * A repository factory configured with the SDK's own schema tables.
 * Useful for apps that don't need to customize the schema.
 *
 * @example
 * ```typescript
 * import { SDKUserOrgRepository } from '@jetdevs/core/user-org';
 *
 * // Create repository with app's database client
 * const repo = new SDKUserOrgRepository(db);
 * const currentOrg = await repo.getCurrentOrg(userId, orgId);
 * ```
 */
export const SDKUserOrgRepository = createUserOrgRepository({
  tables: { userRoles, users, roles, orgs },
});

// =============================================================================
// PRE-BUILT ROUTER CONFIG
// =============================================================================

/**
 * Pre-built user-org router configuration
 *
 * Uses the SDK's own UserOrgRepository and schema.
 * Apps can use this directly without creating their own repository.
 *
 * @example
 * ```typescript
 * import { userOrgRouterConfig } from '@jetdevs/core/user-org';
 * import { createRouterWithActor } from '@jetdevs/framework/router';
 *
 * // One-liner to create a user-org router
 * export const userOrgRouter = createRouterWithActor(userOrgRouterConfig);
 * ```
 */
export const userOrgRouterConfig = createUserOrgRouterConfig({
  Repository: SDKUserOrgRepository,
});
