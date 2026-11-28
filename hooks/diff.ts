import type {
  TurnDiffFile,
  TurnDiffSegment,
  TurnDiffStatus,
  TurnDiffTurn,
} from '../types'

/** One tool call's change to one file, before it is merged into a turn. */
export type Change = {
  path: string
  status: TurnDiffStatus
  patch: string
  additions: number
  deletions: number
  isCut: boolean
  /** Why the change cannot be undone, as a segment keeps it. */
  fixed?: 'cut' | 'cell'
  /** The file's lines ended in CRLF, which the patch does not keep. */
  isCrlf?: true
}

export type Captured = { changes: Change[]; notes: string[] }

type Hunk = {
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  lines: string[]
}

type Rec = Record<string, unknown>

/** The most diff text kept for one tool call's change to one file. */
const MAX_PATCH = 30_000
/** The most diff text kept for one file across a whole turn. */
const MAX_FILE = 60_000

// A `Code` source and a `Text` take tab and newline as their only control
// characters, so everything else is replaced before it is stored.
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g

export const clean = (text: string): string =>
  text.replace(/\r/g, '').replace(CONTROL, '�')

export const oneLine = (text: string): string =>
  clean(text).replace(/\s+/g, ' ').trim()

const rec = (value: unknown): Rec | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Rec)
    : undefined

const str = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined

const isHunk = (value: unknown): value is Hunk => {
  const hunk = rec(value)

  return (
    hunk !== undefined &&
    typeof hunk.oldStart === 'number' &&
    typeof hunk.oldLines === 'number' &&
    typeof hunk.newStart === 'number' &&
    typeof hunk.newLines === 'number' &&
    Array.isArray(hunk.lines) &&
    hunk.lines.every(line => typeof line === 'string')
  )
}

const hunksOf = (value: unknown): Hunk[] =>
  Array.isArray(value) ? value.filter(isHunk) : []

const linesOf = (text: string): string[] => {
  const lines = clean(text).split('\n')

  if (lines.at(-1) === '') {
    lines.pop()
  }

  return lines
}

/** A hunk replacing `before` whole with `after`: a new file, a notebook cell. */
const replaceHunk = (before: string, after: string): Hunk[] => {
  const gone = linesOf(before)
  const come = linesOf(after)

  if (gone.length === 0 && come.length === 0) {
    return []
  }

  return [
    {
      oldStart: gone.length === 0 ? 0 : 1,
      oldLines: gone.length,
      newStart: come.length === 0 ? 0 : 1,
      newLines: come.length,
      lines: [...gone.map(line => `-${line}`), ...come.map(line => `+${line}`)],
    },
  ]
}

const header = (hunk: Hunk, lines: readonly string[]): string => {
  // Counted from the lines kept, so a hunk cut short still parses.
  const old = lines.filter(line => line[0] === ' ' || line[0] === '-').length
  const now = lines.filter(line => line[0] === ' ' || line[0] === '+').length

  return `@@ -${hunk.oldStart},${old} +${hunk.newStart},${now} @@`
}

/** Hunks as unified-diff text, cut at a line once `MAX_PATCH` is reached. */
export const toPatch = (
  hunks: readonly Hunk[],
): Pick<Change, 'patch' | 'additions' | 'deletions' | 'isCut'> & {
  hasCr: boolean
} => {
  const parts: string[] = []
  let size = 0
  let additions = 0
  let deletions = 0
  let isCut = false

  const hasCr = hunks.some(hunk => hunk.lines.some(line => line.endsWith('\r')))

  for (const hunk of hunks) {
    const lines = hunk.lines.map(clean)
    additions += lines.filter(line => line[0] === '+').length
    deletions += lines.filter(line => line[0] === '-').length

    if (isCut) {
      continue
    }

    const kept: string[] = []

    for (const line of lines) {
      if (size + line.length + 1 > MAX_PATCH) {
        isCut = true
        break
      }

      kept.push(line)
      size += line.length + 1
    }

    if (kept.length > 0) {
      parts.push([header(hunk, kept), ...kept].join('\n'))
    }
  }

  return { patch: parts.join('\n'), additions, deletions, isCut, hasCr }
}

