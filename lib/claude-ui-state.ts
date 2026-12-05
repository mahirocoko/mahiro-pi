// Fixed own-UI data only. Synchronous bounded publication, never read-time repair.
import {
  decodeUIState,
  nextUIState,
  UI_STATE_BYTE_LIMIT,
  type UIPreferences,
  type UIRevision,
} from './claude-ui-preferences.ts'
import {
  createPrivatePreferenceStore,
  type IPrivatePreferenceBinding,
  type PreferenceStorageErrorCode,
} from './private-preference-state.ts'

export class UIStorageError extends Error {
  readonly code: PreferenceStorageErrorCode
  constructor(code: PreferenceStorageErrorCode) {
    super(
      code === 'durability-unknown'
        ? 'Own-UI state written, but durability is unknown. Reopen settings before any further Save.'
        : code === 'stale'
          ? 'Own-UI stored revision changed. Reopen settings before Save.'
          : 'Own-UI storage unavailable; preferences not saved.',
    )
    this.code = code
  }
}

export type UIBinding = IPrivatePreferenceBinding

const store = createPrivatePreferenceStore<UIRevision, UIPreferences, UIStorageError>({
  relativeDir: 'preferences/own-ui',
  byteLimit: UI_STATE_BYTE_LIMIT,
  decode: decodeUIState,
  next: nextUIState,
  createError: (code) => new UIStorageError(code),
  isStorageError: (error): error is UIStorageError => error instanceof UIStorageError,
})

/**
 * Resolves and validates the private own-UI preferences container binding.
 */
export function ownUIBinding(): UIBinding {
  return store.binding()
}

/**
 * Reads and decodes the current own-UI preference revision.
 */
export function readOwnUIState(binding: UIBinding): UIRevision {
  return store.read(binding)
}

/**
 * Synchronously publishes own-UI preferences under lock with durability verification.
 */
export function publishOwnUIState(
  binding: UIBinding,
  ticket: string,
  preferences: UIPreferences,
  assertCurrent: (paths?: readonly string[]) => void,
): UIRevision {
  return store.publish(binding, ticket, preferences, assertCurrent)
}
