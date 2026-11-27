import { expect, mock, test } from 'claude-code/testing'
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

const hunk = (lines: string[]) => ({
  oldStart: 1,
  oldLines: lines.filter(line => line[0] !== '+').length,
  newStart: 1,
  newLines: lines.filter(line => line[0] !== '-').length,
  lines,
})

// What the engine records for each tool, as `tool.call` resolves it.
const RESULTS: Record<string, (e: Record<string, unknown>) => unknown> = {
  Edit: e => ({
    filePath: e.file_path,
    oldString: e.old_string,
    newString: e.new_string,
    originalFile: `${String(e.old_string)}\n`,
    structuredPatch: [hunk([`-${String(e.old_string)}`, `+${String(e.new_string)}`])],
    userModified: false,
    replaceAll: false,
  }),
  Write: e => ({
    type: 'create',
    filePath: e.file_path,
    content: e.content,
    structuredPatch: [],
    originalFile: null,
  }),
  Bash: e =>
    e.command === 'rm old.txt'
      ? {
          stdout: '',
          stderr: '',
          bashEditDiff: {
            files: [
              { filePath: '/repo/old.txt', hunks: [hunk(['-gone'])], deleted: true },
            ],
            moreFiles: 0,
          },
        }
      : { stdout: 'ok', stderr: '' },
  Read: () => ({ type: 'text' }),
}

// A disk in memory, for the tests whose commands write behind the tools' backs.
const diskOf = (on: On, files: Map<string, string>) => {
  let looks = 0

  on('fs.stat', (_, e) => {
    looks += 1
    const text = files.get(e.path)

    if (text === undefined) {
      throw new Error('ENOENT')
    }

    return {
      value: { kind: 'file', size: text.length, mtimeMs: 0, isLink: false },
    }
  })
  on('fs.exists', (_, e) => ({ value: files.has(e.path) }))
  on('fs.read', (_, e) => ({ value: files.get(e.path) ?? '' }))

  return { looks: () => looks }
}

// The engine's record of the pane: up after an open, gone after a close.
const paneOf = (on: On) => {
  let isUp = false

  on('ui.open', () => {
    isUp = true

    return { value: { isPlaced: true } }
  })
  on('ui.close', () => {
    isUp = false

    return { value: undefined }
  })
  on('ui.panes', () => ({
    value: isUp
      ? [
          {
            id: 'turn-diff',
            title: '本轮变更',
            isShown: true,
            isFocused: false,
            isPlaced: true,
          },
        ]
      : [],
  }))

  return { isUp: () => isUp }
}

const BAND = {
  plugin: 'turn-diff',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 5,
    bodyColumns: 60,
    scroll: { offset: 0, bodyRows: 5 },
    view: {},
  },
} as const

// Nothing sits beneath the plugin: each hook here stands for the engine.
const engine = (on: On) => {
  mock.clock(on, { now: 1_000 })
  on('command.register', () => ({ value: { command: 'turn-diff' } }))
  const pane = paneOf(on)
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: '/repo/sub' }))
  on('session.root', () => ({ value: '/repo' }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('tool.call', (_, e) => ({
    result: RESULTS[String(e.tool)]?.(e as Record<string, unknown>) ?? {},
  }))

  return pane
}

// The faint tints the desktop rows are drawn on.
const ADDED = '#2ea04359'
const REMOVED = '#f8514959'

/** The tint of each diff row drawn, top to bottom. */
const tints = async (ui: {
  findAll: (query: { type: string }) => Promise<{ props: Record<string, unknown> }[]>
}) =>
  (await ui.findAll({ type: 'Box' }))
    .map(box => box.props.backgroundColor)
    .filter(tint => typeof tint === 'string' && /^#(2ea043|f85149)/.test(tint))

const END = { answer: 'done', durationMs: 5, isAborted: false, reason: 'answer' } as const

test('a turn’s edits are drawn as diffs, on every surface', async ($, on) => {
  engine(on)
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  await $.turn.start({ text: '把 a 改成 b\n再新建一个文件', turnId: 't1' })
  await $.tool.call({
    tool: 'Edit',
    file_path: '/repo/src/a.ts',
    old_string: 'a',
    new_string: 'b',
  })
  await $.tool.call({ tool: 'Write', file_path: '/repo/new.md', content: 'one\ntwo\n' })
  await $.tool.call({ tool: 'Bash', command: 'rm old.txt' })
  await $.tool.call({ tool: 'Bash', command: 'ls' })
  await $.turn.complete({ ...END, turnId: 't1' })

  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })

    expect((await ui.find({ type: 'Text', text: /改成/ }))?.text).toBe(
      '把 a 改成 b 再新建一个文件',
    )
    expect((await ui.find({ type: 'Text', text: /^\d+ 个文件$/ }))?.text).toBe('3 个文件')
    expect((await ui.find({ key: 'file-0' }))?.text).toBe('▾ M a.ts src')
    expect((await ui.find({ key: 'file-1' }))?.text).toBe('▾ A new.md')
    expect((await ui.find({ key: 'file-2' }))?.text).toBe('▾ D old.txt')
    // The turn's totals, then each file's.
    expect(
      (await ui.findAll({ type: 'Text', text: /^[+−]\d+$/ })).map(one => one.text),
    ).toEqual(['+3', '−2', '+1', '−1', '+2', '−0', '+0', '−1'])

    const codes = await ui.findAll({ type: 'Code' })

    // The desktop app draws the rows itself; the rest use the engine's diff.
    if (surface === 'desktop') {
      expect(codes).toHaveLength(0)
      expect(await tints(ui)).toEqual([
        REMOVED,
        ADDED,
        ADDED,
        ADDED,
        REMOVED,
      ])
      continue
    }

    expect(codes.map(code => code.props.format)).toEqual(['diff', 'diff', 'diff'])
    expect(codes.map(code => code.props.source)).toEqual([
      '@@ -1,1 +1,1 @@\n-a\n+b',
      '@@ -0,0 +1,2 @@\n+one\n+two',
      '@@ -1,1 +1,0 @@\n-gone',
    ])
    await ui.unmount()
  }
})