const change = (
  path: string,
  status: TurnDiffStatus,
  hunks: readonly Hunk[],
  /** The text the hunks were told from, when the caller has it. */
  text = '',
): Change => {
  const { hasCr, ...patched } = toPatch(hunks)

  return {
    path: oneLine(path),
    status,
    ...patched,
    ...(hasCr || text.includes('\r\n') ? { isCrlf: true as const } : {}),
    // Past the cut the change is not known: undoing the part kept would
    // leave the file half way between two states.
    ...(patched.isCut ? { fixed: 'cut' as const } : {}),
  }
}

export const NONE: Captured = { changes: [], notes: [] }

type Op = { sign: ' ' | '-' | '+'; line: string }

const CONTEXT = 3
/** Past this many cells the middle of a file is shown as one replaced block. */
const LCS_CELLS = 4_000_000

/** The edit script between two runs of lines that share no first or last line. */
const middleOps = (a: readonly string[], b: readonly string[]): Op[] => {
  const whole = (): Op[] => [
    ...a.map((line): Op => ({ sign: '-', line })),
    ...b.map((line): Op => ({ sign: '+', line })),
  ]

  if (a.length === 0 || b.length === 0 || a.length * b.length > LCS_CELLS) {
    return whole()
  }

  // The longest common subsequence, from the end: its length is under 2,001
  // at this cell count, so sixteen bits hold it.
  const width = b.length + 1
  const table = new Uint16Array((a.length + 1) * width)
  const cell = (i: number, j: number): number => table[i * width + j] ?? 0

  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      table[i * width + j] =
        a[i] === b[j]
          ? cell(i + 1, j + 1) + 1
          : Math.max(cell(i + 1, j), cell(i, j + 1))
    }
  }

  const ops: Op[] = []
  let i = 0
  let j = 0

  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      ops.push({ sign: ' ', line: a[i] ?? '' })
      i += 1
      j += 1
    } else if (cell(i + 1, j) >= cell(i, j + 1)) {
      ops.push({ sign: '-', line: a[i] ?? '' })
      i += 1
    } else {
      ops.push({ sign: '+', line: b[j] ?? '' })
      j += 1
    }
  }

  return [
    ...ops,
    ...a.slice(i).map((line): Op => ({ sign: '-', line })),
    ...b.slice(j).map((line): Op => ({ sign: '+', line })),
  ]
}

/** Hunks turning `before` into `after`, with three lines around each change. */
export const lineDiff = (before: string, after: string): Hunk[] => {
  const a = linesOf(before)
  const b = linesOf(after)
  const most = Math.min(a.length, b.length)
  let head = 0

  while (head < most && a[head] === b[head]) {
    head += 1
  }

  let tail = 0

  while (
    tail < most - head &&
    a[a.length - 1 - tail] === b[b.length - 1 - tail]
  ) {
    tail += 1
  }

  const same = (line: string): Op => ({ sign: ' ', line })
  const ops: Op[] = [
    ...a.slice(0, head).map(same),
    ...middleOps(a.slice(head, a.length - tail), b.slice(head, b.length - tail)),
    ...a.slice(a.length - tail).map(same),
  ]

  const ranges: [number, number][] = []

  ops.forEach((op, at) => {
    if (op.sign === ' ') {
      return
    }

    const from = Math.max(0, at - CONTEXT)
    const to = Math.min(ops.length - 1, at + CONTEXT)
    const last = ranges.at(-1)

    if (last !== undefined && from <= last[1] + 1) {
      last[1] = Math.max(last[1], to)
    } else {
      ranges.push([from, to])
    }
  })

  let cursor = 0
  let oldAt = 1
  let newAt = 1
  const pass = (until: number) => {
    for (; cursor < until; cursor += 1) {
      const sign = ops[cursor]?.sign
      oldAt += sign === '+' ? 0 : 1
      newAt += sign === '-' ? 0 : 1
    }
  }

  return ranges.map(([from, to]) => {
    pass(from)
    const part = ops.slice(from, to + 1)
    const oldLines = part.filter(op => op.sign !== '+').length
    const newLines = part.filter(op => op.sign !== '-').length
    const hunk: Hunk = {
      // A side with no lines names the line before, as `git diff` does.
      oldStart: oldLines === 0 ? oldAt - 1 : oldAt,
      oldLines,
      newStart: newLines === 0 ? newAt - 1 : newAt,
      newLines,
      lines: part.map(op => `${op.sign}${op.line}`),
    }
    pass(to + 1)

    return hunk
  })
}

