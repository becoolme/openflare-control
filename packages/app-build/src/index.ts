/**
 * openflare-app-build — pure framework detection and generated Dockerfiles for
 * app builds.
 *
 * The package performs no I/O on its own: callers provide a relative file list
 * and a bounded read callback. The same detector can run against a Git tree, a
 * packed upload or a checked-out build context.
 */
export * from './types.js'
export * from './baseImages.js'
export * from './files.js'
export * from './detect.js'
export * from './render.js'
export * from './dockerfile.js'
export * from './dockerignore.js'
export * from './strategy.js'
export * from './validate.js'
