import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type {
  TurnDiffAsk,
  TurnDiffFile,
  TurnDiffScope,
  TurnDiffTurn,
  TurnDiffUnsaid,
  TurnDiffWay,
} from '../types'
import type { Captured, Change, Row } from './diff'
import {
  NONE,
  WATCHED,
  capture,
  drift,
  hasChanges,
  merge,
  oneLine,
  partsOf,
  prune,
  rowsOf,
  sizeOf,
  totals,
  within,
} from './diff'
import type { Block, Step } from './undo'
import {
  filesIn,
  holder,
  marked,
  sheetOf,
  tally,
  textOf,
  turnFile,
} from './undo'

const PANE = 'turn-diff'
const TITLE = '本轮变更'
/** Turns kept for the session; the oldest go first. */
const KEEP = 50
/** A turn's files open by themselves while their diffs add up to this. */
const AUTO_OPEN = 40_000
/** One drawing holds 100,000 characters of `Code` in all: stay under it. */
const DRAW = 90_000
/** Changes made while no turn of the main loop ran (a background agent's). */
const LATE = 'late-'

// Change a tag when the value's fields change: it declines what an earlier
// version stored, which outlives a reload.
const turns = atom({ plugin: 'turn-diff', key: 'turns' } as const, [], {
  shape: 'turns-2',
})
const isBandHidden = atom(
  { plugin: 'turn-diff', key: 'isBandHidden' } as const,
  false,
)
const view = atom(
  { plugin: 'turn-diff', key: 'view' } as const,
  { turnId: null, toggled: [], ask: null },
  { shape: 'view-2' },
)
const unsaid = atom({ plugin: 'turn-diff', key: 'unsaid' } as const, [], {
  shape: 'unsaid-1',
})

const MARK = { added: 'A', modified: 'M', deleted: 'D' } as const

/** The most diff rows one drawing of the pane holds on the desktop app. */
const ROWS = 800
/** Cells of the line-number gutter: two numbers of four, the sign, and spaces. */
const GUTTER = 12
// Tints are a color at about a third of its strength, so what lies under the
// row shows through on a light theme and on a dark one alike. The theme's own
// diff colors are full strength, which reads as heavy in a pane; this strength
// is the one the person picked from several.
/** The bar a file's name sits on. */
const BAR = '#8080801f'
const ADDED = '#2ea04359'
const REMOVED = '#f8514959'
const BAND_KEPT = 'band-hidden'
const SIGN = { ' ': ' ', '+': '+', '-': '−', '\\': ' ' } as const
/** The color under a row: none for a line that did not change. */
const tintOf = (sign: string): string | undefined => {
  if (sign === '+') {
    return ADDED
  }

  return sign === '-' ? REMOVED : undefined
}

const pad = (line: number | undefined): string =>
  (line === undefined ? '' : String(line)).padStart(4)

/** A file larger than this is not read back: a Bash change to it shows no diff. */
const SNAP_BYTES = 400_000
/** The most files looked at again after one Bash command. */
const RECHECK = 40
/** A file larger than this is not undone: it is read and written whole. */
const UNDO_BYTES = 2_000_000
/** The most lines a confirmation lists for the hunks it leaves alone. */
const HELD = 6

type Dollar = EngineInterface

const shown = (list: readonly TurnDiffTurn[]): TurnDiffTurn[] =>
  list.filter(hasChanges)

/** The turn a tool call's change belongs to: running, or the one outside turns. */
const isOpen = (turn: TurnDiffTurn): boolean =>
  !turn.isDone || turn.id.startsWith(LATE)

/** The index the view points at: the latest turn unless it names another. */
const indexOf = (list: readonly TurnDiffTurn[], turnId: string | null): number => {
  const at = turnId === null ? -1 : list.findIndex(turn => turn.id === turnId)

  return at === -1 ? list.length - 1 : at
}

const titleOf = (turn: TurnDiffTurn): string => {
  if (turn.id.startsWith(LATE)) {
    return '回合之外的改动（后台任务）'
  }

  return turn.prompt === '' ? '（无输入，自动继续的一轮）' : turn.prompt
}

const short = (text: string, most: number): string => {
  const chars = Array.from(oneLine(text))

  return chars.length > most ? `${chars.slice(0, most).join('')}…` : chars.join('')
}

// The text of each file the running turn changed, as last seen on disk: what
// a later Bash command's work is told against. Kept here, not in `$.state`:
// it is large, draws nothing, and after a reload only costs one comparison.
const disk = new Map<string, string>()

