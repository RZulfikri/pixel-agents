import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {
  BASH_COMMAND_DISPLAY_MAX_LENGTH,
  TASK_DESCRIPTION_DISPLAY_MAX_LENGTH,
} from '../../../constants.js';
import type { AgentEvent, HookProvider } from '../../../provider.js';
import {
  areHooksInstalled as installerAreHooksInstalled,
  installHooks as installerInstallHooks,
  uninstallHooks as installerUninstallHooks,
} from './kimiHookInstaller.js';

// ── formatToolStatus: Kimi-specific tool name → display text ──

export function formatToolStatus(toolName: string, input?: unknown): string {
  const inp = (input ?? {}) as Record<string, unknown>;
  const base = (p: unknown) => (typeof p === 'string' ? path.basename(p) : '');
  switch (toolName) {
    case 'ReadFile':
      return `Reading ${base(inp.file_path)}`;
    case 'WriteFile':
      return `Writing ${base(inp.file_path)}`;
    case 'StrReplaceFile':
      return `Editing ${base(inp.file_path)}`;
    case 'Shell': {
      const cmd = (inp.command as string) || '';
      return `Running: ${cmd.length > BASH_COMMAND_DISPLAY_MAX_LENGTH ? cmd.slice(0, BASH_COMMAND_DISPLAY_MAX_LENGTH) + '\u2026' : cmd}`;
    }
    case 'Glob':
      return 'Searching files';
    case 'Grep':
      return 'Searching code';
    case 'WebFetch':
      return 'Fetching web content';
    case 'WebSearch':
      return 'Searching the web';
    case 'Agent': {
      const desc = typeof inp.description === 'string' ? inp.description : '';
      return desc
        ? `Subtask: ${desc.length > TASK_DESCRIPTION_DISPLAY_MAX_LENGTH ? desc.slice(0, TASK_DESCRIPTION_DISPLAY_MAX_LENGTH) + '\u2026' : desc}`
        : 'Running subtask';
    }
    case 'AskUserQuestion':
      return 'Waiting for your answer';
    case 'EnterPlanMode':
      return 'Planning';
    default:
      return `Using ${toolName}`;
  }
}

// ── Session dir + launch command ──

/** Compute the MD5 hash of a workspace path, matching Kimi CLI's logic. */
function hashWorkDir(workspacePath: string): string {
  return crypto.createHash('md5').update(workspacePath).digest('hex');
}

/** Get the Kimi share directory (respects KIMI_SHARE_DIR env var). */
function getKimiShareDir(): string {
  const envDir = process.env.KIMI_SHARE_DIR;
  if (envDir) return envDir;
  return path.join(os.homedir(), '.kimi');
}

/**
 * Kimi stores sessions at ~/.kimi/sessions/<md5_hash>/<session_uuid>/.
 * Each session subdirectory contains wire.jsonl and context.jsonl.
 * We return all existing session subdirectories so the file watcher can
 * poll their wire.jsonl files.
 */
function getSessionDirs(workspacePath: string): string[] {
  const md5 = hashWorkDir(workspacePath);
  const sessionsDir = path.join(getKimiShareDir(), 'sessions', md5);

  if (fs.existsSync(sessionsDir)) {
    try {
      return fs
        .readdirSync(sessionsDir)
        .map((d) => path.join(sessionsDir, d))
        .filter((d) => fs.statSync(d).isDirectory());
    } catch {
      /* ignore scan errors */
    }
  }

  // Return the expected parent path even if it doesn't exist yet
  // (caller tolerates missing dirs)
  return [sessionsDir];
}

/** Build the exact path to a session's wire.jsonl file. */
function resolveTranscriptPath(sessionId: string, cwd: string): string | undefined {
  const md5 = hashWorkDir(cwd);
  const wirePath = path.join(getKimiShareDir(), 'sessions', md5, sessionId, 'wire.jsonl');
  return wirePath;
}

function buildLaunchCommand(
  sessionId: string,
  cwd: string,
): { command: string; args: string[]; env?: Record<string, string> } {
  return { command: 'kimi', args: ['--session', sessionId], env: { PWD: cwd } };
}

// ── normalizeHookEvent: the single Kimi-specific normalization boundary ──
//
// All raw Kimi hook payload fields (tool_name, tool_input, etc.) are read
// HERE and HERE ONLY. Downstream sees only the normalized AgentEvent union.

