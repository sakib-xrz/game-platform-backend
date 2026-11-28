import { AdminRole } from '@/generated/prisma/client';

export const ADMIN_PERMISSIONS = [
  'admin.manage',
  'approval.read',
  'approval.decide',
  'audit.read',
  'dashboard.read',
  'game.read',
  'game.config.draft.create',
  'game.config.publish',
  'game.runtime.control',
  'house_profit.manage',
  'round.read',
  'round.cancel',
  'wallet.read',
  'wallet.adjust.create',
  'wallet.adjust.approve',
  'asset.manage',
  'ops.read',
  'ops.alert.manage',
  'platform.app.read',
  'platform.app.manage',
  'platform.user.read',
  // Permanently delete rounds/bets (super admins only: never given to other roles).
  'data.purge',
] as const;

export type AdminPermission = (typeof ADMIN_PERMISSIONS)[number];

const GAME_OPERATOR_PERMISSIONS = [
  'dashboard.read',
  'approval.read',
  'approval.decide',
  'game.read',
  'game.config.draft.create',
  'game.config.publish',
  'game.runtime.control',
  'house_profit.manage',
  'round.read',
  'round.cancel',
  'asset.manage',
  'ops.read',
  'ops.alert.manage',
] as const satisfies readonly AdminPermission[];

const ROLE_PERMISSIONS: Record<AdminRole, readonly AdminPermission[]> = {
  [AdminRole.dev_super_admin]: ADMIN_PERMISSIONS,
  // Super admins can do everything a dev super admin can.
  [AdminRole.super_admin]: ADMIN_PERMISSIONS,
  [AdminRole.game_operator]: GAME_OPERATOR_PERMISSIONS,
  [AdminRole.finance_operator]: [
    'approval.read',
    'approval.decide',
    'game.read',
    'round.read',
    'wallet.read',
    'wallet.adjust.create',
    'wallet.adjust.approve',
    'platform.user.read',
    'ops.read',
  ],
  [AdminRole.support]: [
    'game.read',
    'round.read',
    'wallet.read',
    'platform.user.read',
  ],
  [AdminRole.auditor]: [
    'dashboard.read',
    'approval.read',
    'game.read',
    'round.read',
    'wallet.read',
    'platform.user.read',
    'audit.read',
    'ops.read',
  ],
};

export const hasAdminPermission = (role: AdminRole, permission: AdminPermission): boolean =>
  ROLE_PERMISSIONS[role].includes(permission);

export const permissionsForRole = (role: AdminRole): readonly AdminPermission[] =>
  ROLE_PERMISSIONS[role];

export const canManageGameAvailability = (role?: AdminRole): boolean =>
  role === AdminRole.dev_super_admin || role === AdminRole.super_admin || role === AdminRole.game_operator;

export const canViewGameEntropy = (role?: AdminRole): boolean =>
  role === AdminRole.dev_super_admin || role === AdminRole.auditor;

/**
 * Roles whose actions take effect immediately: no second-admin approval for
 * config publish, round cancel, wallet adjustments or house profit changes.
 * Every action is still written to the audit log.
 */
export const isApprovalExempt = (role?: AdminRole | null): boolean =>
  role === AdminRole.dev_super_admin || role === AdminRole.super_admin;

/**
 * Game and profit/loss actions (config publish, round cancel, house profit
 * rules) take effect immediately for super admins and game operators — the
 * people who run the games. Wallet adjustments still follow isApprovalExempt.
 * Every action is audit-logged either way.
 */
export const isGameApprovalExempt = (role?: AdminRole | null): boolean =>
  isApprovalExempt(role) || role === AdminRole.game_operator;
