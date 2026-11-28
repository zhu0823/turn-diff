export type TurnDiffStatus = 'added' | 'modified' | 'deleted'

/** One tool call's change to one file: the unit the pane calls 「段」. */
export type TurnDiffSegment = {
  /** The call's unified-diff hunks; each `@@` hunk is one 「块」. */
  patch: string
  /** What the call did to the file itself: made it, changed it, removed it. */
  kind: TurnDiffStatus
  /**
   * Why it cannot be undone, absent when it can: `cut`, its diff was cut
   * short, so the rest of the change is not known; `cell`, a notebook cell's
   * source, which is not the file's own lines.
   */
  fixed?: 'cut' | 'cell'
  /**
   * Set on a call that made or removed the file, when its lines ended in
   * CRLF: the hunks keep no line ends, and a file made again needs them.
   */
  isCrlf?: true
  /** The hunks, by their place in `patch`, that are undone on disk now. */
  undone: number[]
}

/** One file a turn changed, with the hunks of every tool call that touched it. */
export type TurnDiffFile = {
  /** Absolute path: the file's identity within a turn. */
  path: string
  /** The path as shown: relative to the session's cwd when under it. */
  name: string
  status: TurnDiffStatus
  additions: number
  deletions: number
  /** One entry per tool call that left a diff, in the order they ran. */
  segments: TurnDiffSegment[]
  /** True when part of the diff was left out to stay within the size caps. */
  isCut: boolean
}

/** One run of the main loop: a prompt, and what it changed on disk. */
export type TurnDiffTurn = {
  id: string
  prompt: string
  startedAt: number
  isDone: boolean
  files: TurnDiffFile[]
  notes: string[]
}

/** `undo` takes a change back off the disk; `redo` puts an undone one back. */
export type TurnDiffWay = 'undo' | 'redo'

/**
 * What an undo or redo covers: the whole turn, or with `path` one file, with
 * `segment` one tool call's change to it, with `hunk` one hunk of that.
 */
export type TurnDiffScope = {
  turnId: string
  path?: string
  segment?: number
  hunk?: number
}

/**
 * An undo or redo the person pressed and has not confirmed yet, with what a
 * dry run against the disk found it would do.
 */
export type TurnDiffAsk = TurnDiffScope & {
  way: TurnDiffWay
  /** Hunks it would change on disk. */
  count: number
  /** Hunks the disk already holds as wanted: only their mark would change. */
  same: number
  /** One line for each hunk it must leave alone, with the reason. */
  held: string[]
  /** The dry run's outcome in one string: a confirm re-runs it and compares. */
  sign: string
  /** True when the disk changed between the press and the confirm. */
  isStale: boolean
}

/** What the pane shows: `turnId` null follows the latest turn. */
export type TurnDiffView = {
  turnId: string | null
  /** Paths whose open/closed state the person flipped from the default. */
  toggled: string[]
  /** The undo or redo waiting for its confirmation. */
  ask: TurnDiffAsk | null
}

/** One hunk the person undid or redid that the model has not been told of. */
export type TurnDiffUnsaid = {
  /** Turn, path, segment and hunk in one string: the hunk's identity. */
  key: string
  /** The file's path as shown. */
  name: string
  way: TurnDiffWay
}

declare module 'claude-code' {
  interface PluginState {
    'turn-diff': {
      turns: Shaped<TurnDiffTurn[]>
      view: Shaped<TurnDiffView>
      /** Undos and redos made in the pane since the last prompt. */
      unsaid: Shaped<TurnDiffUnsaid[]>
      /** True once the person closed the row above the prompt. */
      isBandHidden: boolean
    }
  }
}
