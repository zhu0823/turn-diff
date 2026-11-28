import type {
  TurnDiffFile,
  TurnDiffScope,
  TurnDiffSegment,
  TurnDiffTurn,
  TurnDiffWay,
} from '../types'
import type { Part } from './diff'
import { clean, partsOf } from './diff'

/**
 * A file as an undo works on it: its lines as the disk holds them, a carriage
 * return or a control character and all, so a line no hunk touches is written
 * back byte for byte.
 */
export type Sheet = {
  lines: string[]
  /** False when no file is there. */
  isThere: boolean
  /** Whether the last line ends in a newline. */
  hasEnd: boolean
  /** Whether its lines end in CRLF: a line put back gets the same. */
  isCrlf: boolean
}

export const sheetOf = (text: string | undefined): Sheet => {
  if (text === undefined) {
    return { lines: [], isThere: false, hasEnd: true, isCrlf: false }
  }

  const lines = text.split('\n')
  const hasEnd = lines.at(-1) === ''

  if (hasEnd) {
    lines.pop()
  }

  return { lines, isThere: true, hasEnd, isCrlf: text.includes('\r\n') }
}

export const textOf = (sheet: Sheet): string =>
  sheet.lines.join('\n') + (sheet.hasEnd && sheet.lines.length > 0 ? '\n' : '')

/**
 * Why a hunk is left alone:
 * - `fixed`: its record cannot be undone at all (cut short, a notebook's);
 * - `changed`: the lines it would take out are not in the file any more;
 * - `missing`: the file is gone;
 * - `extra`: taking it back would delete the file, which holds more than it;
 * - `taken`: putting it back would make the file, which is there already;
 * - `lossy`: a line of it held a character the record did not keep;
 * - `unread`: the file could not be read (too large, not a file);
 * - `failed`: the write itself did not go through.
 */
export type Block =
  | 'fixed'
  | 'changed'
  | 'missing'
  | 'extra'
  | 'taken'
  | 'lossy'
  | 'unread'
  | 'failed'

/**
 * How one hunk came out: `done`, the sheet was changed; `same`, the sheet
 * already read as wanted, so only the hunk's mark is to change; or a block.
 */
export type Verdict = 'done' | 'same' | Block

const REPLACED = '�'

/** Every place `side` stands in `lines`, as indexes of its first line. */
const places = (lines: readonly string[], side: readonly string[]): number[] => {
  const found: number[] = []

  for (let at = 0; at + side.length <= lines.length; at += 1) {
    let isSame = true

    for (let i = 0; i < side.length && isSame; i += 1) {
      isSame = lines[at + i] === side[i]
    }

    if (isSame) {
      found.push(at)
    }
  }

  return found
}

/**
 * Takes one hunk back out of `sheet` (`undo`) or puts it in again (`redo`),
 * by content: the lines the hunk would remove are looked for where they
 * stand now, nearest the line it recorded, since changes made elsewhere in
 * the file since have moved them. Not found, nothing is written: the lines
 * were changed by something else, and that change is not this hunk's to lose.
 *
 * `held` is the hunk's tool call: what it did to the file itself, and the
 * line ends of a file it made or removed. `isLone`: it is that call's only hunk.
 */
