import assert from 'node:assert/strict'
import test from 'node:test'
import { buildMemoryInvocationContext } from '../lib/agent-memory/invocation-context.ts'
import { buildPalaceDiagnostic } from '../lib/agent-memory/palace-diagnostic.ts'
import {
  snapshotDigest,
  structureDigest,
  type PalaceStructure,
} from '../lib/agent-memory/palace-structure.ts'
import { validateInput } from '../lib/agent-memory/engine/protocol.ts'
import { validateReply } from '../lib/agent-memory/engine/replies.ts'
import { engineRequestDeadline } from '../lib/agent-memory/engine/controller.ts'

const input = { project: 'project', expectedConfigHash: 'b'.repeat(64) }
const context = () =>
  buildMemoryInvocationContext({
    revision: 'a'.repeat(40),
    configHash: input.expectedConfigHash,
    model: undefined,
    usage: undefined,
    systemPrompt: 'PRIVATE_PROMPT',
    projection: undefined,
  })
const palace = (n: number, long = false): PalaceStructure => {
  const files = Array.from({ length: n }, (_, i) => ({
    path: long
      ? `archives/${'x'.repeat(60)}/${'y'.repeat(60)}/${'z'.repeat(60)}/${String(i).padStart(4, '0')}.md`
      : `global/entry-${String(i).padStart(4, '0')}.md`,
    layer: long ? 'archives' : 'legacy',
    bytes: 42,
    protectedRetention: false,
    alwaysLoaded: false,
    sourcesCount: 2,
  }))
  const s: PalaceStructure = {
    version: 1,
    revision: 'a'.repeat(40),
    configHash: input.expectedConfigHash,
    project: input.project,
    basis: 'committed-head',
    currentness: 'config-and-head-matched-at-final-checks',
    bodyInspection: 'not-requested',
    structureDigest: structureDigest(files),
    snapshotDigest: '',
    output: { total: n, returned: n, omitted: 0, truncated: false },
    files,
  }
  s.snapshotDigest = snapshotDigest(s)
  return s
}

test('Palace structure accepts only exact internal input and closed deeply validated replies', () => {
  validateInput('palaceStructure', input)
  assert.equal(engineRequestDeadline('palaceStructure'), undefined)
  for (const bad of [
    {},
    { project: 'project' },
    { ...input, root: '/private' },
    { ...input, revision: 'a'.repeat(40) },
    { ...input, expectedConfigHash: 'bad' },
  ])
    assert.throws(() => validateInput('palaceStructure', bad))
  validateReply('palaceStructure', input, palace(2))
  const mutations = [
    (s: any) => {
      s.root = '/private'
    },
    (s: any) => {
      s.files[0].body = 'PRIVATE'
    },
    (s: any) => {
      s.files[0].sources = ['PRIVATE']
    },
    (s: any) => {
      s.files[0].path = '../secret.md'
    },
    (s: any) => {
      s.files.reverse()
    },
    (s: any) => {
      s.files[0].bytes = -1
    },
    (s: any) => {
      s.files[0].protectedRetention = true
    },
    (s: any) => {
      s.output.omitted = 1
    },
    (s: any) => {
      s.configHash = 'c'.repeat(64)
    },
    (s: any) => {
      s.bodyInspection = 'complete'
    },
    (s: any) => {
      s.structureDigest = 'd'.repeat(64)
    },
    (s: any) => {
      s.revision = 'c'.repeat(40)
    },
  ]
  for (const mutate of mutations) {
    const s = palace(2)
    mutate(s)
    assert.throws(() => validateReply('palaceStructure', input, s))
  }
  for (const malformed of [
    (s: any) => {
      s.revision = ['a'.repeat(40)]
    },
    (s: any) => {
      s.structureDigest = ['d'.repeat(64)]
      s.output = { total: 3, returned: 2, omitted: 1, truncated: true }
    },
  ]) {
    const s: any = palace(2)
    malformed(s)
    s.snapshotDigest = snapshotDigest(s)
    assert.throws(() => validateReply('palaceStructure', input, JSON.parse(JSON.stringify(s))))
  }
})

