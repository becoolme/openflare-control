import { translate } from '~/composables/useI18n'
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
  const english: ContainerMessageTranslator = (key, params) => translate('en', key, params)
  const msg = (key: string, params?: Record<string, string | number>) => (t ?? english)(key, params)
  const names = new Set<string>()
  const portNames: string[] = []
  const portNumbers: string[] = []
  for (const p of d.ports) {
    const nameErrors: string[] = []
    if (!DNS_LABEL.test(p.name)) nameErrors.push(msg('containerSpecField.portNameDns'))
    if (names.has(p.name)) nameErrors.push(msg('containerSpecField.portNameDuplicate'))
    names.add(p.name)
    portNames.push(nameErrors.join(' '))
    portNumbers.push(
      !Number.isInteger(p.containerPort) || p.containerPort! < 1 || p.containerPort! > 65535
        ? msg('containerSpecField.portNumberRange')
        : ''
    )
  }
  const ports: string[] = []
  if (d.ports.length < 1) ports.push(msg('appsNew.validation.portsRequired'))
  if (d.ports.length > 16) ports.push(msg('containerSpecField.portsMax'))
  if (d.ports.filter((p) => p.protocol === 'tcp').length > 4)
    ports.push(msg('containerSpecField.tcpPortsMax'))
  const hc = d.healthCheck
  const integerError = (value: number, key: string) =>
    !Number.isInteger(value) || value < 1 ? msg(key) : ''
  return {
    image: !d.image.trim()
      ? msg('appsNew.validation.imageRequired')
      : /\s/.test(d.image.trim())
        ? msg('appsNew.validation.imageNoSpaces')
        : '',
    ports: ports.join(' '),
    portNames,
    portNumbers,
    replicas:
      !Number.isInteger(d.replicas) || d.replicas < 1 || d.replicas > 8
        ? msg('appsNew.validation.replicasRange')
        : volumeCount > 0 && d.replicas !== 1
          ? msg('appsNew.validation.volumeOneReplica')
          : '',
    stopTimeout:
      d.stopTimeoutSecs !== null &&
      (!Number.isInteger(d.stopTimeoutSecs) || d.stopTimeoutSecs < 1 || d.stopTimeoutSecs > 3600)
        ? msg('containerSpecField.stopTimeoutRange')
        : '',
    healthCheckPort:
      hc.enabled && !names.has(hc.portName)
        ? msg('containerSpecField.healthCheckPortExposed')
        : hcOnTcpHttp(d)
          ? msg('appsNew.validation.httpHealthCheckTcpPort')
          : '',
    healthCheckPath:
      hc.enabled && hc.kind === 'http' && !hc.path.startsWith('/')
        ? msg('appsNew.validation.healthCheckPathSlash')
        : '',
    healthCheckInterval: hc.enabled
      ? integerError(hc.intervalSecs, 'appsNew.validation.healthCheckIntervalPositive')
      : '',
    healthCheckTimeout: hc.enabled
      ? integerError(hc.timeoutSecs, 'appsNew.validation.healthCheckTimeoutPositive')
      : '',
    healthCheckRetries: hc.enabled
      ? integerError(hc.retries, 'appsNew.validation.healthCheckRetriesPositive')
      : '',
    healthCheckStartPeriod:
      hc.enabled && (!Number.isInteger(hc.startPeriodSecs) || hc.startPeriodSecs < 0)
        ? msg('appsNew.validation.healthCheckStartPeriodNegative')
        : '',
  }
}
