import { expect, mock, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'
import type { On } from 'claude-code'

const PANE = {
  plugin: 'turn-diff',
  component: 'Pane',
  requestId: 'turn-diff',
  props: {
    title: '本轮变更',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 30 },
    view: {},
  },
} as const

const END = { answer: 'done', durationMs: 5, isAborted: false, reason: 'answer' } as const

const A = '/repo/src/a.ts'
/** Twenty lines, `line 1` to `line 20`, with `swaps` in place of some. */
const body = (swaps: Record<number, string> = {}): string =>
  Array.from({ length: 20 }, (_, i) => `${swaps[i + 1] ?? `line ${i + 1}`}\n`).join('')

/** The hunk an edit of line `at` leaves: the line, and three on either side. */
const swap = (lines: readonly string[], at: number, text: string) => {
  const from = Math.max(1, at - 3)
  const to = Math.min(lines.length, at + 3)

  return {
    oldStart: from,
    oldLines: to - from + 1,
    newStart: from,
    newLines: to - from + 1,
    lines: [
      ...lines.slice(from - 1, at - 1).map(line => ` ${line}`),
      `-${lines[at - 1] ?? ''}`,
      `+${text}`,
      ...lines.slice(at, to).map(line => ` ${line}`),
    ],
  }
}

// The engine and a disk in memory: the tools write it as the real ones do,
// and so do the plugin's own write and the `rm` it deletes a file with.
const world = (on: On) => {
  const files = new Map<string, string>()
  const writes: string[] = []
  const toasts: string[] = []
  const contexts: (readonly string[] | undefined)[] = []
  let result: unknown = {}

  mock.clock(on, { now: 1_000 })
  on('command.register', () => ({ value: { command: 'turn-diff' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: '/repo' }))
  on('session.root', () => ({ value: '/repo' }))
  on('session.machine', () => ({
    value: {
      sysname: 'Darwin',
      release: '24.1.0',
      machine: 'arm64',
      packageManagers: [],
      runtimes: [],
    },
  }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('tool.call', () => ({ result }))
  on('prompt.submit', (_, e) => {
    contexts.push(e.context)

    return { text: e.text }
  })
  on('fs.stat', (_, e) => {
    const text = files.get(e.path)

    if (text === undefined) {
      throw new Error('ENOENT')
    }

    return { value: { kind: 'file', size: text.length, mtimeMs: 0, isLink: false } }
  })
  on('fs.exists', (_, e) => ({ value: files.has(e.path) }))
  on('fs.read', (_, e) => ({ value: files.get(e.path) ?? '' }))
  on('fs.write', (_, e) => {
    files.set(e.path, e.text)
    writes.push(e.path)

    return { value: undefined }
  })
  on('process.run', (_, e) => {
    if (e.argv[0] === 'rm') {
      files.delete(String(e.argv.at(-1)))
    }

    return {
      value: {
        exitCode: 0,
        stdout: '',
        stderr: '',
        isStdoutTruncated: false,
        isStderrTruncated: false,
      },
    }
  })
  on('ui.toast', (_, e) => {
    toasts.push(e.text)

    return { value: undefined }
  })

  return {
    files,
    writes,
    toasts,
    contexts,
    give: (value: unknown) => {
      result = value
    },
  }
}

type World = ReturnType<typeof world>
type Engine = Parameters<TestBody>[0]

/** An Edit swapping whole lines of a file, each far enough from the next. */
const edit = async (
  $: Engine,
  w: World,
  path: string,
  swaps: Record<number, string>,
) => {
  const text = w.files.get(path) ?? ''
  const lines = text.split('\n').slice(0, -1)

  w.files.set(path, lines.map((line, i) => `${swaps[i + 1] ?? line}\n`).join(''))
  w.give({
    filePath: path,
    originalFile: text,
    structuredPatch: Object.entries(swaps).map(([at, to]) =>
      swap(lines, Number(at), to),
    ),
  })
  await $.tool.call({ tool: 'Edit', file_path: path, old_string: 'x', new_string: 'y' })
}

/** A prompt as the person's Enter sends it. */
const say = ($: Engine, text: string) =>
  $.prompt.submit({ text, wait: false, origin: { kind: 'composer' } })

const begin = async ($: Engine, turnId: string, text: string) => {
  await $.turn.start({ text, turnId })
}

type Ui = {
  press: (query: { key: string }) => Promise<unknown>
  find: (query: {
    key?: string
    type?: string
    text?: string | RegExp
  }) => Promise<{ text: string; props: Record<string, unknown> } | undefined>
}

/** The two presses every undo and redo takes: the button, then the confirm. */
const twice = async (ui: Ui, key: string) => {
  await ui.press({ key })
  await ui.press({ key: 'confirm' })
}

const has = async (ui: Ui, key: string): Promise<boolean> =>
  (await ui.find({ key })) !== undefined

test('a hunk, a call, a file and a turn are undone and put back, each at a second press', async ($, on) => {
  const w = world(on)
  w.files.set(A, body())
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  await begin($, 't1', '改三处，再建一个文件')
  await edit($, w, A, { 2: 'LINE 2', 15: 'LINE 15' })
  await edit($, w, A, { 8: 'LINE 8' })
  w.files.set('/repo/new.md', 'one\ntwo\n')
  w.give({
    type: 'create',
    filePath: '/repo/new.md',
    content: 'one\ntwo\n',
    structuredPatch: [],
    originalFile: null,
  })
  await $.tool.call({ tool: 'Write', file_path: '/repo/new.md', content: 'one\ntwo\n' })
  await $.turn.complete({ ...END, turnId: 't1' })

  const after = body({ 2: 'LINE 2', 8: 'LINE 8', 15: 'LINE 15' })
  expect(w.files.get(A)).toBe(after)

  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })

    // Each level has its own control, and the smallest unit only one: a file
    // of one call with one hunk is undone on its own bar.
    for (const key of ['turn', 'file-0', 'seg-0-0', 'seg-0-1', 'hunk-0-0-0', 'hunk-0-0-1', 'file-1']) {
      expect(await has(ui, `undo-${key}`)).toBe(true)
      expect(await has(ui, `redo-${key}`)).toBe(false)
    }

    expect(await has(ui, 'undo-hunk-0-1-0')).toBe(false)
    expect(await has(ui, 'undo-seg-1-0')).toBe(false)

    // The first press only asks: nothing is written, and a cancel leaves it so.
    w.writes.length = 0
    await ui.press({ key: 'undo-hunk-0-0-1' })
    expect((await ui.find({ type: 'Text', text: /^确认/ }))?.text).toBe(
      '确认撤回 a.ts 的这一块改动？共 1 块',
    )
    await ui.press({ key: 'cancel' })
    expect(await has(ui, 'confirm')).toBe(false)
    expect(w.files.get(A)).toBe(after)
    expect(w.writes).toHaveLength(0)

    // One hunk: line 15 goes back, the other two changes stand.
    await twice(ui, 'undo-hunk-0-0-1')
    expect(w.files.get(A)).toBe(body({ 2: 'LINE 2', 8: 'LINE 8' }))
    expect(w.toasts.at(-1)).toBe('已撤回 1 块改动')
    expect(await has(ui, 'undo-hunk-0-0-1')).toBe(false)
    expect(await has(ui, 'redo-hunk-0-0-1')).toBe(true)
    expect((await ui.find({ type: 'Text', text: /块$/ }))?.text).toBe('· 已撤回 1/4 块')

    // And comes back.
    await twice(ui, 'redo-hunk-0-0-1')
    expect(w.files.get(A)).toBe(after)
    expect(w.toasts.at(-1)).toBe('已重新应用 1 块改动')

    // One call's change, then the rest of the file.
    await twice(ui, 'undo-seg-0-1')
    expect(w.files.get(A)).toBe(body({ 2: 'LINE 2', 15: 'LINE 15' }))
    await twice(ui, 'undo-file-0')
    expect(w.files.get(A)).toBe(body())
    expect(await has(ui, 'undo-file-0')).toBe(false)
    expect(await has(ui, 'redo-file-0')).toBe(true)

    // The whole turn: what is left of it is the new file, which is deleted.
    await ui.press({ key: 'undo-turn' })
    expect((await ui.find({ type: 'Text', text: /^确认/ }))?.text).toBe(
      '确认撤回本轮的全部改动？共 1 块',
    )
    await ui.press({ key: 'confirm' })
    expect(w.files.has('/repo/new.md')).toBe(false)
    expect(await has(ui, 'undo-turn')).toBe(false)

    // Put back, every file is as the turn left it.
    await twice(ui, 'redo-turn')
    expect(w.files.get(A)).toBe(after)
    expect(w.files.get('/repo/new.md')).toBe('one\ntwo\n')
    expect(w.toasts.at(-1)).toBe('已重新应用 4 块改动')
    expect(await has(ui, 'redo-turn')).toBe(false)
    await ui.unmount()
  }
})