/**
 * What changed on disk behind the tools' backs (a Bash command's work):
 * `was` is the file's text as last seen, absent when it never was; `now` its
 * text at this look, absent when the file is gone.
 */
export const drift = (
  file: TurnDiffFile,
  was: string | undefined,
  now: string | undefined,
): Change | undefined => {
  if (now === undefined) {
    return file.status === 'deleted'
      ? undefined
      : change(
          file.path,
          'deleted',
          was === undefined ? [] : lineDiff(was, ''),
          was,
        )
  }

  if (file.status === 'deleted') {
    return change(file.path, 'added', lineDiff('', now), now)
  }

  const hunks = was === undefined ? [] : lineDiff(was, now)

  return hunks.length === 0 ? undefined : change(file.path, 'modified', hunks)
}

const fromEdit = (input: Rec, result: Rec): Captured => {
  const path = str(result.filePath) ?? str(input.file_path)
  const hunks = hunksOf(result.structuredPatch)

  if (path === undefined || hunks.length === 0) {
    return NONE
  }

  const status = result.originalFile === null ? 'added' : 'modified'

  return { changes: [change(path, status, hunks)], notes: [] }
}

const fromWrite = (input: Rec, result: Rec): Captured => {
  const path = str(result.filePath) ?? str(input.file_path)
  const content = str(result.content) ?? str(input.content) ?? ''

  if (path === undefined) {
    return NONE
  }

  const patched = hunksOf(result.structuredPatch)

  if (result.type === 'create') {
    const hunks = patched.length > 0 ? patched : replaceHunk('', content)

    return { changes: [change(path, 'added', hunks, content)], notes: [] }
  }

  if (patched.length > 0) {
    return { changes: [change(path, 'modified', patched)], notes: [] }
  }

  // An update with no patch: nothing changed, or the engine had no diff.
  if (result.originalFile === content) {
    return NONE
  }

  return {
    changes: [change(path, 'modified', [])],
    notes: [`${oneLine(path)} 被整体重写，但没有拿到 diff（文件过大或 diff 超时）`],
  }
}

const fromNotebook = (input: Rec, result: Rec): Captured => {
  const path = str(result.notebook_path) ?? str(input.notebook_path)

  if (path === undefined || typeof result.error === 'string') {
    return NONE
  }

  const hunks = replaceHunk(
    str(result.old_source) ?? '',
    str(result.new_source) ?? '',
  )

  // A cell's source is not the file's own lines: the notebook holds it as
  // JSON, so the hunk shows the change and cannot be put back by it.
  return hunks.length === 0
    ? NONE
    : {
        changes: [{ ...change(path, 'modified', hunks), fixed: 'cell' }],
        notes: [],
      }
}

const fromBash = (result: Rec, isReadOnly: boolean): Captured => {
  const diff = rec(result.bashEditDiff)

  if (diff === undefined) {
    return NONE
  }

  const changes: Change[] = []
  const notes: string[] = []
  const seen = new Set<string>()

  for (const entry of Array.isArray(diff.files) ? diff.files : []) {
    const file = rec(entry)
    const path = str(file?.filePath)

    if (file === undefined || path === undefined) {
      continue
    }

    const status =
      file.deleted === true ? 'deleted' : file.created === true ? 'added' : 'modified'
    const one = change(path, status, hunksOf(file.hunks))
    seen.add(one.path)
    changes.push(one)
  }

  // Files the command changed that the engine listed without a diff.
  for (const entry of Array.isArray(diff.changedFiles) ? diff.changedFiles : []) {
    const path = str(entry)

    if (path !== undefined && !seen.has(oneLine(path))) {
      seen.add(oneLine(path))
      changes.push(change(path, 'modified', []))
    }
  }

  if (typeof diff.moreFiles === 'number' && diff.moreFiles > 0) {
    notes.push(`Bash 命令还改动了另外 ${diff.moreFiles} 个文件，未提供 diff`)
  }

  if (diff.unavailable === true && !isReadOnly && changes.length === 0) {
    notes.push('有 Bash 命令可能改动了文件，但没有拿到 diff')
  }

  return { changes, notes }
}

