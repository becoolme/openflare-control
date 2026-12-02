import { assertNoCompatFlagConflict } from './compatFlagConflicts.js'
import {
  COMPAT_FLAG_CONFLICT_PAIRS,
  isExperimentalCompatFlag,
  isTenantAllowedCompatFlag,
  PINNED_WORKERD_VERSION,
  WORKERD_MAX_COMPAT_DATE,
} from './compatFlags.js'
import { VrtControlError } from './errors.js'
import { validVrtCompatDate, validVrtCompatFlag, VRT_MAX_COMPAT_FLAGS } from './vrtValidation.js'

// The upstream export enumerates paired flags. These stable flags have no
// public partner. The catalog test checks completeness against the generated
// snapshot whenever the runtime pin changes.
const unpaired = [
  'allow_irrevocable_stub_storage',
  'auto_grpc_convert',
  'durable_object_alarms',
  'html_rewriter_treats_esi_include_as_void_tag',
  'nonclass_entrypoint_reuses_ctx_across_invocations',
  'python_external_packages',
  'python_shared_standard_library',
  'python_workers',
  'python_workers_force_new_vendor_path',
  'r2_list_honor_include',
  'tcp_sockets_support',
  'unique_ctx_per_invocation',
  'wasm_esm_integration_builtins',
  'webcrypto_modern_algorithms',
]
export const workerCompatibilityPolicy = {
  workerdVersion: PINNED_WORKERD_VERSION,
  maxDate: WORKERD_MAX_COMPAT_DATE,
  maxFlags: VRT_MAX_COMPAT_FLAGS,
  flags: [...new Set([...COMPAT_FLAG_CONFLICT_PAIRS.flat(), ...unpaired])]
    .filter(isTenantAllowedCompatFlag)
    .sort(),
  conflicts: COMPAT_FLAG_CONFLICT_PAIRS.filter((pair) => pair.every(isTenantAllowedCompatFlag)),
} as const

export function assertWorkerCompatibility(date: string, flags: readonly string[]): void {
  if (!validVrtCompatDate(date) || date > WORKERD_MAX_COMPAT_DATE)
    throw new VrtControlError(
      422,
      `Use a calendar date no later than ${WORKERD_MAX_COMPAT_DATE}`,
      'VRT_COMPATIBILITY_DATE_INVALID'
    )
  if (!Array.isArray(flags))
    throw new VrtControlError(
      422,
      'Expected a list of compatibility flags',
      'VRT_COMPATIBILITY_FLAG_UNSUPPORTED'
    )
  if (flags.length > VRT_MAX_COMPAT_FLAGS)
    throw new VrtControlError(
      422,
      `Maximum ${VRT_MAX_COMPAT_FLAGS} compatibility flags`,
      'VRT_COMPATIBILITY_FLAGS_LIMIT'
    )
  for (const flag of flags) {
    if (typeof flag !== 'string' || !validVrtCompatFlag(flag) || !isTenantAllowedCompatFlag(flag))
      throw new VrtControlError(
        422,
        `${isExperimentalCompatFlag(flag) ? 'Experimental' : 'Unknown'} compatibility flag: ${flag}`,
        'VRT_COMPATIBILITY_FLAG_UNSUPPORTED'
      )
  }
  assertNoCompatFlagConflict(flags)
}
