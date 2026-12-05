import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import {
  formatOfflineProgress,
  offlineProgressPhases,
  parseOfflineProgress,
} from '../lib/agent-memory/offline-bootstrap.ts'

const secret = 'SYNTHETIC_PRIVATE_PAYLOAD_NOT_FOR_DIAGNOSTICS'
test('offline entry diagnostics contain fixed codes/stages only; only apply warns about deletion', () => {
  for (const action of ['--inspect', '--apply']) {
    const result = spawnSync(
      process.execPath,
      ['scripts/cli/memory-maintenance.mjs', '--reset', action, secret],
      {
        encoding: 'utf8',
        timeout: 30000,
      },
    )
    assert.equal(result.status, 1)
    const [diagnostic] = result.stderr.trim().split('\n')
    assert.deepEqual(JSON.parse(diagnostic), {
      diagnostic: 'mahiro-offline-cli-v1',
      stage: 'arguments',
      code: 'operator-refused',
    })
    assert.equal(result.stderr.includes(secret), false)
    assert.equal(result.stdout, '')
    assert.equal(result.stderr.includes('partially deleted'), action === '--apply')
  }
  const native = spawnSync(process.execPath, ['lib/bootstrap-native.mjs'], {
    encoding: 'utf8',
    timeout: 30000,
    env: { ...process.env, MAHIRO_BOOTSTRAP_REQUEST: secret },
  })
  assert.equal(native.status, 1)
  assert.equal(native.stdout, '')
  assert.deepEqual(JSON.parse(native.stderr), {
    diagnostic: 'mahiro-offline-native-v1',
    stage: 'request',
    code: 'native-failure',
  })
})

test('offline progress parser and formatter enforce a closed payload-free schema', () => {
  for (const phase of offlineProgressPhases) {
    assert.deepEqual(parseOfflineProgress({ phase }), { phase })
    assert.deepEqual(
      parseOfflineProgress(
        { progress: 'mahiro-offline-progress-v1', phase, completed: 0, total: 131072 },
        true,
      ),
      { phase, completed: 0, total: 131072 },
    )
  }
  assert.equal(parseOfflineProgress(null), undefined)
  assert.equal(parseOfflineProgress([]), undefined)
  assert.equal(parseOfflineProgress('inspecting'), undefined)
  assert.equal(parseOfflineProgress({ phase: 'inspecting', path: secret }), undefined)
  assert.equal(
    parseOfflineProgress({ progress: 'mahiro-offline-progress-v1', phase: 'inspecting' }),
    undefined,
  )
  assert.equal(parseOfflineProgress({ phase: 'inspecting' }, true), undefined)
  assert.equal(parseOfflineProgress({ progress: 'other', phase: 'inspecting' }, true), undefined)
  assert.equal(parseOfflineProgress({ phase: 'unknown-phase' }), undefined)
  assert.equal(parseOfflineProgress({ phase: 'inspecting', completed: -1 }), undefined)
  assert.equal(parseOfflineProgress({ phase: 'inspecting', total: 1.5 }), undefined)
  assert.equal(parseOfflineProgress({ phase: 'inspecting', completed: 131073 }), undefined)
  assert.equal(parseOfflineProgress({ phase: 'inspecting', completed: '5' }), undefined)
  assert.equal(
    formatOfflineProgress({ phase: 'inspecting', completed: 50, total: 100 }),
    '[offline-maintenance] inspecting 50/100 (50%)',
  )
  assert.equal(
    formatOfflineProgress({ phase: 'inspecting', completed: 42 }),
    '[offline-maintenance] inspecting 42 entries',
  )
  assert.equal(formatOfflineProgress({ phase: 'certifying' }), '[offline-maintenance] certifying')
})
