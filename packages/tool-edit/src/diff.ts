/**
 * Diff generation and replace-mode utilities for the edit tool.
 *
 * Provides diff string generation and the replace-mode edit logic used by
 * replace.ts. The original imported `diffLineRuns`/`diffLines` and
 * `structuredPatchHunks` from `@oh-my-pi/pi-natives`; they are reimplemented
 * here as a compact linear-space LCS (Hirschberg-style) line diff plus a
 * unified-hunk emitter, so the package stays dependency-light.
 * Ported from @oh-my-pi/pi-coding-agent (https://github.com/can1357/oh-my-pi). MIT License. Copyright (c) 2025 Mario Zechner, Copyright (c) 2025-2026 Can Bölük.
 */
import { withErrorKind } from '@hy-sde-org/dsh-hashline'
import { findMatch } from './replace.ts'
import { DEFAULT_FUZZY_THRESHOLD } from './replace.ts'
import type { ReplaceStrategy } from './replace.ts'
import type { BlockContextSource } from './block-context.ts'
import { findBlockContextLines } from './block-context.ts'
import { adjustIndentation, normalizeToLF } from './normalize.ts'

export interface DiffResult {
  diff: string
  firstChangedLine: number | undefined
}

export interface DiffError {
  error: string
}

export interface DiffHunk {
  changeContext?: string
  oldStartLine?: number
  newStartLine?: number
  hasContextLines: boolean
  oldLines: string[]
  newLines: string[]
  isEndOfFile: boolean
}

export class ParseError extends Error {
  constructor(
    message: string,
    readonly lineNumber?: number,
  ) {
    super(lineNumber !== undefined ? `Line ${lineNumber}: ${message}` : message)
    this.name = 'ParseError'
  }
}

export class ApplyPatchError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ApplyPatchError'
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// Line diff machinery (hand-rolled)
// ═══════════════════════════════════════════════════════════════════════════

/** One primitive edit-script step in absolute coordinates. */
type Op =
  | { type: 'keep'; a: number; count: number }
  | { type: 'del'; a: number; count: number }
  | { type: 'ins'; a: number; b: number; count: number }

/** LCS lengths of every prefix of `y` against all of `x`, as one row. */
function lcsLengths(x: string[], y: string[]): Int32Array {
  // row[j] = LCS over consumed x lines and y[0..j) — roll columns only.
  const row = new Int32Array(y.length + 1)
  for (const xLine of x) {
    for (let j = y.length - 1; j >= 0; j--) {
      row[j + 1] = xLine === (y[j] ?? '') ? (row[j] ?? 0) + 1 : Math.max(row[j + 1] ?? 0, row[j] ?? 0)
    }
  }
  return row
}

/**
 * Divide-and-conquer longest-common-subsequence diff (Hirschberg's
 * linear-space algorithm). Emits `Op`s directly into `out`. `aLo`/`aHi` are
 * absolute indices into `a`, `bLo`/`bHi` into `b`. Guaranteed O(|a|·|b|) time
 * and O(|a|+|b|) space.
 */
function diffRange(a: string[], aLo: number, aHi: number, b: string[], bLo: number, bHi: number, out: Op[]): void {
  // Trim a common prefix (mutual single-line prefix of the whole file).
  let n = aHi - aLo
  let m = bHi - bLo
  while (n > 0 && m > 0 && a[aLo] === b[bLo]) {
    out.push({ type: 'keep', a: aLo, count: 1 })
    aLo++
    bLo++
    n--
    m--
  }
  // Trim a common suffix.
  while (n > 0 && m > 0 && a[aLo + n - 1] === b[bLo + m - 1]) {
    n--
    m--
  }
  if (n === 0) {
    if (m > 0) out.push({ type: 'ins', a: aLo, b: bLo, count: m })
    return
  }
  if (m === 0) {
    out.push({ type: 'del', a: aLo, count: n })
    return
  }
  if (n + m <= 64 || n < 2) {
    // Tiny block: emit as delete-all + insert-all. Optimal base cases are not
    // worth the bookkeeping; keeps the algorithm obviously correct.
    // n < 2 must also take this path: mid = n >> 1 would be 0, the forward
    // LCS table would be all zeros, bestJ would stay 0 when the single old
    // line is absent from the new side, and the right half would recurse on
    // identical arguments forever (RangeError: Maximum call stack size
    // exceeded — reproduced with a 1-line old_string replaced by a ~95-line
    // block that drops the marker).
    out.push({ type: 'del', a: aLo, count: n })
    out.push({ type: 'ins', a: aLo, b: bLo, count: m })
    return
  }

  // Hirschberg split: partition `b` where the first half of `a` and the
  // reversed second half of `a` best align.
  const mid = n >> 1
  const midAbs = aLo + mid
  const forward = lcsLengths(
    a.slice(aLo, midAbs),
    b.slice(bLo, bLo + m),
  )
  const backA = a.slice(midAbs, aHi).slice().reverse()
  const backB = b.slice(bLo, bLo + m).slice().reverse()
  const backward = lcsLengths(backA, backB)
  let bestJ = 0
  let best = -1
  for (let j = 0; j <= m; j++) {
    const score = (forward[j] ?? 0) + (backward[m - j] ?? 0)
    if (score > best) {
      best = score
      bestJ = j
    }
  }
  diffRange(a, aLo, midAbs, b, bLo, bLo + bestJ, out)
  diffRange(a, midAbs, aHi, b, bLo + bestJ, bHi, out)
}

