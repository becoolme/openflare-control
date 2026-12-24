import { PLATFORM_ROLES } from '../admin/users.js'
import { teamRoleSchema } from '../teamRoles.js'
import { STEP_UP_MODES, STEP_UP_RISKS } from '../stepUp/catalog.js'
import { REQUIRE_ENROLLMENT, STEP_UP_PRESETS } from '../stepUp/policy.js'
import { named, timestamp } from './schemaSupport.js'
import { z } from 'zod'

export const ApiKey = named(
  'ApiKey',
  z.looseObject({
    id: z.string(),
    label: z.string(),
    scopes: z.array(z.string()),
    createdAt: timestamp,
    expiresAt: timestamp,
    revokedAt: timestamp,
    lastUsedAt: timestamp,
  }),
  'Operator API key metadata. The token hash is never returned.'
)

export const MemberApiKey = named(
  'MemberApiKey',
  z.looseObject({
    id: z.string(),
    login: z.string(),
    label: z.string(),
    prefix: z.string(),
    scopes: z.array(z.string()),
    teams: z.array(z.string()).nullable(),
    createdAt: timestamp,
    expiresAt: timestamp,
    revokedAt: timestamp,
    lastUsedAt: timestamp,
  }),
  'Member API key metadata. Only the display prefix is stored and returned; the token hash and plaintext never are.'
)

export const MemberApiKeyPolicy = named(
  'MemberApiKeyPolicy',
  z.looseObject({
    enabled: z.boolean(),
    maxExpiryDays: z.number().int(),
    maxKeysPerMember: z.number().int(),
    updatedAt: timestamp,
    updatedBy: z.string().nullable(),
  }),
  'Operator policy governing member API keys.'
)

export const ConsoleSession = named(
  'ConsoleSession',
  z.looseObject({
    id: z.string(),
    current: z.boolean(),
    aal: z.number().int(),
    createdAt: timestamp,
    lastSeenAt: timestamp,
    expiresAt: timestamp,
    idleExpiresAt: timestamp,
    ip: z.string().nullable(),
    userAgent: z.string().nullable(),
  }),
  'Console sign-in session metadata. The session token is never returned after sign-in.'
)

export const SessionPrincipal = z.looseObject({
  kind: z.enum(['admin', 'member']),
  login: z.string(),
})

export const Invite = z.looseObject({
  id: z.string(),
  email: z.string(),
  platformRole: z.enum(['admin', 'member']),
  teamId: z.string().nullable(),
  teamRole: teamRoleSchema.nullable(),
  status: z.enum(['pending', 'accepted', 'revoked', 'expired']),
  createdBy: z.string(),
  createdAt: z.string(),
  expiresAt: z.string(),
  acceptedBy: z.string().nullable(),
  acceptedAt: z.string().nullable(),
  revokedAt: z.string().nullable(),
})
export const User = z.looseObject({
  login: z.string(),
  email: z.string().nullable(),
  displayName: z.string().nullable(),
  role: z.enum(PLATFORM_ROLES),
  disabled: z.boolean(),
  disabledAt: z.string().nullable(),
  hasPassword: z
    .boolean()
    .describe('False while the user still signs in with a legacy credential.'),
  hasSecondFactor: z.boolean(),
  createdAt: z.string().nullable(),
  createdBy: z.string().nullable(),
  lastSignInAt: z.string().nullable(),
  passwordUpdatedAt: z.string().nullable(),
})

export const SecondFactorMethods = z
  .array(z.enum(['passkey', 'totp', 'recovery']))
  .describe(
    'Second-factor methods the principal can use, in the order the console offers them ' +
      '(passkey first). Empty when no factor is enrolled.'
  )

export const Passkey = named(
  'Passkey',
  z.looseObject({
    id: z.string(),
    nickname: z.string().describe('Required; identifies the operator in the audit trail.'),
    createdAt: timestamp,
    lastUsedAt: timestamp.nullable(),
    transports: z.array(z.string()),
    backupEligible: z.boolean(),
    backedUp: z.boolean(),
  }),
  'A registered passkey. Key material and the credential id are never returned.'
)

export const FactorRemoved = z.looseObject({
  removed: z.literal(true),
  lastFactor: z.boolean().describe('True when no second factor is left.'),
  recoveryCodesDeleted: z.number().int(),
  sessionsRevoked: z.number().int(),
})

export const stepUpMode = z.enum(STEP_UP_MODES)

export const StepUpAction = named(
  'StepUpAction',
  z.looseObject({
    id: z.string(),
    label: z.string(),
    risk: z.enum(STEP_UP_RISKS),
    recommended: stepUpMode,
    alwaysProtected: z.boolean(),
    mutation: z.boolean(),
    reserved: z.boolean(),
  }),
  'A cataloged step-up action. `reserved` actions have no route yet; `alwaysProtected` ' +
    'actions cannot be set to `off`.'
)

export const StepUpPolicy = named(
  'StepUpPolicy',
  z.looseObject({
    preset: z.enum([...STEP_UP_PRESETS, 'custom']),
    requireEnrollment: z.enum(REQUIRE_ENROLLMENT),
    requireEnrollmentMin: z.enum(['off', 'admin']),
    signInRequired: z.boolean(),
    graceMinutes: z.number().int(),
    memberBearerAllowed: z.boolean(),
    actions: z.record(z.string(), stepUpMode),
    updatedAt: timestamp,
    updatedBy: z.string().nullable(),
  }),
  'Effective step-up policy: every cataloged action with its mode. `preset` names the preset ' +
    'whose modes match exactly, otherwise `custom`. `requireEnrollmentMin` is the lowest ' +
    '`requireEnrollment` this installation accepts: `admin` once first-run setup has completed.'
)

export const Identity = named(
  'Identity',
  z.looseObject({
    login: z.string(),
    authType: z.enum(['master', 'member', 'api-key', 'member-key', 'extension']),
    extension: z.looseObject({ id: z.string() }).optional(),
    key: z
      .looseObject({
        id: z.string(),
        label: z.string(),
        scopes: z.array(z.string()),
        createdAt: timestamp,
        expiresAt: timestamp,
        lastUsedAt: timestamp,
      })
      .optional(),
  }),
  'The authenticated principal. `key` is present only for API-key callers; `extension` names the extension a bound credential belongs to.'
)
