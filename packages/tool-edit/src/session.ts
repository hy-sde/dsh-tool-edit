/**
 * Narrow `EditSession` adapter replacing oh-my-pi's giant `ToolSession` for
 * the `edit` tool port. Everything model/runtime-specific (plan-mode redirect,
 * ACP bridge, fs-cache invalidation, output artifacts) is a documented
 * no-op / identity here.
 *
 * Reads and writes go through the harness filesystem seam (`ctx.fs`): the
 * session exposes a {@link FileReader} and a {@link FileWriter} that the mode
 * executors use exclusively. Writes flow through the `fs/edit-intent`
 * waterfall and record `fs/observed`, so the fs-observation-policy layer can
 * enforce read-before-edit when mounted.
 * Ported from @oh-my-pi/pi-coding-agent (https://github.com/can1357/oh-my-pi). MIT License. Copyright (c) 2025 Mario Zechner, Copyright (c) 2025-2026 Can Bölük.
 */
import * as fsp from 'node:fs/promises'
import * as path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { FsInfo, FsTarget, FsVersion } from '@deepseek-ai/dsh-fs'
import type { FileSystem } from '@deepseek-ai/dsh-fs'
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'
import type { SandboxPolicyService } from '@deepseek-ai/dsh-sandbox-policy'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { EditLspProvider } from './lsp/provider.ts'
import type { TypeScriptNativeConfig } from './lsp/provider.ts'
import { createWritethrough } from './lsp/writethrough.ts'
import type { WritethroughCallback } from './lsp/writethrough.ts'

/** Modes the `edit` tool can run in (fixed by config, not per-call). */
export type EditMode = 'auto' | 'hashline' | 'replace' | 'patch' | 'apply_patch'

/** Resolved plugin configuration passed into the session factory. */
export interface ResolvedConfig {
  mode: EditMode
  fuzzyMatch: boolean
  fuzzyThreshold: number
  enforceSeenLines: boolean
  formatOnWrite: boolean
  diagnosticsOnEdit: boolean
  diagnosticsDeduplicate: boolean
  lspCommand: string
  /** Present when the deployment opts into TypeScript 7 native-LSP selection. */
  typescriptNative?: TypeScriptNativeConfig
  description?: string
}

/** File reads through `ctx.fs`. */
export interface FileReader {
  /** Resolve a model-facing path to an {@link FsTarget}. */
  resolve(path: string, signal?: AbortSignal): Promise<FsTarget>
  /** Metadata probe (used to detect create-vs-update and to error helpfully). */
  stat(target: FsTarget, signal?: AbortSignal): Promise<FsInfo | undefined>
  /** Full text of the target. Throws when absent. */
  readText(target: FsTarget, signal?: AbortSignal): Promise<string>
}

/** File mutations through `ctx.fs` (delete/move restricted to the cwd). */
export interface FileWriter {
  write(target: FsTarget, content: string, signal?: AbortSignal): Promise<FsVersion>
  delete(target: FsTarget, signal?: AbortSignal): Promise<void>
  move(from: FsTarget, to: FsTarget, content?: string, signal?: AbortSignal): Promise<void>
}

/** Enabled-feature flags plus the writethrough callback for mode executors. */
export interface EditSession {
  cwd: string
  /** Stable per-conversation object identity (the agent Session) for module-level state. */
  sessionKey: object | undefined
  enabledFeatures: {
    lsp: boolean
    formatOnWrite: boolean
    diagnosticsOnEdit: boolean
    diagnosticsDeduplicate: boolean
    fuzzyMatch: boolean
    fuzzyThreshold: number
    enforceSeenLines: boolean
  }
  /**
   * Per-call escalation grant (issue #1 F6): when the tool resolved
   * `sandbox_permissions` through user approval, that one-shot wider policy
   * rides here and wins over the standing policy for this call's writes.
   */
  sandboxPolicyOverride?: SandboxExecutionPolicy
  writethrough: WritethroughCallback
  reader: FileReader
  writer: FileWriter
}

/** Creation args for {@link createEditSession}. */
export interface CreateEditSessionArgs {
  ctx: Context
  fs: FileSystem
  /** Optional embedded LSP provider for format-on-write / diagnostics. */
  provider: EditLspProvider | undefined
  config: ResolvedConfig
  exec: ToolRunContext
}