/**
 * Produce a line diff as jsdiff-style parts consumed by
 * {@link generateDiffString}: runs of context lines, then added / removed
 * runs, alternating.
 */
export function diffLines(oldText: string, newText: string): Array<{ value: string; added?: boolean; removed?: boolean }> {
  const a = oldText.split('\n')
  const b = newText.split('\n')
  const ops: Op[] = []
  diffRange(a, 0, a.length, b, 0, b.length, ops)
  const parts: Array<{ value: string; added?: boolean; removed?: boolean }> = []
  let mode: 'none' | 'context' | 'add' | 'remove' = 'none'
  let buffer: string[] = []
  const flush = (): void => {
    if (buffer.length === 0) return
    if (mode === 'context') parts.push({ value: buffer.join('\n') })
    else if (mode === 'add') parts.push({ value: buffer.join('\n'), added: true })
    else if (mode === 'remove') parts.push({ value: buffer.join('\n'), removed: true })
    buffer = []
  }
  for (const op of ops) {
    if (op.type === 'keep') {
      if (mode !== 'context') {
        flush()
        mode = 'context'
      }
      for (const line of a.slice(op.a, op.a + op.count)) buffer.push(line)
    } else if (op.type === 'del') {
      if (mode !== 'remove') {
        flush()
        mode = 'remove'
      }
      for (const line of a.slice(op.a, op.a + op.count)) buffer.push(line)
    } else {
      if (mode !== 'add') {
        flush()
        mode = 'add'
      }
      for (const line of b.slice(op.b, op.b + op.count)) buffer.push(line)
    }
  }
  flush()
  return parts
}

/** A single unified hunk before serialization. */
export interface PatchHunk {
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  lines: string[]
}

interface ChangeRun {
  oldFrom: number // absolute old index of first changed line
  oldTo: number // absolute old index one past last changed line
  newFrom: number
  newTo: number
}

/**
 * Emit unified diff hunks (GNU-style `@@ -a,b +c,d @@` headers) over a diff
 * of `oldText` and `newText`, with `contextLines` context lines per change
 * run. Adjacent runs merge when their context windows overlap.
 */
export function structuredPatchHunks(oldText: string, newText: string, contextLines: number): PatchHunk[] {
  const a = oldText.split('\n')
  const b = newText.split('\n')
  const ops: Op[] = []
  diffRange(a, 0, a.length, b, 0, b.length, ops)

  // Walk ops into change runs (contiguous del/ins with no keep between).
  const runs: ChangeRun[] = []
  let aIdx = 0
  let bIdx = 0
  for (const op of ops) {
    if (op.type === 'keep') {
      aIdx += op.count
      bIdx += op.count
      continue
    }
    if (op.type === 'del') {
      const run: ChangeRun = { oldFrom: op.a, oldTo: op.a + op.count, newFrom: bIdx, newTo: bIdx }
      const last = runs[runs.length - 1]
      if (last && last.oldTo === op.a && last.newTo === bIdx) {
        last.oldTo = run.oldTo
      } else {
        runs.push(run)
      }
      aIdx = op.a + op.count
      continue
    }
    const run: ChangeRun = { oldFrom: aIdx, oldTo: aIdx, newFrom: op.b, newTo: op.b + op.count }
    const last = runs[runs.length - 1]
    if (last && last.oldTo === aIdx && last.newTo === op.b) {
      last.oldTo = run.oldTo
      last.newTo = run.newTo
    } else {
      runs.push(run)
    }
    bIdx = op.b + op.count
  }

  // Merge runs whose context windows overlap: the gap of kept lines between
  // run[i]'s end and run[i+1]'s start must be < 2 * contextLines.
  const merged: ChangeRun[] = []
  for (const run of runs) {
    const last = merged[merged.length - 1]
    if (last) {
      const gap = (run.oldFrom - last.oldTo) + (run.newFrom - last.newTo)
      if (gap < Math.max(0, 2 * contextLines)) {
        last.oldTo = run.oldTo
        last.newTo = run.newTo
        continue
      }
    }
    merged.push(run)
  }

  // Emit. Context of last run must extend as far as newFrom allows.
  const hunks: PatchHunk[] = []
  for (const run of merged) {
    const pre = Math.max(0, run.oldFrom - contextLines)
    const postA = Math.min(a.length, run.oldTo + contextLines)
    const postB = Math.min(b.length, run.newTo + contextLines)
    const oldStart = pre + 1
    const newStart = pre + 1
    const lines: string[] = []
    let oldCount = 0
    let newCount = 0
    // context before
    for (let i = pre; i < run.oldFrom; i++) {
      lines.push(` ${a[i] ?? ''}`)
      oldCount++
      newCount++
    }
    // the change itself: old side then new side
    for (let i = run.oldFrom; i < run.oldTo; i++) {
      lines.push(`-${a[i] ?? ''}`)
      oldCount++
    }
    for (let j = run.newFrom; j < run.newTo; j++) {
      lines.push(`+${b[j] ?? ''}`)
      newCount++
    }
    // Context after — min of the two continuations so both sides stay paired
    // child line numbers stay correct (a line emitted on both sides shifts
    // both counts together).
    const commonTail = Math.min(postA - run.oldTo, postB - run.newTo)
    for (let k = 0; k < commonTail; k++) {
      const aLine = a[run.oldTo + k] ?? ''
      lines.push(` ${aLine}`)
      oldCount++
      newCount++
    }
    hunks.push({ oldStart, oldLines: oldCount, newStart, newLines: newCount, lines })
  }
  return hunks
}

