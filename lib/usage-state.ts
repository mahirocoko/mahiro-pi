// Fixed usage data only. Synchronous bounded publication, never read-time repair.
import {
  createPrivatePreferenceStore,
  type IPrivatePreferenceBinding,
  type PreferenceStorageErrorCode,
} from './private-preference-state.ts'
import {
  decodeUsageState,
  nextUsageState,
  USAGE_STATE_BYTE_LIMIT,
  type UsagePreferences,
  type UsageRevision,
} from './usage-preferences.ts'

export class UsageStorageError extends Error {
  readonly code: PreferenceStorageErrorCode
  constructor(code: PreferenceStorageErrorCode) {
    super(
      code === 'durability-unknown'
        ? 'Usage state written, but durability is unknown. Read the preference again before another explicit save.'
        : code === 'stale'
          ? 'Usage stored revision changed. Read the preference again before another explicit save.'
          : 'Usage storage unavailable; preferences not saved.',
    )
    this.code = code
  }
}

export type UsageBinding = IPrivatePreferenceBinding

const store = createPrivatePreferenceStore<UsageRevision, UsagePreferences, UsageStorageError>({
  relativeDir: 'preferences/usage',
  byteLimit: USAGE_STATE_BYTE_LIMIT,
  decode: decodeUsageState,
  next: nextUsageState,
  createError: (code) => new UsageStorageError(code),
  isStorageError: (error): error is UsageStorageError => error instanceof UsageStorageError,
})

/**
 * Resolves and validates the private usage preferences container binding.
 */
export function usageBinding(): UsageBinding {
  return store.binding()
}

/**
 * Reads and decodes the current usage preference revision.
 */
export function readUsageState(binding: UsageBinding): UsageRevision {
  return store.read(binding)
}

/**
 * Synchronously publishes usage preferences under lock with durability verification.
 */
export function publishUsageState(
  binding: UsageBinding,
  ticket: string,
  preferences: UsagePreferences,
  assertCurrent: (paths?: readonly string[]) => void,
): UsageRevision {
  return store.publish(binding, ticket, preferences, assertCurrent)
}