test('Palace diagnostic copies certified structure and labels combined association non-atomic', () => {
  const c = context()
  const p = palace(2)
  Object.assign(c, { private: 'PRIVATE_EXTRA' })
  const d = buildPalaceDiagnostic(c, p)
  assert.doesNotMatch(JSON.stringify(d), /PRIVATE_/)
  p.files[0].path = 'mutated.md'
  c.binding.revision = 'c'.repeat(40)
  assert.equal(d.structure.files[0].path, 'global/entry-0000.md')
  assert.equal(d.context.binding.revision, 'a'.repeat(40))
  assert.equal(d.version, 2)
  assert.equal(d.replay, 'unsupported')
  assert.equal(d.consistency.atomic, false)
  assert.equal(d.consistency.committedSnapshot, 'owner-certified')
  assert.equal(d.consistency.invocationAssociation, 'observed-non-atomic')
})

test('Palace diagnostic bounds encoded JSON independently of upstream coverage', () => {
  for (const long of [false, true]) {
    const p = palace(128, long)
    const d = buildPalaceDiagnostic(context(), p)
    assert.ok(Buffer.byteLength(JSON.stringify(d)) <= 224 * 1024)
    assert.deepEqual(d.structure.upstreamOutput, p.output)
    assert.equal(d.structure.output.omitted, 128 - d.structure.files.length)
    // Metadata-only rows fit the existing 224 KiB diagnostic budget, including long paths.
    assert.equal(d.structure.files.length, 128)
  }
  assert.equal(buildPalaceDiagnostic(context(), palace(0)).structure.output.truncated, false)
  const p = palace(1)
  p.revision = 'c'.repeat(40)
  p.snapshotDigest = snapshotDigest(p)
  assert.throws(() => buildPalaceDiagnostic(context(), p), /revision mismatch/)
})