// ═══════════════════════════════════════════════════════════════════════════
// Diff String Generation
// ═══════════════════════════════════════════════════════════════════════════

function formatNumberedDiffLine(prefix: '+' | '-' | ' ', lineNum: number, content: string): string {
  return `${prefix}${lineNum}|${content}`
}

interface ParsedNumberedDiffRow {
  prefix: '+' | '-' | ' '
  lineNumber: number
  content: string
}

function parseNumberedDiffRow(row: string): ParsedNumberedDiffRow | undefined {
  const match = /^([+\- ])(\d+)\|(.*)$/s.exec(row)
  if (!match) return undefined
  const prefix = match[1] as '+' | '-' | ' '
  const lineNumber = Number.parseInt(match[2] ?? '', 10)
  if (!Number.isFinite(lineNumber)) return undefined
  return { prefix, lineNumber, content: match[3] ?? '' }
}

function isDiffChangeRow(row: string | undefined): boolean {
  return row !== undefined && (row.startsWith('+') || row.startsWith('-'))
}

/** Blank row separating non-contiguous regions of a numbered diff. */
const DIFF_GAP_ROW = ''

/** Old-file line number of a source-visible row (`-` or context); `+`/gap/other rows yield undefined. */
function parseSourceRowLineNumber(row: string): number | undefined {
  const parsed = parseNumberedDiffRow(row)
  return parsed === undefined || parsed.prefix === '+' ? undefined : parsed.lineNumber
}

/**
 * Drop gap rows that no longer separate anything (adapted from the original —
 * context rows inserted one at a time can leave stale gaps).
 */
function normalizeDiffGapRows(rows: string[]): void {
  const kept: string[] = []
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i] ?? ''
    if (row !== DIFF_GAP_ROW) {
      kept.push(row)
      continue
    }
    if (kept.length === 0 || kept[kept.length - 1] === DIFF_GAP_ROW) continue
    let before: number | undefined
    for (let j = kept.length - 1; j >= 0 && before === undefined; j--) {
      before = parseSourceRowLineNumber(kept[j] ?? '')
    }
    let after: number | undefined
    for (let j = i + 1; j < rows.length && after === undefined; j++) {
      if (rows[j] === DIFF_GAP_ROW) continue
      after = parseSourceRowLineNumber(rows[j] ?? '')
    }
    if (before === undefined || after === undefined || after <= before + 1) continue
    kept.push(row)
  }
  if (kept.length !== rows.length) rows.splice(0, rows.length, ...kept)
}

function adjustedContextInsertIndex(rows: readonly string[], index: number): number {
  let start = index
  while (start > 0 && isDiffChangeRow(rows[start - 1])) start--
  let end = index
  while (end < rows.length && isDiffChangeRow(rows[end])) end++
  return index > start && index < end ? end : index
}

function insertBracketContextRows(
  rows: string[],
  contextLines: ReadonlyMap<number, string>,
  seenRows: Set<string>,
): void {
  const context = [...contextLines].sort(([left], [right]) => left - right)
  for (const [lineNumber, text] of context) {
    const row = formatNumberedDiffLine(' ', lineNumber, text)
    if (seenRows.has(row)) continue

    let insertIndex = rows.length
    let previousSourceLine: number | undefined
    let nextSourceLine: number | undefined
    for (let i = 0; i < rows.length; i++) {
      const parsed = parseNumberedDiffRow(rows[i] ?? '')
      if (!parsed || parsed.prefix === '+') continue
      if (parsed.lineNumber < lineNumber) {
        previousSourceLine = parsed.lineNumber
        continue
      }
      nextSourceLine = parsed.lineNumber
      insertIndex = i
      break
    }

    const chunk: string[] = []
    if (previousSourceLine !== undefined && lineNumber > previousSourceLine + 1) chunk.push(DIFF_GAP_ROW)
    chunk.push(row)
    if (nextSourceLine !== undefined && nextSourceLine > lineNumber + 1) chunk.push(DIFF_GAP_ROW)

    const adjustedIndex = adjustedContextInsertIndex(rows, insertIndex)
    rows.splice(adjustedIndex, 0, ...chunk)
    seenRows.add(row)
  }
}

/**
 * Insert off-window block-boundary rows (enclosing header, matching closing
 * bracket, …) into a numbered diff. Adapted: uses only the lexical bracket
 * scanner — the original preferred tree-sitter when available.
 */
