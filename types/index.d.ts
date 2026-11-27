export type TurnDiffStatus = 'added' | 'modified' | 'deleted'

/** One file a turn changed, with the hunks of every tool call that touched it. */
export type TurnDiffFile = {
  /** Absolute path: the file's identity within a turn. */
  path: string
  /** The path as shown: relative to the session's cwd when under it. */
  name: string
  status: TurnDiffStatus
  additions: number
  deletions: number
  /** Unified-diff hunks, one entry per tool call, in the order they ran. */
  patches: string[]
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

/** What the pane shows: `turnId` null follows the latest turn. */
export type TurnDiffView = {
  turnId: string | null
  /** Paths whose open/closed state the person flipped from the default. */
  toggled: string[]
}

declare module 'claude-code' {
  interface PluginState {
    'turn-diff': {
      turns: Shaped<TurnDiffTurn[]>
      view: Shaped<TurnDiffView>
      /** True once the person closed the row above the prompt. */
      isBandHidden: boolean
    }
  }
}
