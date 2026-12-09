import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Task } from '../lib/session-work/task-model.ts'
import { sessionWorkFixture } from './session-work-fixture.ts'

const idOf = (value: Record<string, unknown>) => {
  assert.equal(typeof value.id, 'string')
  return value.id as string
}
const tasksOf = (value: Record<string, unknown>) => {
  assert.ok(Array.isArray(value.tasks))
  return value.tasks as Task[]
}

test('actual in-memory manager reload preserves branch journal with fresh factories and no session file', async () => {
  const f = await sessionWorkFixture({ memory: true })
  try {
    const task = await f.invoke('mh_task_create', { subject: 'in-memory journal step' })
    const beforeTasks = tasksOf(await f.invoke('mh_task_list'))
    const journalIds = f.runtime.session.sessionManager
      .getBranch()
      .filter((entry) => entry.type === 'custom')
      .map((entry) => entry.id)
    const manager = f.runtime.session.sessionManager
    const factories = f.factories
    assert.equal(manager.isPersisted(), false)
    assert.equal(manager.getSessionFile(), undefined)
    assert.equal(f.runtime.session.sessionFile, undefined)
    await f.runtime.session.reload()
    assert.equal(f.runtime.session.sessionManager, manager)
    assert.ok(f.factories > factories, 'real reload creates fresh extension factories')
    assert.equal(manager.isPersisted(), false)
    assert.equal(manager.getSessionFile(), undefined)
    assert.equal(f.runtime.session.sessionFile, undefined)
    assert.deepEqual(tasksOf(await f.invoke('mh_task_list')), beforeTasks)
    assert.equal(idOf(task), beforeTasks[0]?.id)
    assert.deepEqual(
      f.runtime.session.sessionManager
        .getBranch()
        .filter((entry) => entry.type === 'custom')
        .map((entry) => entry.id),
      journalIds,
    )
    assert.deepEqual(f.errors, [])
  } finally {
    await f.dispose()
  }
})

test('actual fork cutoff excludes later task operations and child changes leave parent intact', async () => {
  const f = await sessionWorkFixture()
  try {
    const task = await f.invoke('mh_task_create', { subject: 'before cutoff' })
    const id = idOf(task)
    await f.textTurn('FORK CUTOFF before excluded operations')
    const cutoff = f.runtime.session.sessionManager
      .getBranch()
      .filter((entry) => entry.type === 'message' && entry.message.role === 'user')
      .at(-1)
    assert.ok(cutoff)
    await f.invoke('mh_task_update', { id, expected_revision: 1, status: 'completed' })
    const later = await f.invoke('mh_task_create', { subject: 'excluded later task' })
    const parentTasks = tasksOf(await f.invoke('mh_task_list'))
    const parentPath = f.runtime.session.sessionFile
    const parentManager = f.runtime.session.sessionManager
    assert.ok(parentPath)
    await f.runtime.fork(cutoff.id, { position: 'at' })
    assert.notEqual(f.runtime.session.sessionManager, parentManager)
    const forkTasks = tasksOf(await f.invoke('mh_task_list'))
    assert.equal(forkTasks.length, 1)
    assert.equal(forkTasks[0]?.id, id)
    assert.equal(forkTasks[0]?.revision, 1)
    assert.equal(forkTasks[0]?.status, 'pending')
    assert.equal(
      forkTasks.some((step) => step.id === idOf(later)),
      false,
    )
    await f.invoke('mh_task_update', { id, expected_revision: 1, subject: 'child-only change' })
    await f.runtime.switchSession(parentPath)
    assert.deepEqual(tasksOf(await f.invoke('mh_task_list')), parentTasks)
    assert.deepEqual(f.errors, [])
  } finally {
    await f.dispose()
  }
})