/** Path containment check used for delete/move — strictly inside `cwd`. */
export function isPathInsideCwd(candidate: string, cwd: string): boolean {
  const rel = path.relative(cwd, candidate)
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

/**
 * The tool working directory: prefer the agent session cwd, else the harness
 * process cwd.
 */
export function toolCwdFromExec(exec: ToolRunContext): string {
  // The session carries its working directory in `header.cwd` (there is no
  // top-level `session.cwd`); reading a nonexistent property here silently
  // degraded every edit to `process.cwd()` — the harness host's checkout, not
  // the session workspace (the 2026-10-07 subagent-worktree leak).
  const sessionCwd = (exec.agent?.session as { header?: { cwd?: string } } | undefined)?.header?.cwd
  if (typeof sessionCwd === 'string' && sessionCwd.length > 0) return sessionCwd
  return process.cwd()
}

/**
 * Build the {@link EditSession} closing over one tool call's execution
 * context. `exec` and `ctx` capture everything the harness owns (signal,
 * sandbox policy resolution, waterfall, emissions) per call.
 */
export function createEditSession(args: CreateEditSessionArgs): EditSession {
  const { ctx, fs, provider, config, exec } = args
  const cwd = toolCwdFromExec(exec)
  const sandboxPolicy = ctx.fs.sandboxMode === undefined ? undefined : (ctx.get('sandboxPolicy') as
    | SandboxPolicyService
    | undefined)

  const session: EditSession = {
    cwd,
    sessionKey: exec.agent?.session,
    enabledFeatures: {
      lsp: provider !== undefined,
      formatOnWrite: config.formatOnWrite && provider !== undefined,
      diagnosticsOnEdit: config.diagnosticsOnEdit && provider !== undefined,
      diagnosticsDeduplicate: config.diagnosticsDeduplicate,
      fuzzyMatch: config.fuzzyMatch,
      fuzzyThreshold: config.fuzzyThreshold,
      enforceSeenLines: config.enforceSeenLines,
    },
    writethrough: createWritethrough({ provider, config }),
    reader: undefined as never,
    writer: undefined as never,
  }

  const resolveSandbox = (): SandboxExecutionPolicy | undefined =>
    // Issue #1 F6: a per-call escalation grant (sandbox_permissions resolved
    // through user approval) wins over the standing policy for this call.
    session.sandboxPolicyOverride ?? sandboxPolicy?.resolve({
      ...(exec.agent === undefined ? {} : { session: exec.agent.session }),
    })

  const reader: FileReader = {
    async resolve(rawPath, signal): Promise<FsTarget> {
      return fs.resolve(rawPath, signal === undefined ? { cwd } : { cwd, signal })
    },
    async stat(target, signal): Promise<FsInfo | undefined> {
      return fs.stat(target, signal)
    },
    async readText(target, signal): Promise<string> {
      // Authoritative read: probe the version first, then read, then record the
      // presence observation. This is what makes the editor self-contained the
      // way omp's ToolSession is — an edit whose executor already read and
      // verified the full content satisfies the fs-observation-policy without
      // a separate model-facing `read` call, while the write's
      // `replaceIfVersion` CAS (built from `info.version`) still rejects a
      // concurrent mutation between this read and the guarded write.
      const info = await fs.stat(target, signal)
      const content = await fs.readText(target, signal)
      if (info !== undefined) ctx.emit('fs/observed', target, { kind: 'present', version: info.version }, exec)
      return content
    },
  }

  const writer: FileWriter = {
    async write(target, content, signal): Promise<FsVersion> {
      // Single-slot decision: the fs-observation-policy plugin returns
      // { version: vObserved } for a read-and-confirmed target and throws
      // FS_NOT_OBSERVED / FS_NOT_FOUND otherwise; the bare default (no policy
      // mounted) yields undefined → unconditional edit. The policy's refusal
      // must propagate so the caller surfaces the read-first requirement.
      const intent = await ctx.waterfall('fs/edit-intent', target, exec, () => undefined as { version: FsVersion } | undefined)
      // The intent carries the observed version; writeText consumes an
      // FsWriteIntent — a replace guarded by that version (CAS).
      const expected = intent === undefined ? undefined : { kind: 'replaceIfVersion' as const, version: intent.version }
      const outcome = await fs.writeText(target, content, expected, signal, resolveSandbox())
      ctx.emit('fs/observed', target, { kind: 'present', version: outcome.version }, exec)
      return outcome.version
    },
    async delete(target, signal): Promise<void> {
      // ctx.fs has no delete — this port may use node:fs/promises ONLY when
      // the resolved target stays inside the session cwd (see task spec).
      void signal
      if (!isPathInsideCwd(target.displayPath, cwd)) {
        throw new Error(`Cannot delete ${target.displayPath}: outside the working directory ${cwd}`)
      }
      await fsp.rm(target.displayPath, { force: false })
    },
    async move(from, to, content, signal): Promise<void> {
      // Write-through move: probe existence at destination first (non-overwriting).
      const destInfo = await fs.stat(to, signal)
      if (destInfo !== undefined) {
        throw new Error(`Cannot move ${from.displayPath} to ${to.displayPath}: destination already exists.`)
      }
      if (content !== undefined) {
        await this.write(to, content, signal)
        await this.delete(from, signal)
        return
      }
      if (!isPathInsideCwd(from.displayPath, cwd) || !isPathInsideCwd(to.displayPath, cwd)) {
        throw new Error(`Cannot move ${from.displayPath} to ${to.displayPath}: outside the working directory ${cwd}`)
      }
      await fsp.rename(from.displayPath, to.displayPath)
    },
  }

  return {
    ...session,
    reader,
    writer,
  }
}