function normalizeHookEvent(
  raw: Record<string, unknown>,
): { sessionId: string; event: AgentEvent } | null {
  const eventName = raw.hook_event_name;
  const sessionId = raw.session_id;
  if (typeof eventName !== 'string' || typeof sessionId !== 'string') return null;

  switch (eventName) {
    case 'PreToolUse': {
      const toolName = typeof raw.tool_name === 'string' ? raw.tool_name : '';
      const toolInput =
        typeof raw.tool_input === 'object' && raw.tool_input !== null
          ? (raw.tool_input as Record<string, unknown>)
          : {};
      return {
        sessionId,
        event: {
          kind: 'toolStart',
          toolId: `hook-${Date.now()}`,
          toolName,
          input: toolInput,
        },
      };
    }

    case 'PostToolUse':
    case 'PostToolUseFailure':
      return { sessionId, event: { kind: 'toolEnd', toolId: 'current' } };

    case 'Stop':
      return { sessionId, event: { kind: 'turnEnd' } };

    case 'UserPromptSubmit':
      return { sessionId, event: { kind: 'userTurn' } };

    case 'SubagentStart': {
      const agentName = typeof raw.agent_name === 'string' ? raw.agent_name : 'unknown';
      return {
        sessionId,
        event: {
          kind: 'subagentStart',
          parentToolId: 'current',
          toolId: `hook-sub-${agentName}-${Date.now()}`,
          toolName: agentName,
          input: raw,
        },
      };
    }

    case 'SubagentStop':
      return {
        sessionId,
        event: { kind: 'subagentEnd', parentToolId: 'current', toolId: 'current' },
      };

    case 'Notification': {
      const notificationType = typeof raw.notification_type === 'string' ? raw.notification_type : '';
      if (notificationType === 'permission_prompt') {
        return { sessionId, event: { kind: 'permissionRequest' } };
      }
      if (notificationType === 'idle_prompt') {
        return { sessionId, event: { kind: 'turnEnd' } };
      }
      return null;
    }

    case 'SessionStart':
      return {
        sessionId,
        event: {
          kind: 'sessionStart',
          source: typeof raw.source === 'string' ? raw.source : undefined,
        },
      };

    case 'SessionEnd':
      return {
        sessionId,
        event: {
          kind: 'sessionEnd',
          reason: typeof raw.reason === 'string' ? raw.reason : undefined,
        },
      };

    default:
      return null;
  }
}

// ── wire.jsonl transcript parsing ──
//
// Kimi's wire.jsonl contains WireMessageRecord lines with metadata header.
// We parse ToolCall, ToolResult, and StatusUpdate messages.

function parseTranscriptLine(line: string): AgentEvent | null {
  try {
    const record = JSON.parse(line);
    // Skip metadata header
    if (record.type === 'metadata') return null;
    const msg = record.message;
    if (!msg || typeof msg !== 'object') return null;

    switch (msg.type) {
      case 'ToolCall': {
        const func = msg.payload?.function;
        const toolName = func?.name || '';
        const toolId = msg.payload?.id || `wire-${Date.now()}`;
        let input: Record<string, unknown> = {};
        if (typeof func?.arguments === 'string') {
          try {
            input = JSON.parse(func.arguments);
          } catch {
            /* ignore parse errors */
          }
        }
        return { kind: 'toolStart', toolId, toolName, input };
      }
      case 'ToolResult': {
        const toolId = msg.payload?.tool_call_id || 'current';
        return { kind: 'toolEnd', toolId };
      }
      case 'StatusUpdate': {
        const usage = msg.payload?.token_usage;
        if (usage && typeof usage === 'object') {
          const inputTokens =
            (typeof usage.input_other === 'number' ? usage.input_other : 0) +
            (typeof usage.input_cache_read === 'number' ? usage.input_cache_read : 0);
          const outputTokens = typeof usage.output === 'number' ? usage.output : 0;
          return {
            kind: 'progress',
            toolId: 'status',
            data: { input_tokens: inputTokens, output_tokens: outputTokens },
          };
        }
        return null;
      }
      default:
        return null;
    }
  } catch {
    return null;
  }
}

// ── Installer wrappers: adapt sync signatures to async interface ──

function installHooks(_serverUrl: string, _authToken: string): Promise<void> {
  installerInstallHooks();
  return Promise.resolve();
}

function uninstallHooks(): Promise<void> {
  installerUninstallHooks();
  return Promise.resolve();
}

function areHooksInstalled(): Promise<boolean> {
  return Promise.resolve(installerAreHooksInstalled());
}

// ── The provider ──

export const kimiProvider: HookProvider = {
  kind: 'hook',
  id: 'kimi',
  displayName: 'Kimi Code CLI',

  normalizeHookEvent,

  installHooks,
  uninstallHooks,
  areHooksInstalled,

  formatToolStatus,
  permissionExemptTools: new Set(['Agent', 'AskUserQuestion']),
  subagentToolNames: new Set(['Agent']),

  getSessionDirs,
  sessionFilePattern: 'wire.jsonl',
  parseTranscriptLine,
  buildLaunchCommand,
  resolveTranscriptPath,

  // Kimi does not have Agent Teams (TeammateIdle, TaskCompleted, etc.)
  team: undefined,
};
