import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { classifySourceTests, resolveConcurrency } from '../scripts/checks/check-source.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

test('resolveConcurrency respects MAHIRO_PI_TEST_CONCURRENCY and bounded defaults', () => {
  assert.deepEqual(resolveConcurrency({ MAHIRO_PI_TEST_CONCURRENCY: '1' }, 12), {
    mode: 'serial',
    total: 1,
    isolated: 1,
  })
  assert.deepEqual(resolveConcurrency({ MAHIRO_PI_TEST_CONCURRENCY: '4' }, 12), {
    mode: 'two-lane',
    total: 4,
    isolated: 3,
  })
  assert.deepEqual(resolveConcurrency({}, 12), {
    mode: 'two-lane',
    total: 6,
    isolated: 5,
  })
  assert.deepEqual(resolveConcurrency({}, 2), {
    mode: 'serial',
    total: 1,
    isolated: 1,
  })
  for (const invalid of ['0', '-2', 'abc', '65']) {
    assert.throws(() => resolveConcurrency({ MAHIRO_PI_TEST_CONCURRENCY: invalid }, 12), /Invalid/)
  }
})

test('classifySourceTests partitions all source tests into serial stateLane and LPT isolatedLane', () => {
  const { allFiles, stateLane, isolatedLane } = classifySourceTests(root)
  assert.ok(allFiles.length > 100)
  assert.equal(stateLane.length + isolatedLane.length, allFiles.length)
  assert.equal(new Set([...stateLane, ...isolatedLane]).size, allFiles.length)
  for (const stateFile of [
    'test/candidate-isolation.test.ts',
    'test/evidence-store.test.ts',
    'test/evidence-git.test.ts',
    'test/bootstrap.test.ts',
    'test/install-ready.test.ts',
    'test/first-use-sdk.test.ts',
    'test/first-use-workers-sdk.test.ts',
  ]) {
    assert.ok(stateLane.includes(stateFile), `expected stateLane to include ${stateFile}`)
    assert.ok(!isolatedLane.includes(stateFile), `expected isolatedLane to exclude ${stateFile}`)
  }
  const heavyIndices = [
    'test/offline-maintenance.test.ts',
    'test/agent-memory-engine.test.ts',
    'test/offline-draft-archive.test.ts',
  ].map((file) => {
    const index = isolatedLane.indexOf(file)
    assert.ok(index >= 0, `expected isolatedLane to include ${file}`)
    return index
  })
  assert.deepEqual(heavyIndices, [0, 1, 2], 'heaviest isolated suites start first (LPT order)')
  const lightIndex = isolatedLane.indexOf('test/check-source.test.ts')
  assert.ok(lightIndex > heavyIndices[2], 'fast isolated tests queue after heavy suites')
})