test('a file folds and opens, and turns are stepped through', async ($, on) => {
  engine(on)
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })

  await $.turn.start({ text: '第一轮', turnId: 't1' })
  await $.tool.call({
    tool: 'Edit',
    file_path: '/repo/one.ts',
    old_string: 'x',
    new_string: 'y',
  })
  await $.turn.complete({ ...END, turnId: 't1' })

  // A turn that changes nothing is not listed.
  await $.turn.start({ text: '只是问个问题', turnId: 't2' })
  await $.tool.call({ tool: 'Read', file_path: '/repo/one.ts' })
  await $.turn.complete({ ...END, turnId: 't2' })

  // Nor is one whose only changes fall outside the workspace.
  await $.turn.start({ text: '写个临时脚本', turnId: 't3' })
  await $.tool.call({ tool: 'Write', file_path: '/tmp/tool.sh', content: 'ls\n' })
  await $.turn.complete({ ...END, turnId: 't3' })

  await $.turn.start({ text: '第四轮', turnId: 't4' })
  await $.tool.call({
    tool: 'Edit',
    file_path: '/elsewhere/two.ts',
    old_string: 'p',
    new_string: 'q',
  })
  await $.tool.call({
    tool: 'Edit',
    file_path: '/repo/lib/two.ts',
    old_string: 'p',
    new_string: 'q',
  })
  await $.tool.call({
    tool: 'Edit',
    file_path: '/repository/three.ts',
    old_string: 'p',
    new_string: 'q',
  })
  await $.turn.complete({ ...END, turnId: 't4' })

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  // The latest turn shows first, with the workspace's files alone, each named
  // from its root whatever directory the shell stands in.
  expect((await ui.find({ type: 'Text', text: /\d\/\d/ }))?.text).toBe('2/2')
  expect((await ui.find({ type: 'Text', text: /^\d+ 个文件$/ }))?.text).toBe('1 个文件')
  expect((await ui.find({ key: 'file-0' }))?.text).toBe('▾ M two.ts lib')
  expect(await ui.find({ key: 'file-1' })).toBeUndefined()
  expect(await ui.find({ key: 'next' })).toBeUndefined()

  await ui.press({ key: 'file-0' })
  expect(await ui.findAll({ type: 'Code' })).toHaveLength(0)
  await ui.press({ key: 'file-0' })
  expect(await ui.findAll({ type: 'Code' })).toHaveLength(1)

  await ui.press({ key: 'prev' })
  expect((await ui.find({ type: 'Text', text: /\d\/\d/ }))?.text).toBe('1/2')
  expect((await ui.find({ key: 'file-0' }))?.text).toContain('M one.ts')
  expect(await ui.find({ key: 'prev' })).toBeUndefined()

  await ui.press({ key: 'latest' })
  expect((await ui.find({ type: 'Text', text: /\d\/\d/ }))?.text).toBe('2/2')
  await ui.unmount()
})