function addMatchingBracketContextRows(
  rows: string[],
  oldLines: readonly string[],
  newLines: readonly string[],
  source: BlockContextSource,
): void {
  const oldVisible: number[] = []
  const newVisible: number[] = []
  const seenRows = new Set(rows)
  const changes: { newPos: number; delta: 1 | -1 }[] = []
  let offset = 0

  for (const row of rows) {
    const parsed = parseNumberedDiffRow(row)
    if (!parsed) continue
    switch (parsed.prefix) {
      case '-':
        oldVisible.push(parsed.lineNumber)
        changes.push({ newPos: parsed.lineNumber + offset, delta: -1 })
        offset--
        break
      case '+':
        newVisible.push(parsed.lineNumber)
        changes.push({ newPos: parsed.lineNumber, delta: 1 })
        offset++
        break
      default:
        oldVisible.push(parsed.lineNumber)
        newVisible.push(parsed.lineNumber + offset)
        break
    }
  }

  const toOldLineNumber = (newLineNumber: number): number => {
    let shift = 0
    for (const change of changes) {
      if (change.newPos <= newLineNumber) shift += change.delta
    }
    return newLineNumber - shift
  }

  const contextRows = findBlockContextLines(oldLines, oldVisible, source)
  for (const [lineNumber, text] of findBlockContextLines(newLines, newVisible, source)) {
    const oldLineNumber = toOldLineNumber(lineNumber)
    if (!contextRows.has(oldLineNumber)) contextRows.set(oldLineNumber, text)
  }
  insertBracketContextRows(rows, contextRows, seenRows)
  normalizeDiffGapRows(rows)
}

/**
 * Generate a numbered unified diff string with line numbers and context.
 * Returns both the diff string and the first changed line number (in the new file).
 */
export function generateDiffString(
  oldContent: string,
  newContent: string,
  contextLines = 2,
  source: BlockContextSource = {},
): DiffResult {
  const parts = diffLines(oldContent, newContent)
  const output: string[] = []

  let oldLineNum = 1
  let newLineNum = 1
  let lastWasChange = false
  let firstChangedLine: number | undefined

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]
    if (part === undefined) continue
    const raw = part.value.split('\n')
    if (raw[raw.length - 1] === '') {
      raw.pop()
    }

    if (part.added || part.removed) {
      if (firstChangedLine === undefined) {
        firstChangedLine = newLineNum
      }
      for (const line of raw) {
        if (part.added) {
          output.push(formatNumberedDiffLine('+', newLineNum, line))
          newLineNum++
        } else {
          output.push(formatNumberedDiffLine('-', oldLineNum, line))
          oldLineNum++
        }
      }
      lastWasChange = true
    } else {
      const nextPartIsChange = i < parts.length - 1 && (parts[i + 1]?.added || parts[i + 1]?.removed)

      if (lastWasChange || nextPartIsChange) {
        const contextLimit = Math.max(0, contextLines)
        let leadingSkip = 0
        let middleSkip = 0
        let trailingSkip = 0
        let linesToShow: string[]

        if (lastWasChange && nextPartIsChange) {
          if (raw.length > contextLimit * 2) {
            const leadingContext = raw.slice(0, contextLimit)
            const trailingContext = raw.slice(raw.length - contextLimit)
            middleSkip = raw.length - leadingContext.length - trailingContext.length
            linesToShow = [...leadingContext, ...trailingContext]
          } else {
            linesToShow = raw
          }
        } else if (nextPartIsChange) {
          leadingSkip = Math.max(0, raw.length - contextLimit)
          linesToShow = raw.slice(leadingSkip)
        } else {
          trailingSkip = Math.max(0, raw.length - contextLimit)
          linesToShow = raw.slice(0, contextLimit)
        }

        if (leadingSkip > 0) {
          oldLineNum += leadingSkip
          newLineNum += leadingSkip
        }

        const firstChunkLength = middleSkip > 0 ? contextLimit : linesToShow.length
        for (const line of linesToShow.slice(0, firstChunkLength)) {
          output.push(formatNumberedDiffLine(' ', oldLineNum, line))
          oldLineNum++
          newLineNum++
        }

        if (middleSkip > 0) {
          oldLineNum += middleSkip
          newLineNum += middleSkip
          for (const line of linesToShow.slice(firstChunkLength)) {
            output.push(formatNumberedDiffLine(' ', oldLineNum, line))
            oldLineNum++
            newLineNum++
          }
        }

        if (trailingSkip > 0) {
          oldLineNum += trailingSkip
          newLineNum += trailingSkip
        }
      } else {
        oldLineNum += raw.length
        newLineNum += raw.length
      }

      lastWasChange = false
    }
  }

  addMatchingBracketContextRows(output, oldContent.split('\n'), newContent.split('\n'), source)

  return { diff: output.join('\n'), firstChangedLine }
}

// ═══════════════════════════════════════════════════════════════════════════
// Replace Mode Logic
// ═══════════════════════════════════════════════════════════════════════════

export interface ReplaceOptions {
  /** Allow fuzzy matching */
  fuzzy: boolean
  /** Replace all occurrences */
  all: boolean
  /** Similarity threshold for fuzzy matching */
  threshold?: number
}

export interface ReplaceResult {
  /** The new content after replacements */
  content: string
  /** Number of replacements made */
  count: number
  /**
   * How the anchor was located: 'exact' for a literal match, 'fuzzy' when the
   * fuzzy scorer accepted, 'fuzzy-dominant' when a fuzzy match won over
   * competing candidates. Present on success so callers can surface the
   * strategy in the success text (issue #1 F2) — a fuzzy landing should not
   * read identically to a literal match.
   */
  strategy?: ReplaceStrategy
  /** Acceptance confidence for a fuzzy landing (0..1); undefined for exact. */
  confidence?: number
}

/**
 * Generate a unified diff string without file headers.
 * Returns both the diff string and the first changed line number (in the new file).
 */