test('pending task text save after actual reload preserves task/composer and avoids retired UI notification', async () => {
  const f = await sessionWorkFixture()
  try {
    const composer = structuredClone(f.composer)
    const created = await f.invoke('mh_task_create', {
      subject: 'original task title',
      description: 'original description',
    })
    const beforeTasks = tasksOf(await f.invoke('mh_task_list'))
    f.inputs.push('stale saved title', 'stale saved description')
    const held = f.holdUI('input', 'stale saved description')
    const pending = f.command('mh-todos', [idOf(created), 'Edit text'])
    await held.entered
    const manager = f.runtime.session.sessionManager
    const factories = f.factories
    const entriesBeforeSave = f.runtime.session.sessionManager
      .getBranch()
      .filter((entry) => entry.type === 'custom').length
    await f.runtime.session.reload()
    assert.equal(f.runtime.session.sessionManager, manager)
    assert.ok(f.factories > factories)
    held.release()
    await pending
    assert.equal(
      f.runtime.session.sessionManager.getBranch().filter((entry) => entry.type === 'custom').length,
      entriesBeforeSave,
      'stale task save appends nothing',
    )
    assert.deepEqual(tasksOf(await f.invoke('mh_task_list')), beforeTasks)
    assert.equal(f.inputs.length, 0, 'both public task text inputs were consumed')
    assert.deepEqual(f.composer, composer)
    assert.equal(f.composerTouches, 0)
    assert.deepEqual(f.errors, [])
    await f.command('mh-todos', [idOf(created), 'Dependencies', 'Done'])
    assert.deepEqual(tasksOf(await f.invoke('mh_task_list')), beforeTasks)
    assert.deepEqual(f.errors, [])
  } finally {
    await f.dispose()
  }
})

test('task panel targets the requested row and toggles dependencies without manual ID entry', async () => {
  const f = await sessionWorkFixture()
  try {
    const first = await f.invoke('mh_task_create', { subject: 'First selectable step' })
    const second = await f.invoke('mh_task_create', { subject: 'Second selectable step' })
    const firstId = idOf(first)
    const secondId = idOf(second)
    await f.command('mh-todos', [secondId, 'Dependencies', `○ ${firstId}`, 'Done'])
    assert.deepEqual((await f.invoke('mh_task_get', { id: secondId })).blockedBy, [firstId])
    assert.deepEqual((await f.invoke('mh_task_get', { id: firstId })).blockedBy, [])
    await f.command('mh-todos', [secondId, 'Dependencies', `✓ ${firstId}`, 'Done'])
    assert.deepEqual((await f.invoke('mh_task_get', { id: secondId })).blockedBy, [])
    assert.deepEqual(f.errors, [])
  } finally {
    await f.dispose()
  }
})