/** The file as it stands: its text, gone, or not worth or able to be read. */
const look = async (
  $: Dollar,
  path: string,
  most = SNAP_BYTES,
): Promise<{ text: string } | 'gone' | 'unknown'> => {
  const stat = await $.fs.stat(path).catch(() => undefined)

  if (stat === undefined) {
    // A stat fails for more than a missing file: only `exists` says gone.
    return (await $.fs.exists(path).catch(() => true)) ? 'unknown' : 'gone'
  }

  if (stat.kind !== 'file' || stat.size > most) {
    return 'unknown'
  }

  const text = await $.fs.read(path).catch(() => undefined)

  return text === undefined ? 'unknown' : { text }
}

/** The workspace: the session's project root, which a shell `cd` does not move. */
const rootOf = ($: Dollar): Promise<string> =>
  $.session.root().catch(() => $.session.cwd())

/**
 * Merges what a call changed in the workspace into the turn that is running,
 * and answers the part of it that was kept.
 */
const record = async ($: Dollar, all: Captured): Promise<Captured> => {
  const cwd = await rootOf($)
  const found = within(all, cwd)

  if (found.changes.length === 0 && found.notes.length === 0) {
    return found
  }

  const now = await $.clock.now()
  await update($, turns, list => {
    const last = list.at(-1)

    // A subagent's edit lands in the main turn that is running.
    if (last !== undefined && isOpen(last)) {
      return [...list.slice(0, -1), merge(last, found, cwd)]
    }

    const late: TurnDiffTurn = {
      id: `${LATE}${now}`,
      prompt: '',
      startedAt: now,
      isDone: true,
      files: [],
      notes: [],
    }

    return [...list, merge(late, found, cwd)].slice(-KEEP)
  })

  return found
}

/** Keeps what the files hold now, to tell later what a command changed. */
const remember = async ($: Dollar, paths: readonly string[]) => {
  for (const path of paths) {
    const now = await look($, path)

    if (now === 'unknown') {
      disk.delete(path)
    } else {
      disk.set(path, now === 'gone' ? '' : now.text)
    }
  }
}

/**
 * After a command that may write: looks again at every file this turn has
 * changed and records what the command did to it. `told` are the files the
 * command's own result already gave a diff for.
 */
const recheck = async ($: Dollar, told: ReadonlySet<string>) => {
  const last = (await read($, turns)).at(-1)

  if (last === undefined || !isOpen(last)) {
    return
  }

  const changes: Change[] = []

  for (const file of last.files.slice(0, RECHECK)) {
    const was = disk.get(file.path)
    const now = await look($, file.path)

    // Another call looked while this one waited: the change is its to record.
    if (disk.get(file.path) !== was) {
      continue
    }

    if (now === 'unknown') {
      disk.delete(file.path)
      continue
    }

    const text = now === 'gone' ? undefined : now.text
    const one = told.has(file.path) ? undefined : drift(file, was, text)

    if (one !== undefined) {
      changes.push(one)
    }

    disk.set(file.path, text ?? '')
  }

  await record($, { changes, notes: [] })
}

/** Closes the pane, saying so when the surface would not. */
const shut = ($: Dollar): Promise<void> =>
  $.ui.close({ id: PANE }).catch(() => {
    $.ui.toast('「本轮变更」面板没能关闭')
  })

/**
 * Shows the pane, or closes it when it is the one on screen; answers whether
 * it is up afterwards. `focus` is for an open the person typed a command for.
 */
const toggle = async ($: Dollar, focus?: true): Promise<boolean> => {
  const held = (await $.ui.panes()).find(pane => pane.id === PANE)

  if (held !== undefined && held.isPlaced && held.isShown) {
    await shut($)

    return false
  }

  await $.ui.open({ id: PANE, title: TITLE, ...(focus ? { focus } : {}) })

  return true
}

/**
 * Hides or shows the row above the prompt, for this session and the next.
 * `hint`: say where the row went, for a close made on the row itself.
 */
const setBand = async (
  $: Dollar,
  isHidden: boolean,
  hint = false,
): Promise<void> => {
  await update($, isBandHidden, () => isHidden)
  // A store that refuses costs only the remembering.
  await $.store.set(BAND_KEPT, isHidden).catch(() => undefined)

  if (isHidden && hint) {
    $.ui.toast('已隐藏「文件变更」按钮：输入 /turn-diff 打开面板，可在面板里恢复')
  }
}

/** The pane's switch for that row: read at the press, not from the drawing. */
const flipBand = async ($: Dollar): Promise<void> =>
  setBand($, !(await read($, isBandHidden)))

const VERB = { undo: '撤回', redo: '重新应用' } as const

/** A turn of the main loop is running: its tool calls own the files now. */
const isBusy = (list: readonly TurnDiffTurn[]): boolean =>
  list.at(-1)?.isDone === false