export function generateUnifiedDiffString(
  oldContent: string,
  newContent: string,
  contextLines = 3,
  source: BlockContextSource = {},
): DiffResult {
  const hunks = structuredPatchHunks(oldContent, newContent, contextLines)
  const output: string[] = []
  let firstChangedLine: number | undefined
  for (const hunk of hunks) {
    output.push(`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`)
    let oldLine = hunk.oldStart
    let newLine = hunk.newStart
    for (const line of hunk.lines) {
      if (line.startsWith('-')) {
        if (firstChangedLine === undefined) firstChangedLine = newLine
        output.push(formatNumberedDiffLine('-', oldLine, line.slice(1)))
        oldLine++
        continue
      }
      if (line.startsWith('+')) {
        if (firstChangedLine === undefined) firstChangedLine = newLine
        output.push(formatNumberedDiffLine('+', newLine, line.slice(1)))
        newLine++
        continue
      }
      if (line.startsWith(' ')) {
        output.push(formatNumberedDiffLine(' ', oldLine, line.slice(1)))
        oldLine++
        newLine++
        continue
      }
      output.push(line)
    }
  }

  addMatchingBracketContextRows(output, oldContent.split('\n'), newContent.split('\n'), source)

  return { diff: output.join('\n'), firstChangedLine }
}

const EOF_MARKER = '*** End of File'
const CHANGE_CONTEXT_MARKER = '@@ '
const EMPTY_CHANGE_CONTEXT_MARKER = '@@'
const UNIFIED_HUNK_HEADER_REGEX = /^@@\s*-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s*@@(?:\s*(.*))?$/
const LINE_HINT_REGEX = /^lines?\s+(\d+)(?:\s*-\s*(\d+))?(?:\s*@@)?$/i
const TOP_OF_FILE_REGEX = /^(top|start|beginning)\s+of\s+file$/i
const MULTI_FILE_MARKERS = ['*** Update File:', '*** Add File:', '*** Delete File:', 'diff --git ']
const DIFF_METADATA_PREFIXES = [
  '*** Update File:',
  '*** Add File:',
  '*** Delete File:',
  'diff --git ',
  'index ',
  '--- ',
  '+++ ',
  'new file mode ',
  'deleted file mode ',
  'rename from ',
  'rename to ',
  'similarity index ',
  'dissimilarity index ',
  'old mode ',
  'new mode ',
]
const PATCH_WRAPPER_PREFIXES = ['*** Begin Patch', '*** End Patch']
const MAX_OCCURRENCE_PREVIEWS = 5

function isDiffContentLine(line: string): boolean {
  const firstChar = line[0]
  if (firstChar === ' ') return true
  if (firstChar === '+') {
    return !line.startsWith('+++ ')
  }
  if (firstChar === '-') {
    return !line.startsWith('--- ')
  }
  return false
}

function matchesTrimmedPrefix(line: string, prefixes: string[]): boolean {
  return prefixes.some(prefix => line.startsWith(prefix))
}

function isPatchWrapperLine(line: string): boolean {
  return line === '***' || matchesTrimmedPrefix(line, PATCH_WRAPPER_PREFIXES)
}

function formatOccurrenceMatchError(
  occurrences: number,
  occurrencePreviews: string[] | undefined,
  path?: string,
): string {
  const previews = occurrencePreviews?.join('\n\n') ?? ''
  const moreMsg =
    occurrences > MAX_OCCURRENCE_PREVIEWS ? ` (showing first ${MAX_OCCURRENCE_PREVIEWS} of ${occurrences})` : ''
  const pathSuffix = path ? ` in ${path}` : ''
  return `Found ${occurrences} occurrences${pathSuffix}${moreMsg}:\n\n${previews}\n\nAdd more context lines to disambiguate.`
}

function isTrailingBlankLine(line: string | undefined): boolean {
  return line === '' || (line?.trim() === '' && !isDiffContentLine(line))
}

export function normalizeDiff(diff: string): string {
  let lines = diff.split('\n')

  while (lines.length > 0 && isTrailingBlankLine(lines[lines.length - 1])) {
    lines = lines.slice(0, -1)
  }

  if (lines[0] && isPatchWrapperLine(lines[0].trim())) {
    lines = lines.slice(1)
  }
  if (lines.length > 0 && isPatchWrapperLine(lines[lines.length - 1]?.trim() ?? '')) {
    lines = lines.slice(0, -1)
  }

  lines = lines.filter((line) => {
    if (isDiffContentLine(line)) {
      return true
    }

    return !matchesTrimmedPrefix(line.trim(), DIFF_METADATA_PREFIXES)
  })

  return lines.join('\n')
}

export function normalizeCreateContent(content: string): string {
  const lines = content.split('\n')
  const nonEmptyLines = lines.filter(line => line.length > 0)

  if (nonEmptyLines.length > 0 && nonEmptyLines.every(line => line.startsWith('+ ') || line.startsWith('+'))) {
    return lines
      .map((line) => {
        if (line.startsWith('+ ')) return line.slice(2)
        if (line.startsWith('+')) return line.slice(1)
        return line
      })
      .join('\n')
  }

  return content
}

interface UnifiedHunkHeader {
  oldStartLine: number
  oldLineCount: number
  newStartLine: number
  newLineCount: number
  changeContext?: string
}

