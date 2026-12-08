/**
 * Default build-context ignore file for generated builds.
 *
 * It is only used when the repository has no `.dockerignore`; a user file always
 * wins. Keep secrets and dependency/build output out of the context, and keep
 * the generated Dockerfile itself out so it cannot be copied into an image.
 */
export const DEFAULT_APP_DOCKERIGNORE = [
  '.git',
  '.gitignore',
  '.dockerignore',
  'Dockerfile',
  'node_modules',
  '**/node_modules',
  '.next',
  '.nuxt',
  '.output',
  '.svelte-kit',
  '.astro',
  '.turbo',
  '.cache',
  'dist',
  'build',
  'out',
  'coverage',
  '*.log',
  '.env',
  '.env.*',
  '!.env.example',
].join('\n')

/** `null` means the repository already has its own `.dockerignore`. */
export function resolveAppDockerignore(files: readonly string[]): string | null {
  return files.includes('.dockerignore') ? null : DEFAULT_APP_DOCKERIGNORE
}
