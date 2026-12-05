/** Team registry credentials for private container images. The password is
 * write-only: the plane never returns it. */
export interface RegistryCredential {
  credentialRef: string
  name: string
  registry: string
  username: string
  repositoryPrefix: string
  revision: number
  createdAt: string
  updatedAt: string
  usedBy?: { kind: 'container' | 'worker'; cellId: string; name: string }[]
}

export function registryCredentialsPath(teamId: string): string {
  return `/api/v1/teams/${encodeURIComponent(teamId)}/registry-credentials`
}

export const REGISTRY_CREDENTIALS_PAGE = '/containers/registry-credentials'