export const turnOne = (
  sheet: Sheet,
  part: Part,
  held: Pick<TurnDiffSegment, 'kind' | 'isCrlf'>,
  way: TurnDiffWay,
  isLone: boolean,
): { sheet: Sheet; verdict: Verdict } => {
  const { kind } = held
  // The sign of the lines to take out, and of those to put in.
  const out = way === 'undo' ? '+' : '-'
  const into = way === 'undo' ? '-' : '+'
  const side = (sign: string): string[] =>
    part.lines
      .filter(line => line[0] === ' ' || line[0] === sign)
      .map(line => line.slice(1))
  const source = side(out)
  const target = side(into)
  const own = part.lines.filter(line => line[0] === into)
  const makes = kind === (way === 'undo' ? 'deleted' : 'added')
  const removes = kind === (way === 'undo' ? 'added' : 'deleted')
  const stop = (verdict: Verdict) => ({ sheet, verdict })

  if (!sheet.isThere && !makes) {
    return stop(removes ? 'same' : 'missing')
  }

  // The record replaced what it could not keep: written back, the line
  // would differ from the one that was there.
  if (part.lines.some(line => line[0] !== ' ' && line.includes(REPLACED))) {
    return stop('lossy')
  }

  const lines = sheet.isThere ? sheet.lines : []
  const seen = lines.map(clean)
  // Wanted already: the lines to put in are there, those to take out are not.
  const isSame = own.length > 0 && places(seen, target).length > 0
  let at: number

  if (source.length === 0) {
    // Nothing to find it by: only an empty file says where the lines go.
    if (lines.length > 0) {
      return stop(isSame ? 'same' : makes ? 'taken' : 'changed')
    }

    at = 0
  } else {
    const hint = (way === 'undo' ? part.newAt : part.oldAt) - 1
    const found = places(seen, source)
    const near = found.reduce<number | undefined>(
      (best, one) =>
        best === undefined || Math.abs(one - hint) < Math.abs(best - hint)
          ? one
          : best,
      undefined,
    )

    if (near === undefined) {
      return stop(isSame ? 'same' : 'changed')
    }

    at = near
  }

  const isWhole = lines.length === source.length

  // Deleting the file is taking back all of it: with more in it than this
  // hunk put there, the rest would be lost with it.
  if (removes && isLone && !(isWhole && target.length === 0)) {
    return stop('extra')
  }

  // A file made again gets the line ends its record says it had: one whose
  // ends are otherwise now would not come back as it is.
  if (removes && isWhole && sheet.isCrlf !== (held.isCrlf === true)) {
    return stop('lossy')
  }

  // An empty file has no line ends to go by, nor has one not there.
  const isCrlf = lines.length > 0 ? sheet.isCrlf : held.isCrlf === true

  const put: string[] = []
  let from = at

  for (const line of part.lines) {
    if (line[0] === ' ') {
      // A line both sides share stays as the disk holds it.
      put.push(lines[from] ?? line.slice(1))
      from += 1
    } else if (line[0] === out) {
      from += 1
    } else {
      put.push(`${line.slice(1)}${isCrlf ? '\r' : ''}`)
    }
  }

  const next = [...lines.slice(0, at), ...put, ...lines.slice(at + source.length)]
  const isAtEnd = at + source.length === lines.length
  const isBare = way === 'undo' ? part.isOldBare : part.isNewBare
  const wasBare = way === 'undo' ? part.isNewBare : part.isOldBare
  let hasEnd = sheet.hasEnd

  if (!sheet.isThere || lines.length === 0) {
    hasEnd = !isBare
  } else if (isAtEnd && isBare !== wasBare) {
    hasEnd = !isBare
  }

  return {
    sheet: {
      lines: next,
      isThere: !(removes && next.length === 0),
      hasEnd,
      isCrlf,
    },
    verdict: 'done',
  }
}

/** One hunk an undo or redo covers, and how it came out. */
export type Step = { segment: number; hunk: number; verdict: Verdict }

/** The hunks of `file` that `scope` covers, as `[segment, hunk]`, in file order. */
const covered = (
  file: TurnDiffFile,
  scope: TurnDiffScope,
  way: TurnDiffWay,
): { segment: number; hunk: number; part: Part; isLone: boolean }[] =>
  file.segments.flatMap((segment, at) => {
    if (scope.segment !== undefined && scope.segment !== at) {
      return []
    }

    const parts = partsOf(segment.patch)

    return parts.flatMap((part, hunk) => {
      const isUndone = segment.undone.includes(hunk)
      const isCovered = scope.hunk === undefined || scope.hunk === hunk

      // An undo is for what stands, a redo for what was undone.
      return isCovered && isUndone === (way === 'redo')
        ? [{ segment: at, hunk, part, isLone: parts.length === 1 }]
        : []
    })
  })

/**
 * Runs `scope`'s hunks of one file over its sheet: an undo from the last
 * hunk back to the first, a redo from the first on, as the changes were laid
 * one on another. A hunk that cannot go is left, and so, by itself, is any
 * hunk resting on it: its lines are then not there to be found.
 */
export const turnFile = (
  file: TurnDiffFile,
  scope: TurnDiffScope,
  way: TurnDiffWay,
  start: Sheet | 'unread',
): { sheet: Sheet | undefined; steps: Step[] } => {
  const hunks = covered(file, scope, way)
  const order = way === 'undo' ? [...hunks].reverse() : hunks
  let sheet = start === 'unread' ? undefined : start
  const steps = order.map(({ segment, hunk, part, isLone }): Step => {
    const held = file.segments[segment]

    if (held === undefined || held.fixed !== undefined) {
      return { segment, hunk, verdict: 'fixed' }
    }

    if (sheet === undefined) {
      return { segment, hunk, verdict: 'unread' }
    }

    const turned = turnOne(sheet, part, held, way, isLone)
    sheet = turned.sheet

    return { segment, hunk, verdict: turned.verdict }
  })

  return { sheet, steps }
}