function parseUnifiedHunkHeader(line: string): UnifiedHunkHeader | undefined {
  const match = line.match(UNIFIED_HUNK_HEADER_REGEX)
  if (!match) return undefined

  const oldStartLine = Number(match[1])
  const oldLineCount = match[2] ? Number(match[2]) : 1
  const newStartLine = Number(match[3])
  const newLineCount = match[4] ? Number(match[4]) : 1
  const changeContext = match[5]?.trim()

  return {
    oldStartLine,
    oldLineCount,
    newStartLine,
    newLineCount,
    ...(changeContext && changeContext.length > 0 ? { changeContext } : {}),
  }
}

function isUnifiedDiffMetadataLine(line: string): boolean {
  return matchesTrimmedPrefix(
    line,
    DIFF_METADATA_PREFIXES.filter(prefix => !prefix.startsWith('*** ')),
  )
}

interface ParseHunkResult {
  hunk: DiffHunk
  linesConsumed: number
}

function parseOneHunk(
  lines: string[],
  lineNumber: number,
  allowMissingContext: boolean,
  recoverLineNumbers: boolean,
): ParseHunkResult {
  if (lines.length === 0) {
    throw new ParseError('Diff does not contain any lines', lineNumber)
  }

  const changeContexts: string[] = []
  let oldStartLine: number | undefined
  let newStartLine: number | undefined
  let startIndex: number

  const headerLine = lines[0] ?? ''
  const headerTrimmed = headerLine.trimEnd()
  const isHeaderLine = headerLine.startsWith('@@')
  const unifiedHeader = isHeaderLine ? parseUnifiedHunkHeader(headerTrimmed) : undefined
  const isEmptyContextMarker = /^@@\s*@@$/.test(headerTrimmed)

  if (isHeaderLine && (headerTrimmed === EMPTY_CHANGE_CONTEXT_MARKER || isEmptyContextMarker)) {
    startIndex = 1
  } else if (unifiedHeader) {
    if (unifiedHeader.oldStartLine < 1 || unifiedHeader.newStartLine < 1) {
      throw new ParseError('Line numbers in @@ header must be >= 1', lineNumber)
    }
    if (unifiedHeader.changeContext) {
      changeContexts.push(unifiedHeader.changeContext)
    }
    oldStartLine = unifiedHeader.oldStartLine
    newStartLine = unifiedHeader.newStartLine
    startIndex = 1
  } else if (isHeaderLine && headerTrimmed.startsWith(CHANGE_CONTEXT_MARKER)) {
    const contextValue = headerTrimmed.slice(CHANGE_CONTEXT_MARKER.length)
    const trimmedContextValue = contextValue.trim()
    const normalizedContextValue = trimmedContextValue.replace(/^@@\s*/u, '')

    const lineHintMatch = normalizedContextValue.match(LINE_HINT_REGEX)
    if (lineHintMatch) {
      oldStartLine = Number(lineHintMatch[1])
      newStartLine = oldStartLine
      if (oldStartLine < 1) {
        throw withErrorKind(new ParseError('Line hint must be >= 1', lineNumber), 'out_of_range')
      }
    } else if (TOP_OF_FILE_REGEX.test(normalizedContextValue)) {
      oldStartLine = 1
      newStartLine = 1
    } else if (trimmedContextValue.length > 0) {
      changeContexts.push(contextValue)
    }
    startIndex = 1
  } else if (isHeaderLine) {
    const contextValue = headerTrimmed.slice(2).trim()
    if (contextValue.length > 0) {
      changeContexts.push(contextValue)
    }
    startIndex = 1
  } else {
    if (!allowMissingContext) {
      throw new ParseError(`Expected hunk to start with @@ context marker, got: '${lines[0]}'`, lineNumber)
    }
    startIndex = 0
  }

  if (oldStartLine !== undefined && oldStartLine < 1) {
    throw new ParseError(`Line numbers must be >= 1 (got ${oldStartLine})`, lineNumber)
  }
  if (newStartLine !== undefined && newStartLine < 1) {
    throw new ParseError(`Line numbers must be >= 1 (got ${newStartLine})`, lineNumber)
  }

  while (startIndex < lines.length) {
    const nextLine = lines[startIndex]
    if (!nextLine?.startsWith('@@')) {
      break
    }
    const trimmed = nextLine.trimEnd()
    if (trimmed.startsWith(CHANGE_CONTEXT_MARKER)) {
      const nestedContext = trimmed.slice(CHANGE_CONTEXT_MARKER.length)
      if (nestedContext.trim().length > 0) {
        changeContexts.push(nestedContext)
      }
      startIndex++
    } else if (trimmed === EMPTY_CHANGE_CONTEXT_MARKER) {
      startIndex++
    } else {
      break
    }
  }

  if (startIndex >= lines.length) {
    throw new ParseError('Hunk does not contain any lines', lineNumber + 1)
  }

  const changeContext = changeContexts.length > 0 ? changeContexts.join('\n') : undefined

  const hunk: DiffHunk = {
    ...(changeContext === undefined ? {} : { changeContext }),
    ...(oldStartLine === undefined ? {} : { oldStartLine }),
    ...(newStartLine === undefined ? {} : { newStartLine }),
    hasContextLines: false,
    oldLines: [],
    newLines: [],
    isEndOfFile: false,
  }

  let parsedLines = 0

  for (let i = startIndex; i < lines.length; i++) {
    const line = lines[i] ?? ''
    const trimmed = line.trim()
    const nextLine = lines[i + 1]

    if (line === '' && parsedLines > 0 && nextLine?.trimStart().startsWith('@@')) {
      break
    }

    if (!isDiffContentLine(line) && line.trimEnd() === EOF_MARKER && line.startsWith(EOF_MARKER)) {
      if (parsedLines === 0) {
        throw new ParseError('Hunk does not contain any lines', lineNumber + 1)
      }
      hunk.isEndOfFile = true
      parsedLines++
      break
    }

    if (trimmed === '...' || trimmed === '…') {
      hunk.hasContextLines = true
      parsedLines++
      continue
    }

    const firstChar = line[0]

    if (firstChar === undefined || firstChar === '') {
      hunk.hasContextLines = true
      hunk.oldLines.push('')
      hunk.newLines.push('')
    } else if (firstChar === ' ') {
      hunk.hasContextLines = true
      hunk.oldLines.push(line.slice(1))
      hunk.newLines.push(line.slice(1))
    } else if (firstChar === '+') {
      hunk.newLines.push(line.slice(1))
    } else if (firstChar === '-') {
      hunk.oldLines.push(line.slice(1))
    } else if (!line.startsWith('@@')) {
      hunk.hasContextLines = true
      hunk.oldLines.push(line)
      hunk.newLines.push(line)
    } else {
      if (parsedLines === 0) {
        throw new ParseError(
          `Unexpected line in hunk: '${line}'. Lines must start with ' ' (context), '+' (add), or '-' (remove)`,
          lineNumber + 1,
        )
      }
      break
    }
    parsedLines++
  }

  if (parsedLines === 0) {
    throw new ParseError('Hunk does not contain any lines', lineNumber + startIndex)
  }

  if (recoverLineNumbers) {
    stripLineNumberPrefixes(hunk)
  }
  return { hunk, linesConsumed: parsedLines + startIndex }
}

