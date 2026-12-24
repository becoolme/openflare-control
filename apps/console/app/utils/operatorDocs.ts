/** Setup documentation for operator-only console notices. The guide lives in
 *  the docs site so tenant-facing pages can link to it without carrying
 *  server-side commands or configuration syntax. */
const CONSOLE_SETUP_DOCS = 'https://docs.openflare.app/guides/console-setup/'

export const OPERATOR_DOCS = {
  hostMetrics: `${CONSOLE_SETUP_DOCS}#host-metrics`,
  analyticsEngine: `${CONSOLE_SETUP_DOCS}#analytics-engine`,
  clientIp: `${CONSOLE_SETUP_DOCS}#logs-client-ip`,
  imageBuilds: `${CONSOLE_SETUP_DOCS}#image-builds`,
  standaloneContainers: `${CONSOLE_SETUP_DOCS}#standalone-containers`,
  containers: `${CONSOLE_SETUP_DOCS}#container-workers`,
  standalonePublicTcp: `${CONSOLE_SETUP_DOCS}#public-tcp`,
  cellCapabilities: `${CONSOLE_SETUP_DOCS}#worker-templates-and-cell-capabilities`,
  cells: `${CONSOLE_SETUP_DOCS}#cells`,
  passkeys: `${CONSOLE_SETUP_DOCS}#passkeys`,
  githubInstallations: `${CONSOLE_SETUP_DOCS}#github-installations`,
  requestBodyCapture: `${CONSOLE_SETUP_DOCS}#request-body-capture`,
} as const