/** The files of `turn` that `scope` covers. */
export const filesIn = (turn: TurnDiffTurn, scope: TurnDiffScope): TurnDiffFile[] =>
  turn.files.filter(file => scope.path === undefined || scope.path === file.path)

/** How many hunks of `file` an undo could take back, and how many are undone. */
export const tally = (
  file: TurnDiffFile,
  segment?: number,
): { open: number; undone: number; fixed: number } => {
  const sum = { open: 0, undone: 0, fixed: 0 }

  file.segments.forEach((one, at) => {
    if (segment !== undefined && segment !== at) {
      return
    }

    const count = partsOf(one.patch).length

    if (one.fixed !== undefined) {
      sum.fixed += count
    } else {
      sum.undone += one.undone.length
      sum.open += count - one.undone.length
    }
  })

  return sum
}

/** `turns` with the hunks of `steps` that went through marked as they stand. */
export const marked = (
  turns: readonly TurnDiffTurn[],
  turnId: string,
  path: string,
  steps: readonly Step[],
  way: TurnDiffWay,
): TurnDiffTurn[] =>
  turns.map(turn =>
    turn.id !== turnId
      ? turn
      : {
          ...turn,
          files: turn.files.map(file =>
            file.path !== path
              ? file
              : {
                  ...file,
                  segments: file.segments.map((segment, at) => {
                    const hunks = steps
                      .filter(
                        step =>
                          step.segment === at &&
                          (step.verdict === 'done' || step.verdict === 'same'),
                      )
                      .map(step => step.hunk)

                    if (hunks.length === 0) {
                      return segment
                    }

                    return {
                      ...segment,
                      undone:
                        way === 'undo'
                          ? [...new Set([...segment.undone, ...hunks])].sort(
                              (a, b) => a - b,
                            )
                          : segment.undone.filter(hunk => !hunks.includes(hunk)),
                    }
                  }),
                },
          ),
        },
  )

/**
 * The title of the first change made to `path` after the hunks an undo of
 * `scope` covers that still stands: what most likely holds a blocked undo.
 * `titleOf` names a turn; a later call of the same turn is named by number.
 */
export const laterOn = (
  turns: readonly TurnDiffTurn[],
  scope: TurnDiffScope,
  path: string,
  segment: number,
  titleOf: (turn: TurnDiffTurn) => string,
): string | undefined => {
  const at = turns.findIndex(turn => turn.id === scope.turnId)
  const own = turns[at]?.files.find(file => file.path === path)
  const stands = (file: TurnDiffFile, from: number): number =>
    file.segments.findIndex(
      (one, index) =>
        index >= from &&
        one.fixed === undefined &&
        one.undone.length < partsOf(one.patch).length,
    )

  if (own !== undefined) {
    const next = stands(own, segment + 1)

    if (next !== -1) {
      return `本轮第 ${next + 1} 次修改`
    }
  }

  for (const turn of turns.slice(at + 1)) {
    const file = turn.files.find(one => one.path === path)

    if (file !== undefined && stands(file, 0) !== -1) {
      return `「${titleOf(turn)}」`
    }
  }

  return undefined
}

/**
 * The nearest change made to `path` before the hunks a redo of `scope` covers
 * that is undone: what a blocked redo most likely rests on.
 */
export const earlierOff = (
  turns: readonly TurnDiffTurn[],
  scope: TurnDiffScope,
  path: string,
  segment: number,
  titleOf: (turn: TurnDiffTurn) => string,
): string | undefined => {
  const at = turns.findIndex(turn => turn.id === scope.turnId)
  const own = turns[at]?.files.find(file => file.path === path)
  const isOff = (file: TurnDiffFile, before: number): number =>
    file.segments.findLastIndex(
      (one, index) => index < before && one.undone.length > 0,
    )

  if (own !== undefined) {
    const last = isOff(own, segment)

    if (last !== -1) {
      return `本轮第 ${last + 1} 次修改`
    }
  }

  for (const turn of turns.slice(0, Math.max(0, at)).reverse()) {
    const file = turn.files.find(one => one.path === path)

    if (file !== undefined && isOff(file, file.segments.length) !== -1) {
      return `「${titleOf(turn)}」`
    }
  }

  return undefined
}