test('Palace protocol validates includeBodies, 128-entry metadata pages, batched bodies, and verify mode', () => {
  const revision = 'a'.repeat(40)
  const configHash = 'b'.repeat(64)
  const digestHex = 'c'.repeat(64)

  const structNoBodiesInput = { project: 'project', expectedConfigHash: configHash, includeBodies: false }
  const structBodiesInput = { project: 'project', expectedConfigHash: configHash, includeBodies: true }
  validateInput('palaceStructure', structNoBodiesInput)
  validateInput('palaceStructure', structBodiesInput)
  for (const badInclude of ['false', 0, null]) {
    assert.throws(() =>
      validateInput('palaceStructure', {
        project: 'project',
        expectedConfigHash: configHash,
        includeBodies: badInclude as unknown as boolean,
      }),
    )
  }

  const templateFile = palace(1).files[0]
  const noBodiesReply = palace(2)
  const withBodiesBase = palace(2)
  const withBodiesFiles = [
    {
      path: 'Core.md',
      layer: 'core',
      bytes: 42,
      protectedRetention: true,
      alwaysLoaded: true,
      sourcesCount: 2,
      body: 'x'.repeat(42),
      bodyTruncated: false,
    },
    {
      path: 'index.md',
      layer: 'index',
      bytes: 42,
      protectedRetention: false,
      alwaysLoaded: true,
      sourcesCount: 2,
      body: 'x'.repeat(42),
      bodyTruncated: false,
    },
  ]
  const withBodiesReply: PalaceStructure = {
    ...withBodiesBase,
    bodyInspection: 'bounded-committed-preview',
    structureDigest: structureDigest(withBodiesFiles),
    files: withBodiesFiles,
  }
  withBodiesReply.snapshotDigest = snapshotDigest(withBodiesReply)
  validateReply('palaceStructure', structNoBodiesInput, noBodiesReply)
  validateReply('palaceStructure', structBodiesInput, withBodiesReply)
  assert.throws(() => validateReply('palaceStructure', structBodiesInput, noBodiesReply))
  assert.throws(() => validateReply('palaceStructure', structNoBodiesInput, withBodiesReply))

  const metaInput = {
    project: 'project',
    expectedRevision: revision,
    expectedConfigHash: configHash,
    offset: 0,
  }
  validateInput('palaceExport', metaInput)
  const meta128 = Array.from({ length: 128 }, (_, i) => ({
    ...templateFile,
    path: `global/entry-${String(i).padStart(4, '0')}.md`,
  }))
  validateReply('palaceExport', metaInput, {
    revision,
    configHash,
    total: 200,
    files: meta128,
    nextOffset: 128,
  })
  assert.throws(() =>
    validateReply('palaceExport', metaInput, {
      revision,
      configHash,
      total: 200,
      files: [...meta128, { ...templateFile, path: 'global/entry-0128.md' }],
      nextOffset: 129,
    }),
  )

  const bodiesInput = {
    project: 'project',
    expectedRevision: revision,
    expectedConfigHash: configHash,
    offset: 0,
    characterOffset: 0,
    mode: 'bodies' as const,
  }
  validateInput('palaceExport', bodiesInput)
  assert.throws(() => validateInput('palaceExport', { ...bodiesInput, path: 'Core.md' }))
  assert.throws(() => validateInput('palaceExport', { ...metaInput, mode: 'other' as never }))

  validateReply('palaceExport', bodiesInput, {
    revision,
    configHash,
    total: 2,
    chunks: [
      {
        offset: 0,
        path: 'Core.md',
        hash: digestHex,
        characterOffset: 0,
        totalCharacters: 5,
        text: 'hello',
      },
      {
        offset: 1,
        path: 'index.md',
        hash: 'd'.repeat(64),
        characterOffset: 0,
        totalCharacters: 6,
        text: 'wo',
      },
    ],
    nextChunk: { offset: 1, characterOffset: 2 },
  })
  assert.throws(() =>
    validateReply('palaceExport', bodiesInput, {
      revision,
      configHash,
      total: 2,
      chunks: [
        {
          offset: 0,
          path: 'Core.md',
          hash: digestHex,
          characterOffset: 0,
          totalCharacters: 5,
          text: 'hello',
        },
        {
          offset: 2,
          path: 'index.md',
          hash: 'd'.repeat(64),
          characterOffset: 0,
          totalCharacters: 6,
          text: 'world!',
        },
      ],
    }),
  )
  assert.throws(() =>
    validateReply('palaceExport', bodiesInput, {
      revision,
      configHash,
      total: 2,
      chunks: [
        {
          offset: 0,
          path: 'Core.md',
          hash: digestHex,
          characterOffset: 0,
          totalCharacters: 200000,
          text: 'x'.repeat(193 * 1024),
        },
      ],
    }),
  )
  assert.throws(() =>
    validateReply('palaceExport', bodiesInput, {
      revision,
      configHash,
      total: 1,
      chunks: [],
      files: [],
    } as never),
  )

  const verifyInput = {
    project: 'project',
    expectedRevision: revision,
    expectedConfigHash: configHash,
    offset: 0,
    mode: 'verify' as const,
  }
  validateInput('palaceExport', verifyInput)
  assert.throws(() => validateInput('palaceExport', { ...verifyInput, offset: 1 }))
  assert.throws(() => validateInput('palaceExport', { ...verifyInput, path: 'Core.md' }))
  assert.throws(() => validateInput('palaceExport', { ...verifyInput, characterOffset: 0 }))

  validateReply('palaceExport', verifyInput, {
    revision,
    configHash,
    total: 2,
    ledgerDigest: digestHex,
    exportDigest: 'd'.repeat(64),
    historyAvailable: true,
  })
  validateReply('palaceExport', verifyInput, {
    revision,
    configHash,
    total: 2,
    ledgerDigest: digestHex,
    exportDigest: 'd'.repeat(64),
    historyAvailable: false,
  })
  assert.throws(() =>
    validateReply('palaceExport', verifyInput, {
      revision,
      configHash,
      total: 2,
      ledgerDigest: digestHex,
      exportDigest: 'd'.repeat(64),
      historyAvailable: 'yes' as unknown as boolean,
    }),
  )
  assert.throws(() =>
    validateReply('palaceExport', verifyInput, {
      revision,
      configHash,
      total: 2,
      ledgerDigest: digestHex,
      exportDigest: 'd'.repeat(64),
      historyAvailable: true,
      chunks: [],
    }),
  )
})