test('turns that changed the same lines are undone newest first, put back oldest first', async ($, on) => {
  const w = world(on)
  w.files.set(A, body())
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  await begin($, 't1', '第一轮')
  await edit($, w, A, { 8: 'A8' })
  await $.turn.complete({ ...END, turnId: 't1' })
  // The second turn's hunk has the first's line among those around it.
  await begin($, 't2', '第二轮')
  await edit($, w, A, { 9: 'B9' })
  await $.turn.complete({ ...END, turnId: 't2' })

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const held = async () =>
    (await ui.find({ type: 'Text', text: /^· .*：/ }))?.text

  // The older turn first: its lines are not as it left them, so nothing is
  // offered but the reason, which names the turn in the way.
  await ui.press({ key: 'prev' })
  await ui.press({ key: 'undo-turn' })
  expect((await ui.find({ type: 'Text', text: /^无法/ }))?.text).toBe(
    '无法撤回本轮的全部改动',
  )
  expect(await held()).toBe('· src/a.ts：之后「第二轮」又改了这里，请先撤回后者')
  expect(await has(ui, 'confirm')).toBe(false)
  expect((await ui.find({ key: 'cancel' }))?.props.label).toBe('知道了')
  await ui.press({ key: 'cancel' })
  expect(w.files.get(A)).toBe(body({ 8: 'A8', 9: 'B9' }))

  // Newest first works.
  await ui.press({ key: 'next' })
  await twice(ui, 'undo-turn')
  expect(w.files.get(A)).toBe(body({ 8: 'A8' }))
  await ui.press({ key: 'prev' })
  await twice(ui, 'undo-turn')
  expect(w.files.get(A)).toBe(body())

  // Putting back runs the other way: the newer rests on the older.
  await ui.press({ key: 'next' })
  await ui.press({ key: 'redo-turn' })
  expect(await held()).toBe(
    '· src/a.ts：它建立在「第一轮」之上，而后者还处于撤回状态，请先重新应用后者',
  )
  expect(await has(ui, 'confirm')).toBe(false)
  await ui.press({ key: 'cancel' })

  await ui.press({ key: 'prev' })
  await twice(ui, 'redo-turn')
  await ui.press({ key: 'next' })
  await twice(ui, 'redo-turn')
  expect(w.files.get(A)).toBe(body({ 8: 'A8', 9: 'B9' }))
  await ui.unmount()
})