const BUSY = 'Claude 还在处理这一轮，结束后再撤回或重新应用'

/** One file of an undo or redo: how each hunk came out, and what to write. */
type Planned = {
  file: TurnDiffFile
  steps: Step[]
  /** The file's new text, or that it is to be deleted; absent, no write. */
  write?: { text: string } | 'remove'
}

/**
 * What an undo or redo of `scope` would do, told against the disk as it
 * stands and written nowhere: a press shows it, a confirm runs it again.
 */
const dryRun = async (
  $: Dollar,
  list: readonly TurnDiffTurn[],
  scope: TurnDiffScope,
  way: TurnDiffWay,
): Promise<Planned[]> => {
  const turn = list.find(one => one.id === scope.turnId)
  const planned: Planned[] = []

  for (const file of turn === undefined ? [] : filesIn(turn, scope)) {
    const now = await look($, file.path, UNDO_BYTES)
    const start =
      now === 'unknown' ? 'unread' : sheetOf(now === 'gone' ? undefined : now.text)
    const { sheet, steps } = turnFile(file, scope, way, start)

    if (steps.length === 0) {
      continue
    }

    const isDirty = steps.some(step => step.verdict === 'done')
    planned.push({
      file,
      steps,
      ...(isDirty && sheet !== undefined
        ? { write: sheet.isThere ? { text: textOf(sheet) } : ('remove' as const) }
        : {}),
    })
  }

  return planned
}

/**
 * Why a hunk is left alone, in the person's words. `other` names the change
 * in its way: for an undo a later one that still stands, for a redo an
 * earlier one that is undone.
 */
const whyOf = (
  block: Block,
  way: TurnDiffWay,
  fixed: 'cut' | 'cell' | undefined,
  other: string | undefined,
): string => {
  switch (block) {
    case 'fixed':
      return fixed === 'cell'
        ? 'Notebook 单元格的改动不支持撤回'
        : 'diff 记录被截断，无法安全撤回'
    case 'changed':
      if (way === 'redo') {
        return other === undefined
          ? '撤回之后这里又被改过，重新应用会覆盖新内容'
          : `它建立在${other}之上，而后者还处于撤回状态，请先重新应用后者`
      }

      return other === undefined
        ? '这里的内容已被改动（手动或其他程序），找不到原改动'
        : `之后${other}又改了这里，请先撤回后者`
    case 'missing':
      return '文件已不存在'
    case 'extra':
      if (way === 'redo') {
        return '文件内容和删除时不同，不能删除'
      }

      return other === undefined
        ? '文件里还有这次改动之外的内容，不能整个删除'
        : `文件新建后${other}又改过它，请先撤回后者`
    case 'taken':
      return '文件已存在且内容不同'
    case 'lossy':
      return '含有记录时没能保留的特殊字符，无法原样还原'
    case 'unread':
      return '文件过大或无法读取'
    case 'failed':
      return '写入失败'
  }
}

const isThrough = (step: Step): boolean =>
  step.verdict === 'done' || step.verdict === 'same'

/** The lines saying which hunks stay as they are, one per file and reason. */
const heldOf = (
  list: readonly TurnDiffTurn[],
  planned: readonly Planned[],
  scope: TurnDiffScope,
  way: TurnDiffWay,
): string[] => {
  const lines = new Map<string, number>()

  for (const { file, steps } of planned) {
    for (const step of steps) {
      if (isThrough(step)) {
        continue
      }

      const other = holder(list, scope, file.path, step, way, titleOf)
      const why = whyOf(
        step.verdict as Block,
        way,
        file.segments[step.segment]?.fixed,
        other,
      )
      const line = `${file.name}：${why}`
      lines.set(line, (lines.get(line) ?? 0) + 1)
    }
  }

  const all = [...lines].map(([line, count]) =>
    count > 1 ? line.replace('：', `（${count} 块）：`) : line,
  )

  return all.length > HELD
    ? [...all.slice(0, HELD), `…以及另外 ${all.length - HELD} 处`]
    : all
}

const askOf = (
  list: readonly TurnDiffTurn[],
  planned: readonly Planned[],
  scope: TurnDiffScope,
  way: TurnDiffWay,
  isStale: boolean,
): TurnDiffAsk => {
  const steps = planned.flatMap(one => one.steps)

  return {
    turnId: scope.turnId,
    ...(scope.path === undefined ? {} : { path: scope.path }),
    ...(scope.segment === undefined ? {} : { segment: scope.segment }),
    ...(scope.hunk === undefined ? {} : { hunk: scope.hunk }),
    way,
    count: steps.filter(step => step.verdict === 'done').length,
    same: steps.filter(step => step.verdict === 'same').length,
    held: heldOf(list, planned, scope, way),
    sign: planned
      .map(
        ({ file, steps: own }) =>
          `${file.path}:${own
            .map(step => `${step.segment}.${step.hunk}=${step.verdict}`)
            .join(',')}`,
      )
      .join('|'),
    isStale,
  }
}

