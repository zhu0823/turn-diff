import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { TurnDiffTurn } from '../types'
import type { Captured, Change, Row } from './diff'
import {
  NONE,
  WATCHED,
  capture,
  drift,
  hasChanges,
  merge,
  oneLine,
  prune,
  rowsOf,
  sizeOf,
  totals,
  within,
} from './diff'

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
  shape: 'turns-1',
})
const isBandHidden = atom(
  { plugin: 'turn-diff', key: 'isBandHidden' } as const,
  false,
)
const view = atom(
  { plugin: 'turn-diff', key: 'view' } as const,
  { turnId: null, toggled: [] },
  { shape: 'view-1' },
)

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
): Promise<{ text: string } | 'gone' | 'unknown'> => {
  const stat = await $.fs.stat(path).catch(() => undefined)

  if (stat === undefined) {
    // A stat fails for more than a missing file: only `exists` says gone.
    return (await $.fs.exists(path).catch(() => true)) ? 'unknown' : 'gone'
  }

  if (stat.kind !== 'file' || stat.size > SNAP_BYTES) {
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
    // A view following the latest turn starts each one with its own defaults.
    await update($, view, held =>
      held.turnId === null && held.toggled.length > 0
        ? { turnId: null, toggled: [] }
        : held,
    )

    return next(e)
  })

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

        return { turnId: isLatest ? null : target.id, toggled: [] }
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

    const lineOf = (row: Row) => {
      if (row.kind === 'gap') {
        return (
          <Box flexDirection="row" paddingY={0}>
            <Text dimColor>{`${' '.repeat(GUTTER)}⋯ ${row.count} 行未改动`}</Text>
          </Box>
        )
      }

      const gutter = `${pad(row.old)} ${pad(row.now)} ${SIGN[row.sign]} `
      const tint = tintOf(row.sign)

      return (
        <Box flexDirection="row" {...(tint === undefined ? {} : { backgroundColor: tint })}>
          <Box width={GUTTER} flexShrink={0}>
            <Text dimColor>{gutter}</Text>
          </Box>
          <Box flexGrow={1} flexShrink={1}>
            <Text dimColor={row.sign === '\\'}>{row.text === '' ? ' ' : row.text}</Text>
          </Box>
        </Box>
      )
    }

    const richOf = (patch: string) => {
      const rows = rowsOf(patch)
      const kept = rows.slice(0, Math.max(0, room))
      room -= kept.length

      return (
        <Box mono flexDirection="column">
          {kept.map(lineOf)}
          {kept.length < rows.length && (
            <Text dimColor>{`${' '.repeat(GUTTER)}还有 ${rows.length - kept.length} 行未显示，折叠其他文件后可见`}</Text>
          )}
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

      const body = !isOpen
        ? []
        : file.patches.length === 0
          ? [<Text dimColor>{'    没有可显示的 diff 内容'}</Text>]
          : file.patches.flatMap((patch, round) => [
              file.patches.length > 1 && (
                <Text dimColor>{`    第 ${round + 1} 次修改`}</Text>
              ),
              isRich ? (
                richOf(patch)
              ) : (
                <Code format="diff" path={file.path} source={patch} />
              ),
            ])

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
            <Text color="success">{`+${file.additions}`}</Text>
            <Text color="error">{`−${file.deletions}`}</Text>
          </Box>
        </Box>,
        ...body,
        isOpen && file.isCut && (
          <Text color="warning">{'    diff 过长，这里只显示了前面一部分'}</Text>
        ),
        wantsOpen && !isOpen && (
          <Text dimColor>{'    超出单次显示上限，请先折叠上面的文件再展开'}</Text>
        ),
      ]
    })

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
        <Box flexDirection="row" gap={1} marginBottom={1}>
          <Text dimColor>{`${sum.files} 个文件`}</Text>
          <Text color="success">{`+${sum.additions}`}</Text>
          <Text color="error">{`−${sum.deletions}`}</Text>
          {!turn.isDone && <Text dimColor>· 进行中</Text>}
        </Box>
        {turn.notes.map(note => (
          <Text color="warning">{note}</Text>
        ))}
        {files}
      </Box>
    )
  })
}