test('a hunk changed by hand is not blamed on a later change elsewhere in the file', async ($, on) => {
  const w = world(on)
  w.files.set(A, body())
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  await begin($, 't1', '第一轮')
  await edit($, w, A, { 2: 'A2' })
  await edit($, w, A, { 12: 'A12' })
  await $.turn.complete({ ...END, turnId: 't1' })
  // Later changes to the same file, none of them near line 2.
  await begin($, 't2', '第二轮')
  await edit($, w, A, { 18: 'B18' })
  await $.turn.complete({ ...END, turnId: 't2' })
  w.files.set(A, body({ 2: 'HAND', 12: 'A12', 18: 'B18' }))

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'prev' })
  await ui.press({ key: 'undo-seg-0-0' })
  // Undoing what came later would not bring the line back: nothing is named.
  expect((await ui.find({ type: 'Text', text: /^· .*：/ }))?.text).toBe(
    '· src/a.ts：这里的内容已被改动（手动或其他程序），找不到原改动',
  )
  await ui.press({ key: 'cancel' })
  expect(w.files.get(A)).toBe(body({ 2: 'HAND', 12: 'A12', 18: 'B18' }))

  // A later change that is in the way is still the one named.
  w.files.set(A, body({ 2: 'A2', 12: 'A12', 18: 'B18' }))
  await begin($, 't3', '第三轮')
  await edit($, w, A, { 12: 'C12' })
  await $.turn.complete({ ...END, turnId: 't3' })
  // The pane stays on the first turn, where it was left.
  await ui.press({ key: 'undo-seg-0-1' })
  expect((await ui.find({ type: 'Text', text: /^· .*：/ }))?.text).toBe(
    '· src/a.ts：之后「第三轮」又改了这里，请先撤回后者',
  )
  await ui.unmount()
})