test('real SDK core CRUD, revision/dependencies and branch-local reload/fork/resume/new', async () => {
  const f = await sessionWorkFixture()
  try {
    assert.deepEqual(f.runtime.session.getActiveToolNames().sort(), [
      'mh_task_create',
      'mh_task_get',
      'mh_task_list',
      'mh_task_update',
    ])
    const a = await f.invoke('mh_task_create', {
        subject: 'A ภาษาไทย 👩‍👩‍👧‍👦',
        metadata: { keep: 'one', drop: 'two' },
      }),
      id = idOf(a)
    const b = await f.invoke('mh_task_create', { subject: 'B dependent' }),
      bid = idOf(b)
    await f.invoke('mh_task_update', { id: bid, expected_revision: 1, blockedBy: [id] })
    const started = await f.invoke('mh_task_update', { id: bid, expected_revision: 2, status: 'in_progress' })
    assert.match(String(started.warning), /Manual start/)
    await f.invoke('mh_task_update', {
      id,
      expected_revision: 1,
      status: 'completed',
      metadata: { drop: null },
      owner: 'fixture',
    })
    await f.invoke('mh_task_update', { id, expected_revision: 1, subject: 'stale overwrite' }, true)
    assert.deepEqual((await f.invoke('mh_task_get', { id })).metadata, { keep: 'one' })
    const before = tasksOf(await f.invoke('mh_task_list'))
    const parentPath = f.runtime.session.sessionFile
    assert.ok(parentPath)
    const manager = f.runtime.session.sessionManager,
      generation = f.factories
    await f.runtime.session.reload()
    assert.equal(f.runtime.session.sessionManager, manager)
    assert.ok(f.factories > generation)
    assert.deepEqual(tasksOf(await f.invoke('mh_task_list')), before)
    const entry = f.runtime.session.sessionManager
      .getBranch()
      .filter((e) => e.type === 'message' && e.message.role === 'user')
      .at(-1)
    assert.ok(entry)
    await f.runtime.fork(entry.id, { position: 'at' })
    assert.notEqual(f.runtime.session.sessionManager, manager)
    assert.deepEqual(
      tasksOf(await f.invoke('mh_task_list')),
      before,
      'actual fork inherits branch journal without seeding',
    )
    await f.invoke('mh_task_update', { id, expected_revision: 2, status: 'pending' })
    await f.invoke('mh_task_update', { id, expected_revision: 3, delete: true })
    assert.deepEqual((await f.invoke('mh_task_get', { id: bid })).blockedBy, [])
    await f.runtime.switchSession(parentPath)
    assert.deepEqual(tasksOf(await f.invoke('mh_task_list')), before, 'parent independent of fork edits')
    await f.runtime.newSession()
    assert.deepEqual(tasksOf(await f.invoke('mh_task_list')), [])
    assert.deepEqual(f.errors, [])
  } finally {
    await f.dispose()
  }
})

test('real SDK commands, transient reminders, never/four-native-turn retention and immediate new batch', async () => {
  const f = await sessionWorkFixture()
  try {
    const first = await f.invoke('mh_task_create', { subject: 'retention never' }),
      id = idOf(first)
    await f.invoke('mh_task_update', { id, expected_revision: 1, status: 'completed' })
    for (let i = 0; i < 5; i++) await f.textTurn()
    assert.equal(tasksOf(await f.invoke('mh_task_list')).length, 1)
    f.inputs.push('manual title')
    await f.command('mh-todos', ['Create step'])
    const todos = tasksOf(await f.invoke('mh_task_list'))
    assert.equal(todos.length, 2)
    const manual = todos.find((task) => task.subject === 'manual title')
    assert.ok(manual)
    await f.command('mh-todos', [manual.id, 'in_progress'])
    assert.equal(
      tasksOf(await f.invoke('mh_task_list')).find((task) => task.id === manual.id)?.status,
      'in_progress',
    )
    await f.command('mh-todos', [manual.id, 'pending'])
    assert.equal(tasksOf(await f.invoke('mh_task_list')).find((task) => task.id === manual.id)?.revision, 3)
    await f.command('mh-todos', ['Retention', 'four-turns'])
    await f.command('mh-todos', ['Clear completed'])
    const second = tasksOf(await f.invoke('mh_task_list'))[0]
    assert.ok(second)
    await f.invoke('mh_task_update', {
      id: second.id,
      expected_revision: second.revision,
      status: 'completed',
    })
    // No idle/text prompts between settlement and next explicit create.
    await f.invoke('mh_task_create', { subject: 'immediate settled next batch' })
    let tasks = tasksOf(await f.invoke('mh_task_list'))
    assert.equal(tasks.length, 1)
    assert.equal(tasks[0]?.subject, 'immediate settled next batch')
    const next = tasks[0]
    assert.ok(next)
    await f.invoke('mh_task_update', { id: next.id, expected_revision: 1, status: 'completed' })
    // Final post-tool assistant turn counts as the first native turn after completion.
    for (let i = 0; i < 3; i++) await f.textTurn()
    assert.deepEqual(tasksOf(await f.invoke('mh_task_list')), [])
    const reminderTask = await f.invoke('mh_task_create', { subject: 'reminder data <do not execute>' })
    await f.invoke('mh_task_update', { id: idOf(reminderTask), expected_revision: 1, status: 'in_progress' })
    await f.command('mh-todos', ['Reminders', 'on'])
    let seen = false
    f.faux.setResponses([
      (context) => {
        seen = JSON.stringify(context.messages).includes('Session tracking reminder')
        return f.ai.fauxAssistantMessage('reminder request observed')
      },
    ])
    await f.runtime.session.prompt('next request')
    assert.equal(seen, true)
    assert.equal(
      JSON.stringify(f.runtime.session.sessionManager.getBranch()).includes('Session tracking reminder'),
      false,
      'request-only reminder not journaled',
    )
    assert.deepEqual(f.errors, [])
  } finally {
    await f.dispose()
  }
})

