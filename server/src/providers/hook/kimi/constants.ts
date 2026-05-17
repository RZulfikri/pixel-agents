/**
 * Kimi-specific constants. Kept separate from `server/src/constants.ts` so a
 * future single-provider `server/` build doesn't accidentally depend on Kimi
 * unless Kimi is the active provider.
 *
 * Adding another provider? Create its own `providers/<kind>/<name>/constants.ts`.
 */

/** Output filename after esbuild compiles kimi-hook.ts to CJS. */
export const KIMI_HOOK_SCRIPT_NAME = 'kimi-hook.js';

/** Hook events to install in ~/.kimi/config.toml.
 *  SessionStart/SessionEnd handle session lifecycle.
 *  Stop/Notification handle turn completion and permission UI.
 *  PreToolUse/PostToolUse/PostToolUseFailure power tool animations.
 *  SubagentStart/SubagentStop power sub-agent visualization. */
export const KIMI_HOOK_EVENTS = [
  'SessionStart',
  'SessionEnd',
  'Stop',
  'Notification',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'SubagentStart',
  'SubagentStop',
] as const;

/** Path to Kimi's configuration file. */
export const KIMI_CONFIG_DIR = '.kimi';
export const KIMI_CONFIG_FILE = 'config.toml';