function stripLineNumberPrefixes(hunk: DiffHunk): void {
  const allLines = [...hunk.oldLines, ...hunk.newLines].filter(line => line.trim().length > 0)
  if (allLines.length < 2) return

  const numberMatches = allLines
    .map(line => line.match(/^\s*(\d{1,6})\s+(.+)$/u))
    .filter((match): match is RegExpMatchArray => match !== null)

  if (numberMatches.length < Math.max(2, Math.ceil(allLines.length * 0.6))) {
    return
  }

  const numbers = numberMatches.map(match => Number(match[1]))
  let sequential = 0
  for (let i = 1; i < numbers.length; i++) {
    if ((numbers[i] ?? 0) === (numbers[i - 1] ?? 0) + 1) {
      sequential++
    }
  }

  if (numbers.length >= 3 && sequential < Math.max(1, numbers.length - 2)) {
    return
  }

  const strip = (line: string): string => {
    const match = line.match(/^\s*\d{1,6}\s+(.+)$/u)
    return match ? (match[1] ?? line) : line
  }

  hunk.oldLines = hunk.oldLines.map(strip)
  hunk.newLines = hunk.newLines.map(strip)
}

function countMultiFileMarkers(diff: string): number {
  const counts = new Map<string, number>()
  const paths = new Set<string>()
  const lines = diff.split('\n')
  for (const line of lines) {
    if (isDiffContentLine(line)) {
      continue
    }
    const trimmed = line.trim()
    for (const marker of MULTI_FILE_MARKERS) {
      if (trimmed.startsWith(marker)) {
        const filePath = extractMarkerPath(trimmed)
        if (filePath) {
          paths.add(filePath)
        }
        counts.set(marker, (counts.get(marker) ?? 0) + 1)
        break
      }
    }
  }
  if (paths.size > 0) {
    return paths.size
  }
  let maxCount = 0
  for (const count of counts.values()) {
    if (count > maxCount) {
      maxCount = count
    }
  }
  return maxCount
}

function extractMarkerPath(line: string): string | undefined {
  if (line.startsWith('diff --git ')) {
    const parts = line.split(/\s+/)
    const candidate = parts[3] ?? parts[2]
    if (!candidate) return undefined
    return candidate.replace(/^(a|b)\//, '')
  }
  if (line.startsWith('*** Update File:')) {
    return line.slice('*** Update File:'.length).trim()
  }
  if (line.startsWith('*** Add File:')) {
    return line.slice('*** Add File:'.length).trim()
  }
  if (line.startsWith('*** Delete File:')) {
    return line.slice('*** Delete File:'.length).trim()
  }
  return undefined
}

/** Parse JSON patch hunks, recovering numbered read output when present. */
export function parseDiffHunks(diff: string): DiffHunk[] {
  return parseHunks(diff, true)
}

/**
 * Parse Codex `apply_patch` hunks. Numeric prefixes stay literal content:
 * envelope hunk lines are authored content, not numbered read output, so a
 * patch may legitimately edit lines like `12 old text`.
 */
export function parseApplyPatchHunks(diff: string): DiffHunk[] {
  return parseHunks(diff, false)
}

function parseHunks(diff: string, recoverLineNumbers: boolean): DiffHunk[] {
  const multiFileCount = countMultiFileMarkers(diff)
  if (multiFileCount > 1) {
    throw new ApplyPatchError(
      `Diff contains ${multiFileCount} file markers. Single-file patches cannot contain multi-file markers.`,
    )
  }

  const normalizedDiff = normalizeDiff(diff)
  const lines = normalizedDiff.split('\n')
  const hunks: DiffHunk[] = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]
    const trimmed = line === undefined ? '' : line.trim()

    if (trimmed === '') {
      i++
      continue
    }

    const firstChar = line === undefined ? undefined : line[0]
    const isDiffContent = firstChar === ' ' || firstChar === '+' || firstChar === '-'
    if (!isDiffContent && isUnifiedDiffMetadataLine(trimmed)) {
      i++
      continue
    }

    if (trimmed.startsWith('@@') && lines.slice(i + 1).every(next => next.trim() === '')) {
      break
    }

    const { hunk, linesConsumed } = parseOneHunk(lines.slice(i), i + 1, true, recoverLineNumbers)
    hunks.push(hunk)
    i += linesConsumed
  }

  return hunks
}