test('pending-only reminders use actual native non-task turns, suppress repeats and reset on tracking use', async () => {
  const f = await sessionWorkFixture()
  try {
    await f.invoke('mh_task_create', { subject: 'pending-only reminder' })
    await f.command('mh-todos', ['Reminders', 'on'])
    const observed: boolean[] = []
    const request = async () => {
      f.faux.setResponses([
        (context) => {
          observed.push(JSON.stringify(context.messages).includes('Session tracking reminder'))
          return f.ai.fauxAssistantMessage('ordinary non-task response')
        },
      ])
      await f.runtime.session.prompt('ordinary non-task request')
    }
    for (let i = 0; i < 4; i++) await request()
    assert.deepEqual(observed, [false, false, true, false])
    await f.invoke('mh_task_list')
    await request()
    assert.equal(observed.at(-1), false, 'tracking-tool use resets the reminder gap')
    assert.equal(
      JSON.stringify(f.runtime.session.sessionManager.getBranch()).includes('Session tracking reminder'),
      false,
    )
    assert.deepEqual(f.errors, [])
  } finally {
    await f.dispose()
  }
})

test('public widget factories bound narrow Thai/CJK/ZWJ rows and respect off/empty views', async () => {
  const f = await sessionWorkFixture()
  try {
    assert.equal(f.widgets.size, 0)
    const ids: string[] = []
    for (let i = 0; i < 7; i++) {
      const created = await f.invoke('mh_task_create', { subject: `ขั้นตอน ${i} 中文 👩‍👩‍👧‍👦 `.repeat(10) })
      ids.push(idOf(created))
    }
    await f.command('mh-todos', ['View mode', 'compact'])
    const tasks = f.widgets.get('mahiro-session-tasks')
    assert.ok(tasks)
    const taskRows = tasks.render(120).map(f.tui.stripTerminalSequences)
    assert.match(taskRows.join('\n'), /● Todos \(0\/7\)/)
    assert.equal(taskRows.filter((line) => line.includes('○ ขั้นตอน')).length, 5, 'compact: five open')
    assert.match(taskRows.join('\n'), /2 more · \/mh-todos/)
    await f.invoke('mh_task_update', { id: ids[0], expected_revision: 1, status: 'completed' })
    await f.invoke('mh_task_update', { id: ids[1], expected_revision: 1, status: 'completed' })
    await f.invoke('mh_task_update', { id: ids[2], expected_revision: 1, status: 'in_progress' })
    const currentTasks = f.widgets.get('mahiro-session-tasks')
    assert.ok(currentTasks)
    const currentRows = currentTasks.render(120).map(f.tui.stripTerminalSequences)
    assert.equal(currentRows.filter((line) => line.includes('✓ ขั้นตอน')).length, 2)
    assert.match(currentRows.join('\n'), /◐ ขั้นตอน 2/)
    for (const width of [1, 2, 12, 24, 48, 80, 120])
      for (const line of currentTasks.render(width)) assert.ok(f.tui.visibleWidth(line) <= width)
    await f.command('mh-todos', ['View mode', 'off'])
    assert.equal(f.widgets.has('mahiro-session-tasks'), false)
    assert.equal(f.composerTouches, 0)
    assert.deepEqual(f.errors, [])
  } finally {
    await f.dispose()
  }
})
