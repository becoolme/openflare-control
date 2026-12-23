import {
  DNS_LABEL,
  hcOnTcpHttp,
  type ContainerMessageTranslator,
  type ContainerSpecDraft,
} from './standaloneContainers'

/** Per-control version of `specErrors`; array entries align with `d.ports`. */
export interface SpecFieldErrors {
  image: string
  ports: string
  portNames: string[]
  portNumbers: string[]
  replicas: string
  stopTimeout: string
  healthCheckPort: string
  healthCheckPath: string
  healthCheckInterval: string
  healthCheckTimeout: string
  healthCheckRetries: string
  healthCheckStartPeriod: string
}

export function specFieldErrors(
  d: ContainerSpecDraft,
  volumeCount: number,
  t?: ContainerMessageTranslator
): SpecFieldErrors {
  const msg = (key: string, fallback: string, params?: Record<string, string | number>) =>
    t ? t(key, params) : fallback
  const names = new Set<string>()
  const portNames: string[] = []
  const portNumbers: string[] = []
  for (const p of d.ports) {
    const nameErrors: string[] = []
    if (!DNS_LABEL.test(p.name))
      nameErrors.push(
        msg('containerSpecField.portNameDns', 'Port name must be a lowercase DNS label.')
      )
    if (names.has(p.name))
      nameErrors.push(msg('containerSpecField.portNameDuplicate', 'This port name is used twice.'))
    names.add(p.name)
    portNames.push(nameErrors.join(' '))
    portNumbers.push(
      !Number.isInteger(p.containerPort) || p.containerPort! < 1 || p.containerPort! > 65535
        ? msg('containerSpecField.portNumberRange', 'Enter a container port between 1 and 65535.')
        : ''
    )
  }
  const ports: string[] = []
  if (d.ports.length < 1)
    ports.push(msg('appsNew.validation.portsRequired', 'Expose at least one port.'))
  if (d.ports.length > 16) ports.push(msg('containerSpecField.portsMax', 'Use at most 16 ports.'))
  if (d.ports.filter((p) => p.protocol === 'tcp').length > 4)
    ports.push(msg('containerSpecField.tcpPortsMax', 'Use at most 4 TCP ports.'))
  const hc = d.healthCheck
  const integerError = (value: number, key: string, fallback: string) =>
    !Number.isInteger(value) || value < 1 ? msg(key, fallback) : ''
  return {
    image: !d.image.trim()
      ? msg('appsNew.validation.imageRequired', 'Image is required.')
      : /\s/.test(d.image.trim())
        ? msg('appsNew.validation.imageNoSpaces', 'Image reference cannot contain spaces.')
        : '',
    ports: ports.join(' '),
    portNames,
    portNumbers,
    replicas:
      !Number.isInteger(d.replicas) || d.replicas < 1 || d.replicas > 8
        ? msg('appsNew.validation.replicasRange', 'Replicas must be between 1 and 8.')
        : volumeCount > 0 && d.replicas !== 1
          ? msg(
              'appsNew.validation.volumeOneReplica',
              'A container with volumes runs exactly one replica.'
            )
          : '',
    stopTimeout:
      d.stopTimeoutSecs !== null &&
      (!Number.isInteger(d.stopTimeoutSecs) || d.stopTimeoutSecs < 1 || d.stopTimeoutSecs > 3600)
        ? msg(
            'containerSpecField.stopTimeoutRange',
            'Enter 1–3600 seconds, or blank for the cell default.'
          )
        : '',
    healthCheckPort:
      hc.enabled && !names.has(hc.portName)
        ? msg('containerSpecField.healthCheckPortExposed', 'Choose one of the exposed ports.')
        : hcOnTcpHttp(d)
          ? msg(
              'appsNew.validation.httpHealthCheckTcpPort',
              'An HTTP health check cannot target a TCP port.'
            )
          : '',
    healthCheckPath:
      hc.enabled && hc.kind === 'http' && !hc.path.startsWith('/')
        ? msg('appsNew.validation.healthCheckPathSlash', 'Health check path must start with "/".')
        : '',
    healthCheckInterval: hc.enabled
      ? integerError(
          hc.intervalSecs,
          'appsNew.validation.healthCheckIntervalPositive',
          'Health check interval must be a positive integer.'
        )
      : '',
    healthCheckTimeout: hc.enabled
      ? integerError(
          hc.timeoutSecs,
          'appsNew.validation.healthCheckTimeoutPositive',
          'Health check timeout must be a positive integer.'
        )
      : '',
    healthCheckRetries: hc.enabled
      ? integerError(
          hc.retries,
          'appsNew.validation.healthCheckRetriesPositive',
          'Health check retries must be a positive integer.'
        )
      : '',
    healthCheckStartPeriod:
      hc.enabled && (!Number.isInteger(hc.startPeriodSecs) || hc.startPeriodSecs < 0)
        ? msg(
            'appsNew.validation.healthCheckStartPeriodNegative',
            'Health check start period cannot be negative.'
          )
        : '',
  }
}
