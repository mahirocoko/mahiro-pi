/**
 * Mandatory security, containment, secret-path, PSS, and TOCTOU-hardened file reading
 * boundaries for mahiro-fast.
 */

export { assertFastCheckCommandAllowed } from './security/check-speculative.ts'
export {
  BLOCKED_CHECK_WRAPPERS,
  type IVerifiedCheckCommand,
  tokenizeSafeCheckCommand,
} from './security/command-tokenize.ts'
export {
  assertFastReadPathAllowed,
  assertFastWritePathAllowed,
  type IFileStatFingerprint,
  type IVerifiedReadPath,
  type IVerifiedTextFile,
  type IVerifiedTextFileWithStat,
  type IVerifiedWritePath,
  isGitInternalPath,
  isSnapshotPathAllowed,
  MAX_FAST_TEXT_FILE_BYTES,
  readVerifiedTextFile,
  readVerifiedTextFileWithStat,
} from './security/paths.ts'
export {
  assertFastToolAuthorized,
  collectAncestorChain,
  FastTurnApprovals,
  type IFastApprovalLedger,
  isWithinBase,
  loadPermissionsAccessor,
  resolvePermissionsService,
} from './security/pss.ts'