test('a hunk is found where it moved to, and left alone once its lines were changed', async ($, on) => {
  const w = world(on)
  w.files.set(A, body())
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  await begin($, 't1', '改第八行')
  await edit($, w, A, { 8: 'A8' })
  await $.turn.complete({ ...END, turnId: 't1' })

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  // Lines added above by hand move the hunk down: it is found by its text.
  w.files.set(A, `top 1\ntop 2\n${body({ 8: 'A8' })}`)
  await twice(ui, 'undo-turn')
  expect(w.files.get(A)).toBe(`top 1\ntop 2\n${body()}`)

  // The undone line changed by hand: putting the hunk back would lose that.
  w.files.set(A, `top 1\ntop 2\n${body({ 8: 'mine' })}`)
  await ui.press({ key: 'redo-turn' })
  expect((await ui.find({ type: 'Text', text: /^· .*：/ }))?.text).toBe(
    '· src/a.ts：撤回之后这里又被改过，重新应用会覆盖新内容',
  )
  expect(await has(ui, 'confirm')).toBe(false)
  await ui.press({ key: 'cancel' })

  // The change made again by other hands: the disk already reads as a redo
  // would leave it, so only the mark moves and nothing is written.
  w.files.set(A, body({ 8: 'A8' }))
  w.writes.length = 0
  await ui.press({ key: 'redo-turn' })
  expect((await ui.find({ type: 'Text', text: /只更新标记/ }))?.text).toBe(
    '其中 1 块磁盘上已是重新应用后的内容，只更新标记，不写文件。',
  )
  await ui.press({ key: 'confirm' })
  expect(w.writes).toHaveLength(0)
  expect(w.toasts.at(-1)).toBe('文件已是重新应用后的内容，只更新了 1 块的标记')
  expect(await has(ui, 'undo-turn')).toBe(true)
  expect(await has(ui, 'redo-turn')).toBe(false)

  // The file changes between the question and the confirm: the confirm
  // writes nothing and asks again with what it found.
  await ui.press({ key: 'undo-turn' })
  expect(await has(ui, 'confirm')).toBe(true)
  w.files.set(A, body({ 8: 'theirs' }))
  await ui.press({ key: 'confirm' })
  expect(w.writes).toHaveLength(0)
  expect(w.files.get(A)).toBe(body({ 8: 'theirs' }))
  expect((await ui.find({ type: 'Text', text: /确认前/ }))?.text).toBe(
    '文件在确认前发生了变化，已重新检查：',
  )
  expect(await has(ui, 'confirm')).toBe(false)
  await ui.unmount()
})

test('nothing is undone while a turn runs, and the model is told of what was', async ($, on) => {
  const w = world(on)
  w.files.set(A, body())
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  await begin($, 't1', '改第八行')
  await edit($, w, A, { 8: 'A8' })

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  // The turn's tool calls own the files: a press says so and asks nothing.
  await ui.press({ key: 'undo-turn' })
  expect(w.toasts.at(-1)).toBe('Claude 还在处理这一轮，结束后再撤回或重新应用')
  expect(await has(ui, 'confirm')).toBe(false)
  expect(await has(ui, 'cancel')).toBe(false)

  await $.turn.complete({ ...END, turnId: 't1' })
  await twice(ui, 'undo-turn')
  expect(w.files.get(A)).toBe(body())

  // The next prompt carries a note the person does not see; the one after
  // carries none.
  await say($, '继续')
  expect(w.contexts[0]).toHaveLength(1)
  expect(w.contexts[0]?.[0]).toContain('- 已撤回（文件恢复为这些改动之前的内容）：src/a.ts（1 块）')
  expect(w.contexts[0]?.[0]).not.toContain('已重新应用')
  await say($, '再继续')
  expect(w.contexts[1]).toBeUndefined()

  // Put back and undone again between two prompts: no news.
  await twice(ui, 'redo-turn')
  await twice(ui, 'undo-turn')
  await say($, '第三次')
  expect(w.contexts[2]).toBeUndefined()

  // A question open when a turn starts is dropped with it.
  await ui.press({ key: 'redo-turn' })
  expect(await has(ui, 'confirm')).toBe(true)
  await begin($, 't2', '下一轮')
  expect(await has(ui, 'confirm')).toBe(false)
  await ui.unmount()
})