/** The tools whose results carry a change to a file on disk. */
export const WATCHED: ReadonlySet<string> = new Set([
  'Edit',
  'Write',
  'NotebookEdit',
  'Bash',
])

/**
 * What one answered tool call changed, read from its result as the engine
 * recorded it. Every field is checked: a shape this build lacks reads as none.
 */
export const capture = (
  tool: string,
  input: unknown,
  result: unknown,
  isReadOnly: boolean,
): Captured => {
  const given = rec(input) ?? {}
  const got = rec(result)

  // A staged edit was held for review: the file on disk is unchanged.
  if (got === undefined || got.staged === true) {
    return NONE
  }

  switch (tool) {
    case 'Edit':
      return fromEdit(given, got)
    case 'Write':
      return fromWrite(given, got)
    case 'NotebookEdit':
      return fromNotebook(given, got)
    case 'Bash':
      return fromBash(got, isReadOnly)
    default:
      return NONE
  }
}

const sizeOf = (file: TurnDiffFile): number =>
  file.segments.reduce((size, segment) => size + segment.patch.length, 0)

const segmentOf = (one: Change): TurnDiffSegment => ({
  patch: one.patch,
  kind: one.status,
  ...(one.fixed === undefined ? {} : { fixed: one.fixed }),
  // Only a file made anew has no line ends of its own to go by.
  ...(one.isCrlf === true && one.status !== 'modified' ? { isCrlf: true } : {}),
  undone: [],
})

/** Whether `path` lies in the workspace: under the session's project root. */
export const isInside = (path: string, root: string): boolean => {
  const base = root.endsWith('/') ? root : `${root}/`

  return root !== '' && (path === root || path.startsWith(base))
}

const nameOf = (path: string, root: string): string => {
  const base = root.endsWith('/') ? root : `${root}/`

  return isInside(path, root) && path !== root ? path.slice(base.length) : path
}

/**
 * `found` less every file outside the workspace: a scratch script or a file
 * of another project is no change to this one. Notes go with the last file.
 */
export const within = (found: Captured, root: string): Captured => {
  const changes = found.changes.filter(one => isInside(one.path, root))
  const isEmptied = found.changes.length > 0 && changes.length === 0

  return { changes, notes: isEmptied ? [] : found.notes }
}

/** Turns as an earlier version kept them, less the files outside the workspace. */
export const prune = (
  list: readonly TurnDiffTurn[],
  root: string,
): TurnDiffTurn[] =>
  list
    .map(turn => ({
      ...turn,
      files: turn.files.filter(file => isInside(file.path, root)),
    }))
    .filter(turn => !turn.isDone || turn.files.length > 0 || turn.notes.length > 0)

const statusAfter = (
  before: TurnDiffStatus,
  next: TurnDiffStatus,
): TurnDiffStatus => {
  if (next === 'deleted') {
    return 'deleted'
  }

  if (before === 'deleted') {
    return 'modified'
  }

  return before === 'added' ? 'added' : next
}

const mergeOne = (
  files: readonly TurnDiffFile[],
  one: Change,
  cwd: string,
): TurnDiffFile[] => {
  const held = files.find(file => file.path === one.path)

  if (held === undefined) {
    return [
      ...files,
      {
        path: one.path,
        name: nameOf(one.path, cwd),
        status: one.status,
        additions: one.additions,
        deletions: one.deletions,
        segments: one.patch === '' ? [] : [segmentOf(one)],
        isCut: one.isCut,
      },
    ]
  }

  const hasRoom = sizeOf(held) + one.patch.length <= MAX_FILE
  const merged: TurnDiffFile = {
    ...held,
    status: statusAfter(held.status, one.status),
    additions: held.additions + one.additions,
    deletions: held.deletions + one.deletions,
    segments:
      one.patch !== '' && hasRoom
        ? [...held.segments, segmentOf(one)]
        : held.segments,
    isCut: held.isCut || one.isCut || (one.patch !== '' && !hasRoom),
  }

  return files.map(file => (file === held ? merged : file))
}

/** `turn` with one tool call's changes and notes merged in. */
export const merge = (
  turn: TurnDiffTurn,
  found: Captured,
  cwd: string,
): TurnDiffTurn => ({
  ...turn,
  files: found.changes.reduce<TurnDiffFile[]>(
    (files, one) => mergeOne(files, one, cwd),
    turn.files,
  ),
  notes: [...turn.notes, ...found.notes.filter(note => !turn.notes.includes(note))],
})