/** Deletes a file: the engine has a write and no delete, so a command does. */
const remove = async ($: Dollar, path: string): Promise<boolean> => {
  const sysname = await $.session
    .machine()
    .then(machine => machine.sysname)
    .catch(() => '')
  const argv =
    sysname === 'Windows_NT'
      ? ['cmd', '/c', 'del', '/f', '/q', path.replace(/\//g, '\\')]
      : ['rm', '-f', '--', path]
  await $.process.run(argv).catch(() => undefined)

  // The command's word is not taken for it: the file is looked for again.
  return !(await $.fs.exists(path).catch(() => true))
}

// One undo or redo writes at a time: a second press waits for nothing.
let isTurning = false

/**
 * Writes what a dry run planned, marks the hunks that went through, and keeps
 * a note of them for the model's next prompt. Answers how many hunks changed
 * on disk and how many were left.
 */
const perform = async (
  $: Dollar,
  planned: readonly Planned[],
  scope: TurnDiffScope,
  way: TurnDiffWay,
): Promise<{ changed: number; left: number }> => {
  let changed = 0
  let left = 0

  for (const one of planned) {
    const { path, name } = one.file
    let steps = one.steps

    if (one.write !== undefined) {
      const text = one.write === 'remove' ? undefined : one.write.text
      const isWritten =
        text === undefined
          ? await remove($, path)
          : await $.fs.write(path, text).then(
              () => true,
              () => false,
            )

      if (!isWritten) {
        steps = steps.map(step =>
          isThrough(step) ? { ...step, verdict: 'failed' } : step,
        )
      } else if (disk.has(path)) {
        // What a later command's work is told against is the file as written.
        disk.set(path, text ?? '')
      }
    }

    const done = steps.filter(step => step.verdict === 'done')
    changed += done.length
    left += steps.filter(step => !isThrough(step)).length
    await update($, turns, list => marked(list, scope.turnId, path, steps, way))

    const keys = done.map(
      step => `${scope.turnId}\n${path}\n${step.segment}\n${step.hunk}`,
    )
    // A hunk undone and put back between two prompts is no news to the model.
    await update($, unsaid, held => [
      ...held.filter(said => !keys.includes(said.key)),
      ...keys
        .filter(key => !held.some(said => said.key === key && said.way !== way))
        .map((key): TurnDiffUnsaid => ({ key, name, way })),
    ])
  }

  return { changed, left }
}

/** What the model is told, with its next prompt, of the pane's undos and redos. */
const noteOf = (held: readonly TurnDiffUnsaid[]): string => {
  const listOf = (way: TurnDiffWay): string => {
    const counts = new Map<string, number>()

    for (const said of held) {
      if (said.way === way) {
        counts.set(said.name, (counts.get(said.name) ?? 0) + 1)
      }
    }

    return [...counts].map(([name, count]) => `${name}（${count} 块）`).join('、')
  }
  const undone = listOf('undo')
  const redone = listOf('redo')

  return [
    '用户刚才在「本轮变更」面板里手动处理了你之前对文件的改动，磁盘上的文件已随之变化：',
    undone !== '' && `- 已撤回（文件恢复为这些改动之前的内容）：${undone}`,
    redone !== '' && `- 已重新应用（之前撤回的改动重新写回了文件）：${redone}`,
    '再次编辑这些文件前请先重新读取，不要假定之前的修改仍然存在；除非用户要求，不要把已撤回的改动重新做一遍。',
  ]
    .filter(line => line !== false)
    .join('\n')
}

const isSameScope = (a: TurnDiffScope, b: TurnDiffScope): boolean =>
  a.turnId === b.turnId &&
  a.path === b.path &&
  a.segment === b.segment &&
  a.hunk === b.hunk

/** The press that asks: a dry run, shown for the person to confirm. */
const propose = async (
  $: Dollar,
  scope: TurnDiffScope,
  way: TurnDiffWay,
): Promise<void> => {
  const list = await read($, turns)

  if (isBusy(list)) {
    $.ui.toast(BUSY)

    return
  }

  const planned = await dryRun($, list, scope, way)
  await update($, view, held => ({
    ...held,
    ask: askOf(list, planned, scope, way, false),
  }))
}

const cancel = ($: Dollar): Promise<unknown> =>
  update($, view, held => ({ ...held, ask: null }))

/**
 * The second press: the dry run again, and only if the disk still answers as
 * it did when the person read the question is anything written.
 */
const confirm = async ($: Dollar): Promise<void> => {
  const { ask } = await read($, view)

  if (ask === null || isTurning) {
    return
  }

  const list = await read($, turns)

  if (isBusy(list)) {
    await cancel($)
    $.ui.toast(BUSY)

    return
  }

  isTurning = true

  try {
    const planned = await dryRun($, list, ask, ask.way)
    const fresh = askOf(list, planned, ask, ask.way, true)

    if (fresh.sign !== ask.sign) {
      await update($, view, held => ({ ...held, ask: fresh }))

      return
    }

    await cancel($)

    if (ask.count + ask.same === 0) {
      return
    }

    const { changed, left } = await perform($, planned, ask, ask.way)
    $.ui.toast(
      // Nothing written: the disk already read as wanted, only marks moved.
      changed === 0 && left === 0
        ? `文件已是${VERB[ask.way]}后的内容，只更新了 ${ask.same} 块的标记`
        : `已${VERB[ask.way]} ${changed} 块改动${left > 0 ? `，${left} 块保持不变` : ''}`,
    )
  } finally {
    isTurning = false
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'turn-diff',
      description: '打开或关闭「本轮变更」面板，按轮查看文件改动',
    })

    // What an earlier version recorded outside the workspace is dropped.
    const root = await rootOf($)
    await update($, turns, list => prune(list, root))

    // Whether they closed the row above the prompt, kept the same way.
    const hidden = await $.store.get(BAND_KEPT).catch(() => undefined)
    await update($, isBandHidden, () => hidden === true)

    // The pane is the person's to open and close: nothing opens it unasked.
    return next(e)
  })

  on('command.run', { command: 'turn-diff' }, async $ => {
    const isUp = await toggle($, true)

    return { text: isUp ? '已打开「本轮变更」面板。' : '已关闭「本轮变更」面板。' }
  })

  // The switch that is always there: one row above the prompt.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey || (await read($, isBandHidden))) {
      return next(e)
    }

    const { Box, Button, Text } = $.ui.resolve(e)
    const latest = shown(await read($, turns)).at(-1)
    const sum = latest === undefined ? undefined : totals(latest)

    return (
      // The whole width, so the close mark sits at the row's right end.
      <Box flexDirection="row" justifyContent="space-between" width="100%">
        <Box flexDirection="row" gap={1}>
          <Button key="toggle" label="± 文件变更" onPress={() => toggle($)} />
          {sum !== undefined && (
            <Text dimColor>{`最近一轮 ${sum.files} 个文件`}</Text>
          )}
          {sum !== undefined && <Text color="success">{`+${sum.additions}`}</Text>}
          {sum !== undefined && <Text color="error">{`−${sum.deletions}`}</Text>}
        </Box>
        <Button
          key="hide"
          label="×"
          role="dismiss"
          onPress={() => setBand($, true, true)}
        />
      </Box>
    )
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId !== undefined) {
      return next(e)
    }

    disk.clear()

    const fresh: TurnDiffTurn = {
      id: e.turnId,
      prompt: short(e.text, 80),
      startedAt: await $.clock.now(),
      isDone: false,
      files: [],
      notes: [],
    }
    await update($, turns, list =>
      [
        ...shown(list).map(turn => (turn.isDone ? turn : { ...turn, isDone: true })),
        fresh,
      ].slice(-KEEP),
    )
    // A view following the latest turn starts each one with its own defaults,
    // and a question left open is dropped: the files are the turn's now.
    await update($, view, held =>
      held.turnId === null && held.toggled.length > 0
        ? { turnId: null, toggled: [], ask: null }
        : { ...held, ask: null },
    )

    return next(e)
  })

  // The model wrote those changes and reads nothing of the pane: told with
  // the next prompt, it does not edit on top of text that is no longer there.
  on('prompt.submit', async ($, e, next) => {
    const held = await read($, unsaid)

    if (held.length === 0 || e.command !== undefined) {
      return next(e)
    }

    await update($, unsaid, () => [])

    return next({ ...e, context: [...(e.context ?? []), noteOf(held)] })
    // The note is an extra: if this fails, the prompt goes in as typed.
  }).catch(($, e, next) => next(e))

  on('tool.call', async ($, e, next) => {
    const ran = await next(e)
    const tool = String(e.tool)

    if (!WATCHED.has(tool) || ran.deny !== undefined) {
      return ran
    }

    const found =
      ran.isError === true
        ? NONE
        : capture(tool, e, ran.result, ran.isReadOnly === true)
    const kept = await record($, found)
    const paths = kept.changes.map(one => one.path)

    if (tool !== 'Bash') {
      await remember($, paths)
    } else if (ran.isReadOnly !== true) {
      // A command that failed may still have written before it did.
      await recheck($, new Set(paths))
    }

    return ran
    // This hook only watches: if it fails, the call goes on as it would have.
  }).catch(($, e, next) => next(e))

  on('turn.complete',async ($, e, next) => {
    if (e.agentId === undefined) {
      await update($, turns, list =>
        list
          .map(turn => (turn.id === e.turnId ? { ...turn, isDone: true } : turn))
          .filter(turn => turn.id !== e.turnId || hasChanges(turn)),
      )
    }

    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Button, Code, Text } = $.ui.resolve(e)
    const list = shown(await read($, turns))
    const seen = await read($, view)
    const isHidden = await read($, isBandHidden)
    const latest = list.at(-1)

    if (e.props.placement === 'widget') {
      const sum = latest === undefined ? undefined : totals(latest)

      return (
        <Box flexDirection="column">
          <Text bold>文件变更</Text>
          {sum === undefined ? (
            <Text dimColor>暂无改动</Text>
          ) : (
            <Box flexDirection="row" gap={1}>
              <Text dimColor>{`最近一轮 ${sum.files} 个文件`}</Text>
              <Text color="success">{`+${sum.additions}`}</Text>
              <Text color="error">{`−${sum.deletions}`}</Text>
            </Box>
          )}
        </Box>
      )
    }

    const at = indexOf(list, seen.turnId)
    const turn = list[at]

    if (turn === undefined) {
      return (
        <Box flexDirection="column">
          <Box flexDirection="row" justifyContent="flex-end" gap={1} width="100%">
            <Button
              key="band"
              label={isHidden ? '显示悬浮按钮' : '隐藏悬浮按钮'}
              onPress={() => flipBand($)}
            />
            <Button key="close" label="关闭" role="dismiss" onPress={() => shut($)} />
          </Box>
          <Text dimColor>还没有记录到文件变更。</Text>
          <Text dimColor>之后每轮对话里改动的文件会按轮显示在这里。</Text>
        </Box>
      )
    }

    const step = (by: number) => async () => {
      // Read at the press, not from this drawing: turns may have been added.
      const fresh = shown(await read($, turns))
      await update($, view, held => {
        const to = Math.min(
          fresh.length - 1,
          Math.max(0, indexOf(fresh, held.turnId) + by),
        )
        const target = fresh[to]
        const isLatest = target === undefined || to === fresh.length - 1

        return { turnId: isLatest ? null : target.id, toggled: [], ask: null }
      })
    }
    const toggle = (path: string) => () =>
      update($, view, held => ({
        ...held,
        toggled: held.toggled.includes(path)
          ? held.toggled.filter(one => one !== path)
          : [...held.toggled, path],
      }))

    const sum = totals(turn)
    const hasPrev = at > 0
    const hasNext = at < list.length - 1
    let auto = 0
    let drawn = 0

    // The desktop app draws rows as its own Changes pane does: two columns of
    // line numbers and a tinted row for each added or removed line. Elsewhere
    // the engine's own diff drawing is the better fit.
    const isRich = e.surface === 'desktop'
    let room = ROWS

    const { ask } = seen
    /** The buttons of one scope: an undo while a hunk stands, a redo while one is undone. */
    const actions = (
      id: string,
      scope: TurnDiffScope,
      sum: { open: number; undone: number },
      what: string,
    ) => [
      sum.open > 0 && (
        <Button
          key={`undo-${id}`}
          label={`撤回${what}`}
          onPress={() => propose($, scope, 'undo')}
        />
      ),
      sum.undone > 0 && (
        <Button
          key={`redo-${id}`}
          label={`重新应用${what}`}
          onPress={() => propose($, scope, 'redo')}
        />
      ),
    ]

    /** How far a scope is undone, in a word; nothing while all of it stands. */
    const stateOf = (sum: { open: number; undone: number }) =>
      sum.undone > 0 && (
        <Text color="warning">{sum.open > 0 ? '部分撤回' : '已撤回'}</Text>
      )

    /**
     * The question a press raised, drawn under the row it was pressed on:
     * what would change, what would be left and why, and the second press.
     */
    const question = (scope: TurnDiffScope, what: string) => {
      if (ask === null || !isSameScope(ask, scope)) {
        return []
      }

      const verb = VERB[ask.way]
      const total = ask.count + ask.same

      return [
        <Box flexDirection="column" paddingX={1} borderStyle="round" borderColor="warning">
          {ask.isStale && (
            <Text color="warning">文件在确认前发生了变化，已重新检查：</Text>
          )}
          {total > 0 ? (
            <Text bold>{`确认${verb}${what}？共 ${total} 块`}</Text>
          ) : (
            <Text bold>{`无法${verb}${what}`}</Text>
          )}
          {ask.count > 0 && (
            <Text dimColor>
              {ask.way === 'undo'
                ? '磁盘上的文件会恢复到这些改动之前的内容，之后可以重新应用。'
                : '这些改动会重新写回磁盘上的文件，之后可以再次撤回。'}
            </Text>
          )}
          {ask.same > 0 && (
            <Text dimColor>{`其中 ${ask.same} 块磁盘上已是${verb}后的内容，只更新标记，不写文件。`}</Text>
          )}
          {ask.held.length > 0 && total > 0 && (
            <Text color="warning">以下改动有冲突，会保持不变：</Text>
          )}
          {ask.held.map(line => (
            <Text dimColor>{`· ${line}`}</Text>
          ))}
          <Box flexDirection="row" gap={1}>
            {total > 0 && (
              <Button
                key="confirm"
                variant="primary"
                label={`确认${verb}`}
                onPress={() => confirm($)}
              />
            )}
            <Button
              key="cancel"
              label={total > 0 ? '取消' : '知道了'}
              onPress={() => cancel($)}
            />
          </Box>
        </Box>,
      ]
    }

    const lineOf = (row: Row, isUndone: boolean) => {
      if (row.kind === 'gap') {
        return (
          <Box flexDirection="row" paddingY={0}>
            <Text dimColor>{`${' '.repeat(GUTTER)}⋯ ${row.count} 行未改动`}</Text>
          </Box>
        )
      }

      if (row.kind === 'hunk') {
        return false
      }

      const gutter = `${pad(row.old)} ${pad(row.now)} ${SIGN[row.sign]} `
      // An undone hunk is not on disk: it is drawn without its colors.
      const tint = isUndone ? undefined : tintOf(row.sign)

      return (
        <Box flexDirection="row" {...(tint === undefined ? {} : { backgroundColor: tint })}>
          <Box width={GUTTER} flexShrink={0}>
            <Text dimColor>{gutter}</Text>
          </Box>
          <Box flexGrow={1} flexShrink={1}>
            <Text dimColor={isUndone || row.sign === '\\'}>
              {row.text === '' ? ' ' : row.text}
            </Text>
          </Box>
        </Box>
      )
    }

    const files = turn.files.flatMap((file, index) => {
      const size = sizeOf(file)
      auto += size
      const isOpenByDefault = auto <= AUTO_OPEN
      const wantsOpen = seen.toggled.includes(file.path) !== isOpenByDefault
      const isOpen = wantsOpen && drawn + size <= DRAW

      if (isOpen) {
        drawn += size
      }

      const cut = file.name.lastIndexOf('/')
      const base = file.name.slice(cut + 1)
      const folder = cut <= 0 ? '' : file.name.slice(0, cut)
      const whole: TurnDiffScope = { turnId: turn.id, path: file.path }
      const sum = tally(file)

      /** One tool call's change: its row when the file has several, then its hunks. */
      const segmentOf = (round: number) => {
        const segment = file.segments[round]

        if (segment === undefined) {
          return []
        }

        const scope: TurnDiffScope = { ...whole, segment: round }
        const parts = partsOf(segment.patch)
        const isFixed = segment.fixed !== undefined
        const isShared = file.segments.length > 1
        /** A hunk's own row, drawn when the call left more than one. */
        const hunkOf = (hunk: number) => {
          const one: TurnDiffScope = { ...scope, hunk }
          const isUndone = segment.undone.includes(hunk)
          const state = { open: isUndone ? 0 : 1, undone: isUndone ? 1 : 0 }

          return [
            parts.length > 1 && (
              <Box flexDirection="row" gap={1} paddingLeft={4}>
                <Text dimColor>{`块 ${hunk + 1}`}</Text>
                {stateOf(state)}
                {!isFixed && actions(`hunk-${index}-${round}-${hunk}`, one, state, '此块')}
              </Box>
            ),
            ...question(one, ` ${base} 的这一块改动`),
          ]
        }
        let body

        if (isRich) {
          const rows = rowsOf(segment.patch)
          const kept = rows.slice(0, Math.max(0, room))
          room -= kept.length
          let at = -1

          body = [
            <Box mono flexDirection="column">
              {kept.flatMap(row => {
                if (row.kind === 'hunk') {
                  at = row.index

                  return hunkOf(at)
                }

                return [lineOf(row, segment.undone.includes(at))]
              })}
              {kept.length < rows.length && (
                <Text dimColor>{`${' '.repeat(GUTTER)}还有 ${rows.length - kept.length} 行未显示，折叠其他文件后可见`}</Text>
              )}
            </Box>,
          ]
        } else {
          body = parts.flatMap((part, hunk) => [
            ...hunkOf(hunk),
            <Code format="diff" path={file.path} source={part.text} />,
          ])
        }

        return [
          isShared && (
            <Box flexDirection="row" gap={1} paddingLeft={4}>
              <Text dimColor>{`第 ${round + 1} 次修改`}</Text>
              {stateOf(tally(file, round))}
              {actions(`seg-${index}-${round}`, scope, tally(file, round), '本段')}
            </Box>
          ),
          ...question(scope, ` ${base} 的第 ${round + 1} 次修改`),
          isFixed && (
            <Text dimColor>
              {segment.fixed === 'cell'
                ? '    Notebook 单元格的改动不支持撤回'
                : '    这段 diff 被截断，不支持撤回'}
            </Text>
          ),
          ...body,
        ]
      }

      const body = !isOpen
        ? []
        : file.segments.length === 0
          ? [<Text dimColor>{'    没有可显示的 diff 内容'}</Text>]
          : file.segments.flatMap((_, round) => segmentOf(round))

      return [
        <Box
          flexDirection="row"
          justifyContent="space-between"
          backgroundColor={BAR}
          paddingX={1}
          marginTop={index === 0 ? 0 : 1}
        >
          <Button key={`file-${index}`} plain onPress={toggle(file.path)}>
            {`${isOpen ? '▾' : '▸'} ${MARK[file.status]} ${base}`}
            {folder !== '' && <Text dimColor>{` ${folder}`}</Text>}
          </Button>
          <Box flexDirection="row" gap={1} flexShrink={0}>
            {stateOf(sum)}
            {actions(`file-${index}`, whole, sum, '')}
            <Text color="success">{`+${file.additions}`}</Text>
            <Text color="error">{`−${file.deletions}`}</Text>
          </Box>
        </Box>,
        ...question(whole, ` ${base} 的全部改动`),
        ...body,
        isOpen && file.isCut && (
          <Text color="warning">{'    diff 过长，这里只显示了前面一部分'}</Text>
        ),
        wantsOpen && !isOpen && (
          <Text dimColor>{'    超出单次显示上限，请先折叠上面的文件再展开'}</Text>
        ),
      ]
    })

    const all = turn.files.reduce(
      (held, file) => {
        const one = tally(file)

        return { open: held.open + one.open, undone: held.undone + one.undone }
      },
      { open: 0, undone: 0 },
    )
    const everything: TurnDiffScope = { turnId: turn.id }

    return (
      <Box flexDirection="column">
        {/* Stepping between turns on the left; the pane's own switches at
            the right end, as the close mark sits on the row above the prompt. */}
        <Box flexDirection="row" justifyContent="space-between" width="100%">
          <Box flexDirection="row" gap={1}>
            {hasPrev && (
              <Button key="prev" label="‹ 上一轮" hotkey="p" onPress={step(-1)} />
            )}
            {hasNext && (
              <Button key="next" label="下一轮 ›" hotkey="n" onPress={step(1)} />
            )}
            {hasNext && (
              <Button key="latest" label="最新" hotkey="l" onPress={step(KEEP)} />
            )}
            <Text dimColor>{`${at + 1}/${list.length}`}</Text>
          </Box>
          <Box flexDirection="row" gap={1} flexShrink={0}>
            <Button
              key="band"
              label={isHidden ? '显示悬浮按钮' : '隐藏悬浮按钮'}
              onPress={() => flipBand($)}
            />
            <Button key="close" label="关闭" role="dismiss" onPress={() => shut($)} />
          </Box>
        </Box>
        <Text bold>{titleOf(turn)}</Text>
        <Box flexDirection="row" gap={1} marginBottom={all.open + all.undone > 0 ? 0 : 1}>
          <Text dimColor>{`${sum.files} 个文件`}</Text>
          <Text color="success">{`+${sum.additions}`}</Text>
          <Text color="error">{`−${sum.deletions}`}</Text>
          {!turn.isDone && <Text dimColor>· 进行中</Text>}
          {all.undone > 0 && (
            <Text color="warning">{`· 已撤回 ${all.undone}/${all.open + all.undone} 块`}</Text>
          )}
        </Box>
        {all.open + all.undone > 0 && (
          <Box flexDirection="row" gap={1} marginBottom={1}>
            {actions('turn', everything, all, '本轮')}
          </Box>
        )}
        {question(everything, '本轮的全部改动')}
        {turn.notes.map(note => (
          <Text color="warning">{note}</Text>
        ))}
        {files}
      </Box>
    )
  })
}