test('a deleted file comes back, CRLF lines keep their ends, a notebook cell stays', async ($, on) => {
  const w = world(on)
  w.files.set('/repo/win.txt', 'a\r\nb\r\nc\r\n')
  w.files.set('/repo/book.ipynb', '{}')
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  await begin($, 't1', '删一个，改两个')

  // A command deletes a file and its result carries the diff.
  w.give({
    stdout: '',
    stderr: '',
    bashEditDiff: {
      files: [
        {
          filePath: '/repo/old.txt',
          deleted: true,
          hunks: [
            { oldStart: 1, oldLines: 2, newStart: 0, newLines: 0, lines: ['-gone', '-too'] },
          ],
        },
      ],
      moreFiles: 0,
    },
  })
  await $.tool.call({ tool: 'Bash', command: 'rm old.txt' })

  w.files.set('/repo/win.txt', 'a\r\nB\r\nc\r\n')
  w.give({
    filePath: '/repo/win.txt',
    originalFile: 'a\r\nb\r\nc\r\n',
    structuredPatch: [
      { oldStart: 1, oldLines: 3, newStart: 1, newLines: 3, lines: [' a', '-b', '+B', ' c'] },
    ],
  })
  await $.tool.call({
    tool: 'Edit',
    file_path: '/repo/win.txt',
    old_string: 'b',
    new_string: 'B',
  })

  w.give({ notebook_path: '/repo/book.ipynb', old_source: 'x = 1', new_source: 'x = 2' })
  await $.tool.call({
    tool: 'NotebookEdit',
    notebook_path: '/repo/book.ipynb',
    new_source: 'x = 2',
  })

  w.files.set('/repo/dos.txt', 'one\r\ntwo\r\n')
  w.give({
    type: 'create',
    filePath: '/repo/dos.txt',
    content: 'one\r\ntwo\r\n',
    structuredPatch: [],
    originalFile: null,
  })
  await $.tool.call({
    tool: 'Write',
    file_path: '/repo/dos.txt',
    content: 'one\r\ntwo\r\n',
  })
  await $.turn.complete({ ...END, turnId: 't1' })

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  expect((await ui.find({ key: 'file-0' }))?.text).toBe('▾ D old.txt')
  await twice(ui, 'undo-file-0')
  expect(w.files.get('/repo/old.txt')).toBe('gone\ntoo\n')
  await twice(ui, 'redo-file-0')
  expect(w.files.has('/repo/old.txt')).toBe(false)

  await twice(ui, 'undo-file-1')
  expect(w.files.get('/repo/win.txt')).toBe('a\r\nb\r\nc\r\n')
  await twice(ui, 'redo-file-1')
  expect(w.files.get('/repo/win.txt')).toBe('a\r\nB\r\nc\r\n')

  // A file made with CRLF ends is deleted by an undo and made again with them.
  await twice(ui, 'undo-file-3')
  expect(w.files.has('/repo/dos.txt')).toBe(false)
  await twice(ui, 'redo-file-3')
  expect(w.files.get('/repo/dos.txt')).toBe('one\r\ntwo\r\n')

  // A cell's source is not the file's lines: shown, and not to be undone.
  expect(await has(ui, 'undo-file-2')).toBe(false)
  expect(
    (await ui.find({ type: 'Text', text: /Notebook/ }))?.text.trim(),
  ).toBe('Notebook 单元格的改动不支持撤回')

  // With it left out, the turn's undo covers the other three files.
  await ui.press({ key: 'undo-turn' })
  expect((await ui.find({ type: 'Text', text: /^确认/ }))?.text).toBe(
    '确认撤回本轮的全部改动？共 3 块',
  )
  await ui.press({ key: 'cancel' })
  await ui.unmount()
})