test('with no changes yet the pane says so, and the widget is a glance', async ($, on) => {
  engine(on)
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })

  const empty = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await empty.find({ type: 'Text' }))?.text).toBe('还没有记录到文件变更。')
  await empty.unmount()

  await $.turn.start({ text: '改一下', turnId: 't1' })
  await $.tool.call({
    tool: 'Edit',
    file_path: '/repo/one.ts',
    old_string: 'x',
    new_string: 'y',
  })

  const widget = await $.ui.mount({
    ...PANE,
    props: { ...PANE.props, placement: 'widget', anchoredEdges: [] },
    surface: 'desktop',
  })
  expect((await widget.find({ type: 'Text', text: /最近一轮/ }))?.text).toBe(
    '最近一轮 1 个文件',
  )
  expect(await widget.findAll({ type: 'Code' })).toHaveLength(0)
  await widget.unmount()
})

test('a value an earlier version stored is declined', async ($, on) => {
  on('state.get', () => ({ value: { value: [{ id: 'old' }], version: 1 } }))

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })

  expect((await ui.find({ type: 'Text' }))?.text).toBe('还没有记录到文件变更。')
  await ui.unmount()
})

test('what a Bash command does to a file the turn changed is recorded', async ($, on) => {
  const files = new Map<string, string>()
  const disk = diskOf(on, files)
  mock.clock(on, { now: 1_000 })
  on('command.register', () => ({ value: { command: 'turn-diff' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: '/repo/sub' }))
  on('session.root', () => ({ value: '/repo' }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  // The tools here write the disk as the real ones do; Bash's result names no
  // file it changed, as in a folder that is no Git repository.
  on('tool.call', (_, e) => {
    if (e.tool === 'Write') {
      files.set(e.file_path, e.content)

      return { result: RESULTS.Write?.(e as Record<string, unknown>) ?? {} }
    }

    if (e.tool === 'Bash' && e.command === 'ls') {
      return { result: { stdout: '', stderr: '' }, isReadOnly: true }
    }

    if (e.tool === 'Bash' && e.command.startsWith('echo')) {
      files.set('/repo/a.ts', `${files.get('/repo/a.ts') ?? ''}three\n`)
    }

    if (e.tool === 'Bash' && e.command.startsWith('rm')) {
      files.delete('/repo/b.md')
    }

    return { result: { stdout: '', stderr: '' } }
  })

  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  await $.turn.start({ text: '写两个文件再用命令改', turnId: 't1' })
  await $.tool.call({ tool: 'Write', file_path: '/repo/a.ts', content: 'one\ntwo\n' })
  await $.tool.call({ tool: 'Write', file_path: '/repo/b.md', content: 'note\n' })

  // A read-only command looks at nothing.
  const before = disk.looks()
  await $.tool.call({ tool: 'Bash', command: 'ls' })
  expect(disk.looks()).toBe(before)

  await $.tool.call({ tool: 'Bash', command: 'echo three >> a.ts' })
  await $.tool.call({ tool: 'Bash', command: 'rm b.md' })
  // A command that changes neither file adds nothing.
  await $.tool.call({ tool: 'Bash', command: 'npm test' })

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  expect((await ui.find({ key: 'file-0' }))?.text).toBe('▾ A a.ts')
  expect((await ui.find({ key: 'file-1' }))?.text).toBe('▾ D b.md')
  expect(
    (await ui.findAll({ type: 'Text', text: /^[+−]\d+$/ })).map(one => one.text),
  ).toEqual(['+4', '−1', '+3', '−0', '+1', '−1'])
  expect((await ui.findAll({ type: 'Code' })).map(code => code.props.source)).toEqual([
    '@@ -0,0 +1,2 @@\n+one\n+two',
    '@@ -1,2 +1,3 @@\n one\n two\n+three',
    '@@ -0,0 +1,1 @@\n+note',
    '@@ -1,1 +0,0 @@\n-note',
  ])
  await ui.unmount()
})

test('on the desktop app a diff is rows with line numbers and tints', async ($, on) => {
  mock.clock(on, { now: 1_000 })
  paneOf(on)
  on('command.register', () => ({ value: { command: 'turn-diff' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: '/repo' }))
  on('session.root', () => ({ value: '/repo' }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  // Two hunks of one file: lines 10 to 12, then 40 and 41.
  on('tool.call', () => ({
    result: {
      filePath: '/repo/docs/guide.md',
      originalFile: 'x',
      structuredPatch: [
        {
          oldStart: 10,
          oldLines: 3,
          newStart: 10,
          newLines: 4,
          lines: [' keep', '-old line', '+new line', '+  indented', ' tail'],
        },
        {
          oldStart: 40,
          oldLines: 2,
          newStart: 41,
          newLines: 1,
          lines: ['-gone', ' last', '\\ No newline at end of file'],
        },
      ],
    },
  }))

  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  await $.turn.start({ text: '改文档', turnId: 't1' })
  await $.tool.call({
    tool: 'Edit',
    file_path: '/repo/docs/guide.md',
    old_string: 'old line',
    new_string: 'new line',
  })

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const texts = (await ui.findAll({ type: 'Text' })).map(one => one.text)

  expect((await ui.find({ key: 'file-0' }))?.text).toBe('▾ M guide.md docs')
  expect(await ui.findAll({ type: 'Code' })).toHaveLength(0)
  expect(await tints(ui)).toEqual([REMOVED, ADDED, ADDED, REMOVED])
  // The lines left out above each hunk are counted: 9, then 13 to 39.
  expect(texts.filter(text => /行未改动/.test(text)).map(text => text.trim())).toEqual([
    '⋯ 9 行未改动',
    '⋯ 27 行未改动',
  ])
  // Each row carries its number in the old file, in the new, and its sign.
  expect(texts.filter(text => /^[ \d]{4} [ \d]{4} [ +−] $/.test(text))).toEqual([
    '  10   10   ',
    '  11      − ',
    '       11 + ',
    '       12 + ',
    '  12   13   ',
    '  40      − ',
    '  41   41   ',
    '            ',
  ])
  expect(texts).toContain('  indented')
  expect(texts).toContain('No newline at end of file')

  // The strength is fixed: the pane has no control for it.
  expect(await ui.find({ key: 'tint' })).toBeUndefined()

  // Folding the file takes its rows away.
  await ui.press({ key: 'file-0' })
  expect(await tints(ui)).toHaveLength(0)
  await ui.unmount()
})

test('the pane opens and closes at the person’s word, never unasked', async ($, on) => {
  const pane = engine(on)
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  expect(pane.isUp()).toBe(false)

  for (const surface of ['terminal', 'desktop'] as const) {
    // The switch above the prompt opens it, and closes it again.
    const band = await $.ui.mount({ ...BAND, surface })
    await band.press({ key: 'toggle' })
    expect(pane.isUp()).toBe(true)
    await band.press({ key: 'toggle' })
    expect(pane.isUp()).toBe(false)

    // The pane's own button closes it, with or without changes to show.
    await band.press({ key: 'toggle' })
    const ui = await $.ui.mount({ ...PANE, surface })
    await ui.press({ key: 'close' })
    expect(pane.isUp()).toBe(false)
    await ui.unmount()
    await band.unmount()
  }
})

test('the row above the prompt closes, and the pane switches it either way', async ($, on) => {
  engine(on)
  // The plugin's store, and the toast that says where the row went.
  const kept = new Map<string, unknown>()
  const toasts: string[] = []
  on('store.get', (_, e) => ({ value: kept.get(e.key) }))
  on('store.set', (_, e) => {
    kept.set(e.key, e.value)

    return { value: undefined }
  })
  on('ui.toast', (_, e) => {
    toasts.push(e.text)

    return { value: undefined }
  })
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })

  for (const surface of ['terminal', 'desktop'] as const) {
    const band = await $.ui.mount({ ...BAND, surface })
    const ui = await $.ui.mount({ ...PANE, surface })

    const label = async () => (await ui.find({ key: 'band' }))?.props.label

    // The pane's switch is always there, and names what a press would do.
    expect(await band.find({ key: 'toggle' })).toBeDefined()
    expect(await label()).toBe('隐藏悬浮按钮')

    // Closed on the row itself: it says where it went.
    await band.press({ key: 'hide' })
    expect(await band.find({ key: 'toggle' })).toBeUndefined()
    expect(await label()).toBe('显示悬浮按钮')
    expect(kept.get('band-hidden')).toBe(true)
    expect(toasts).toHaveLength(1)

    await ui.press({ key: 'band' })
    expect(await band.find({ key: 'toggle' })).toBeDefined()
    expect(await label()).toBe('隐藏悬浮按钮')
    expect(kept.get('band-hidden')).toBe(false)

    // Closed from the pane, where the way back is in view: no toast.
    await ui.press({ key: 'band' })
    expect(await band.find({ key: 'toggle' })).toBeUndefined()
    expect(toasts).toHaveLength(1)
    await ui.press({ key: 'band' })
    toasts.length = 0
    await ui.unmount()
    await band.unmount()
  }
})
