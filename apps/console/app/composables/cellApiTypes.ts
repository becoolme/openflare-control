export interface CellPublicTcpCapability {
  address: string
  portRange: [number, number]
}

export interface CellDoPlacementStore {
  fingerprint: string
  snapshotsEnabled: boolean
  walEnabled: boolean
}

export interface CellInfo {
  cellId: string
  clusterId: string
  revision: number
  /** Mostly boolean feature bits; public TCP and the DO placement store are structured; storageDomain is a string. */
  capabilities: Record<
    string,
    boolean | string | CellPublicTcpCapability | CellDoPlacementStore
  > | null
  /** Durable Object placement-store descriptor; null for local placement or no report. */
  doPlacementStore: CellDoPlacementStore | null
  /** Last successful authenticated desired-state poll; null before the first. */
  lastPollAt: string | null
  /** Report liveness; lastHeartbeatAt is the newest report sample time or null. */
  health: 'healthy' | 'stale' | 'silent'
  lastHeartbeatAt: string | null
  workerCount?: number
  publicationCount?: number
  /** Placement lifecycle; absent on old planes. DRAINING refuses new workers only. */
  status?: 'ACTIVE' | 'DRAINING'
  /** Edge `host:port` entries for cell ingress; null when not edge-registered. */
  endpoints?: string[] | null
  endpointsUpdatedAt?: string | null
}
