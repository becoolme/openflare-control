import { consoleApi, type TeamInfo } from './useConsoleApi'

export function apiRenameTeam(teamId: string, name: string) {
  return consoleApi<{ team: TeamInfo }>(`/api/v1/teams/${encodeURIComponent(teamId)}`, {
    method: 'PATCH',
    body: { name },
  })
}

export function apiDeleteTeam(teamId: string) {
  return consoleApi<unknown>(`/api/v1/teams/${encodeURIComponent(teamId)}`, { method: 'DELETE' })
}
