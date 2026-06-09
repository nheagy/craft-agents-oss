/**
 * Sandbox runtime initialization for the Pi subprocess.
 *
 * Mirrors what the Claude SDK does internally — uses
 * @anthropic-ai/sandbox-runtime to enforce filesystem + network
 * boundaries via Seatbelt on macOS and bubblewrap on Linux. The
 * write-roots and allowed-hosts arrive pre-computed from the main
 * process via the JSONL init message (see
 * packages/shared/src/agent/sandbox-config.ts for the producer side).
 *
 * Coverage:
 *   - Bash subprocess and anything it spawns: covered by wrapping
 *     bash operations with SandboxManager.wrapWithSandbox(). The OS
 *     sandbox enforces both filesystem and network rules on that
 *     process tree.
 *   - Pi's built-in Write/Edit/MultiEdit/NotebookEdit tools: NOT
 *     covered by the OS layer (they run in-process inside this Pi
 *     subprocess, which itself isn't wrapped). A path-check guard in
 *     wrapSingleTool fills that gap — same approach Claude uses.
 *   - WebFetch / browser-style tools: also gated in wrapSingleTool
 *     by host check.
 *
 * Failure handling: when `failIfUnavailable` is true and the runtime
 * can't initialize, we throw — pi-agent-server crashes with the
 * sandbox error rather than silently running unsandboxed.
 */

import { spawn } from 'node:child_process';
import {
  SandboxManager,
  type SandboxRuntimeConfig,
} from '@anthropic-ai/sandbox-runtime';
import {
  type BashOperations,
  createLocalBashOperations,
} from '@mariozechner/pi-coding-agent';

/** Wire-format mirror of PiSandboxInitPayload in sandbox-config.ts. */
export interface SandboxInitPayload {
  enabled: boolean;
  failIfUnavailable: boolean;
  writeRoots: string[];
  allowedHosts: string[];
}

let sandboxState: {
  initialized: boolean;
  writeRoots: string[];
  allowedHosts: string[];
} = {
  initialized: false,
  writeRoots: [],
  allowedHosts: [],
};

/**
 * Initialize the OS-level sandbox using the payload from the JSONL init
 * message. Idempotent — calling twice is a no-op. Must be called before
 * any tool execution. Throws if `failIfUnavailable` is true and setup
 * fails; otherwise emits a stderr warning and continues unsandboxed.
 */
export async function initializeSandbox(
  payload: SandboxInitPayload | undefined,
): Promise<void> {
  if (!payload?.enabled) return;
  if (sandboxState.initialized) return;

  const runtimeConfig: SandboxRuntimeConfig = {
    network: { allowedDomains: payload.allowedHosts },
    filesystem: { allowWrite: payload.writeRoots },
  };

  try {
    await SandboxManager.initialize(runtimeConfig);
    sandboxState = {
      initialized: true,
      writeRoots: payload.writeRoots,
      allowedHosts: payload.allowedHosts,
    };
    // eslint-disable-next-line no-console
    console.error(
      `[pi-sandbox] initialized: writeRoots=${payload.writeRoots.length} allowedHosts=${payload.allowedHosts.length}`,
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (payload.failIfUnavailable) {
      throw new Error(`Pi sandbox failed to initialize: ${message}`);
    }
    // eslint-disable-next-line no-console
    console.error(
      `[pi-sandbox] initialization failed (continuing unsandboxed): ${message}`,
    );
  }
}

/**
 * Whether the sandbox is active for this Pi process. Tool wrappers use this
 * to decide whether to apply per-tool guards.
 */
export function isSandboxActive(): boolean {
  return sandboxState.initialized;
}

/** Current sandbox write roots (resolved absolute paths). */
export function getSandboxedWriteRoots(): readonly string[] {
  return sandboxState.writeRoots;
}

/** Current sandbox allowed hosts (lowercase). */
export function getSandboxedAllowedHosts(): readonly string[] {
  return sandboxState.allowedHosts;
}

/**
 * Wrap a `BashOperations` so every executed command runs through
 * `SandboxManager.wrapWithSandbox()` first. When sandbox isn't initialized
 * this returns the base operations untouched — bash behavior is unchanged
 * for non-sandboxed sessions.
 *
 * The wrapping covers all of bash's child processes too (npm, curl, python,
 * etc.) — Seatbelt/bubblewrap apply to the entire spawned process tree.
 */
export function wrapBashOperationsWithSandbox(
  base: BashOperations,
): BashOperations {
  return {
    async exec(command, cwd, options) {
      if (!sandboxState.initialized) {
        return base.exec(command, cwd, options);
      }
      const wrappedCommand = await SandboxManager.wrapWithSandbox(
        command,
        undefined,
        undefined,
        options.signal,
      );
      return base.exec(wrappedCommand, cwd, options);
    },
  };
}

/**
 * Pi's `createLocalBashOperations` wrapped with sandbox. Convenience
 * factory for the common case where pi-agent-server uses the default
 * local backend.
 */
export function createSandboxedLocalBashOperations(): BashOperations {
  return wrapBashOperationsWithSandbox(createLocalBashOperations());
}

/**
 * Test-only: reset module state. Production callers should never invoke
 * this — sandbox state is process-global by design.
 */
export function _resetSandboxStateForTesting(): void {
  sandboxState = { initialized: false, writeRoots: [], allowedHosts: [] };
}

// Silence the unused-import warning for spawn — the helper file currently
// uses the SandboxManager helpers directly, but keeping spawn imported
// hints at the Pi example pattern in case we ever need to write a custom
// BashOperations from scratch instead of wrapping the default one.
void spawn;
