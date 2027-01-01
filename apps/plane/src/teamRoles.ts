import { z } from 'zod'

/** Team membership roles, ordered from least to most privileged. A team
 * owner is still a member principal: the role never crosses a team boundary
 * and never grants instance-owner or instance-admin powers. */
export const TEAM_ROLES = ['viewer', 'deployer', 'owner'] as const
export type TeamRole = (typeof TEAM_ROLES)[number]

export const teamRoleSchema = z.enum(TEAM_ROLES)

/** Owners inherit every deployer capability in their team. */
export function canDeployWithTeamRole(role: string): boolean {
  return role === 'deployer' || role === 'owner'
}

/** Membership and team-policy governance is the owner-only layer. */
export function canManageTeamWithRole(role: string): boolean {
  return role === 'owner'
}

interface Queryable {
  query: (text: string, values?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>
}

/** Re-read a caller's live team role inside a mutation transaction. The
 * caller must already hold the team row lock that serializes membership
 * changes; the share locks then linearize the check against revocation of
 * the member account or the grant itself. */
export async function lockedActiveTeamRole(
  db: Queryable,
  teamId: string,
  login: string
): Promise<TeamRole | null> {
  const { rows } = await db.query(
    `select tm.role
       from plane_team_members tm join plane_members m on m.login = tm.login
      where tm.team_id=$1 and tm.login=$2 and m.revoked_at is null
      for share of tm, m`,
    [teamId, login]
  )
  return rows[0] ? (String(rows[0].role) as TeamRole) : null
}