/**
 * Find and replace text in content using fuzzy matching.
 */
export function replaceText(content: string, oldText: string, newText: string, options: ReplaceOptions): ReplaceResult {
  if (oldText.length === 0) {
    throw new Error('oldText must not be empty.')
  }
  const threshold = options.threshold ?? DEFAULT_FUZZY_THRESHOLD
  let normalizedContent = normalizeToLF(content)
  const normalizedOldText = normalizeToLF(oldText)
  const normalizedNewText = normalizeToLF(newText)

  if (options.all) {
    // Check for exact matches first
    const exactCount = normalizedContent.split(normalizedOldText).length - 1
    if (exactCount > 0) {
      return {
        content: normalizedContent.split(normalizedOldText).join(normalizedNewText),
        count: exactCount,
        strategy: 'exact',
        confidence: 1,
      }
    }

    // Match against the immutable source so inserted replacement text cannot become a later candidate.
    const replacements: Array<{ startIndex: number; endIndex: number; text: string }> = []
    let strategy: ReplaceStrategy | undefined
    let confidence: number | undefined
    while (true) {
      const matchOutcome = findMatch(normalizedContent, normalizedOldText, {
        allowFuzzy: options.fuzzy,
        threshold,
        excludedRanges: replacements,
      })

      const shouldUseClosest =
        options.fuzzy &&
        (matchOutcome.closest?.confidence ?? 0) >= threshold &&
        (matchOutcome.fuzzyMatches === undefined || matchOutcome.fuzzyMatches <= 1)
      const match = matchOutcome.match || (shouldUseClosest ? matchOutcome.closest : undefined)
      if (!match) {
        break
      }

      const adjustedNewText = adjustIndentation(normalizedOldText, match.actualText, normalizedNewText)
      if (adjustedNewText === match.actualText) {
        break
      }
      // Track the loosest acceptance across the loop: fuzzy-dominant wins
      // (most likely to be wrong), then plain fuzzy, exact never overwrites.
      if (match.confidence < 1) {
        const accepted: ReplaceStrategy = matchOutcome.dominantFuzzy === true ? 'fuzzy-dominant' : 'fuzzy'
        if (strategy === undefined || accepted === 'fuzzy-dominant') {
          strategy = accepted
          confidence = Math.min(confidence ?? match.confidence, match.confidence)
        }
      }
      replacements.push({
        startIndex: match.startIndex,
        endIndex: match.startIndex + Math.max(match.actualText.length, 1),
        text: adjustedNewText,
      })
    }

    replacements.sort((a, b) => a.startIndex - b.startIndex)
    const parts: string[] = []
    let sourceIndex = 0
    for (const replacement of replacements) {
      parts.push(normalizedContent.substring(sourceIndex, replacement.startIndex), replacement.text)
      sourceIndex = replacement.endIndex
    }
    parts.push(normalizedContent.substring(sourceIndex))
    return { content: parts.join(''), count: replacements.length, ...(strategy === undefined ? {} : { strategy, confidence }) } as ReplaceResult
  }

  // Single replacement mode
  const matchOutcome = findMatch(normalizedContent, normalizedOldText, {
    allowFuzzy: options.fuzzy,
    threshold,
  })

  if (matchOutcome.occurrences && matchOutcome.occurrences > 1) {
    throw new Error(formatOccurrenceMatchError(matchOutcome.occurrences, matchOutcome.occurrencePreviews))
  }

  if (!matchOutcome.match) {
    return { content: normalizedContent, count: 0 }
  }

  const match = matchOutcome.match
  const adjustedNewText = adjustIndentation(normalizedOldText, match.actualText, normalizedNewText)
  normalizedContent =
    normalizedContent.substring(0, match.startIndex) +
    adjustedNewText +
    normalizedContent.substring(match.startIndex + match.actualText.length)

  // An exact anchor means the matched slice IS the target text: the literal
  // indexOf path. A fuzzy acceptance with confidence 1 (identical after
  // whitespace normalization) must still report 'fuzzy', so classification
  // compares the matched slice, not the confidence value.
  const strategy: ReplaceStrategy = match.actualText === normalizedOldText ? 'exact' : matchOutcome.dominantFuzzy === true ? 'fuzzy-dominant' : 'fuzzy'
  return {
    content: normalizedContent,
    count: 1,
    strategy,
    confidence: match.confidence,
  }
}

/** Resolve a file path against the tool working directory (local resolver). */
export function resolveToCwd(filePath: string, cwd: string): string {
  if (/^\/+$/.test(filePath)) {
    return cwd
  }
  const isAbsolute = filePath.startsWith('/') || /^[A-Za-z]:[\\/]/.test(filePath)
  if (isAbsolute) {
    return filePath
  }
  return `${cwd}/${filePath}`
}