export const hasChanges = (turn: TurnDiffTurn): boolean =>
  turn.files.length > 0 || turn.notes.length > 0

export const totals = (
  turn: TurnDiffTurn,
): { files: number; additions: number; deletions: number } => ({
  files: turn.files.length,
  additions: turn.files.reduce((sum, file) => sum + file.additions, 0),
  deletions: turn.files.reduce((sum, file) => sum + file.deletions, 0),
})

export { sizeOf }

/** One row of a patch as the pane draws it: a line, or the lines between hunks. */
export type Row =
  | { kind: 'gap'; count: number }
  /** Where a hunk starts: `index` is its place in the patch. */
  | { kind: 'hunk'; index: number }
  | {
      kind: 'line'
      sign: ' ' | '+' | '-' | '\\'
      /** The line's number in the old file, absent on an added line. */
      old?: number
      /** Its number in the new file, absent on a removed line. */
      now?: number
      text: string
    }

const HEADER = /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@/

/**
 * A stored patch read back into rows, with a `gap` wherever old lines were
 * left out: before the first hunk and between two, and a `hunk` row at the
 * start of each.
 */
export const rowsOf = (patch: string): Row[] => {
  const rows: Row[] = []
  let old = 0
  let now = 0
  // The last old line a hunk has covered so far.
  let covered = 0
  let index = 0

  for (const line of patch.split('\n')) {
    const head = HEADER.exec(line)

    if (head !== null) {
      const oldStart = Number(head[1])
      const oldLines = Number(head[2])
      // A hunk with no old lines names the line before it.
      const first = oldLines === 0 ? oldStart + 1 : oldStart

      if (first - covered - 1 > 0) {
        rows.push({ kind: 'gap', count: first - covered - 1 })
      }

      rows.push({ kind: 'hunk', index })
      index += 1

      old = first
      now = Number(head[4]) === 0 ? Number(head[3]) + 1 : Number(head[3])
      covered = first + oldLines - 1
      continue
    }

    const sign = line[0]
    const text = line.slice(1)

    if (sign === '+') {
      rows.push({ kind: 'line', sign, now, text })
      now += 1
    } else if (sign === '-') {
      rows.push({ kind: 'line', sign, old, text })
      old += 1
    } else if (sign === ' ') {
      rows.push({ kind: 'line', sign, old, now, text })
      old += 1
      now += 1
    } else if (sign === '\\') {
      rows.push({ kind: 'line', sign, text: text.trim() })
    }
  }

  return rows
}

/** One hunk of a stored patch, as an undo or a redo reads it. */
export type Part = {
  /** The hunk's own text, header and lines, as the patch holds it. */
  text: string
  /** The first old line it covers, counted from 1; its first new line. */
  oldAt: number
  newAt: number
  /** Its lines with their signs: ` `, `-` and `+` alone. */
  lines: string[]
  /** True when the old side, or the new, ends without a newline. */
  isOldBare: boolean
  isNewBare: boolean
}

/** The hunks of a stored patch, in order. */
export const partsOf = (patch: string): Part[] => {
  const parts: Part[] = []
  let text: string[] = []
  let part: Part | undefined
  const close = () => {
    if (part !== undefined) {
      parts.push({ ...part, text: text.join('\n') })
    }
  }

  for (const line of patch.split('\n')) {
    const head = HEADER.exec(line)

    if (head !== null) {
      close()
      text = [line]
      part = {
        text: '',
        // A side with no lines names the line before it.
        oldAt: Number(head[2]) === 0 ? Number(head[1]) + 1 : Number(head[1]),
        newAt: Number(head[4]) === 0 ? Number(head[3]) + 1 : Number(head[3]),
        lines: [],
        isOldBare: false,
        isNewBare: false,
      }
      continue
    }

    if (part === undefined) {
      continue
    }

    text.push(line)
    const sign = line[0]

    if (sign === ' ' || sign === '-' || sign === '+') {
      part.lines.push(line)
    } else if (sign === '\\') {
      // "No newline at end of file" speaks of the line above it.
      const above = part.lines.at(-1)?.[0]
      part.isOldBare ||= above !== '+'
      part.isNewBare ||= above !== '-'
    }
  }

  close()

  return parts
}
