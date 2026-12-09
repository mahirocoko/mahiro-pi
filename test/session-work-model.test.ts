import assert from 'node:assert/strict'
import { test } from 'node:test'
import { emptyTasks, reduceTasks, taskProjection, type Task } from '../lib/session-work/task-model.ts'
import { label } from '../lib/session-work/view.ts'

const task = (id: string, blockedBy: string[] = []): Task => ({
  id,
  revision: 1,
  subject: id,
  description: '',
  owner: '',
  metadata: {},
  blockedBy,
  status: 'pending',
  completedTurn: null,
})

test('task dependency cycles reject without mutating the original; removal cleans reciprocal projections', () => {
  let state = reduceTasks(emptyTasks(), { kind: 'put', task: task('a') })
  state = reduceTasks(state, { kind: 'put', task: task('b', ['a']) })
  const before = structuredClone(state)
  assert.throws(
    () => reduceTasks(state, { kind: 'put', task: { ...task('a', ['b']), revision: 2 } }),
    /cycle/,
  )
  assert.deepEqual(state, before)
  assert.deepEqual(taskProjection(state, state.tasks[0]!).blocks, ['b'])
  const next = reduceTasks(state, { kind: 'delete', id: 'a' })
  assert.deepEqual(next.tasks[0]?.blockedBy, [])
  assert.equal(next.tasks[0]?.revision, 2)
})

test('clear and four-turn expiration clean dependency edges and invalidate affected revisions', () => {
  for (const operation of ['clear', 'expire']) {
    let state = reduceTasks(emptyTasks(), {
      kind: 'put',
      task: { ...task('a'), status: 'completed', completedTurn: 0 },
    })
    state = reduceTasks(state, { kind: 'put', task: task('b', ['a']) })
    if (operation === 'clear') state = reduceTasks(state, { kind: 'clear-completed' })
    else {
      state = reduceTasks(state, { kind: 'config', config: { ...state.config, retention: 'four-turns' } })
      for (let i = 0; i < 3; i++) state = reduceTasks(state, { kind: 'tick' })
      assert.equal(state.tasks.length, 2)
      state = reduceTasks(state, { kind: 'tick' })
    }
    assert.equal(state.tasks.length, 1)
    assert.deepEqual(state.tasks[0]?.blockedBy, [])
    assert.equal(state.tasks[0]?.revision, 2)
  }
})

test('labels retain Thai/CJK/ZWJ graphemes, remove terminal controls and bound visible data', () => {
  assert.equal(label('ภาษาไทย 中文 👩‍👩‍👧‍👦'), 'ภาษาไทย 中文 👩‍👩‍👧‍👦')
  assert.equal(label('👩‍👩‍👧‍👦x', 1), '👩‍👩‍👧‍👦')
  assert.equal(label('\x1b[31mred\x1b[0m\ntext'), 'red text')
  assert.equal(
    Array.from(new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(label('界'.repeat(1000))))
      .length,
    180,
  )
})
