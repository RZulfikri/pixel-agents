import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { HOOK_SCRIPTS_DIR } from '../../../constants.js';
import { KIMI_CONFIG_DIR, KIMI_CONFIG_FILE, KIMI_HOOK_EVENTS, KIMI_HOOK_SCRIPT_NAME } from './constants.js';

/** Marker string used to identify Pixel Agents hook entries in Kimi's config. */
const HOOK_SCRIPT_MARKER = KIMI_HOOK_SCRIPT_NAME;

/** Returns the absolute path to ~/.kimi/config.toml. */
function getKimiConfigPath(): string {
  return path.join(os.homedir(), KIMI_CONFIG_DIR, KIMI_CONFIG_FILE);
}

/** Returns the destination path for the hook script (~/.pixel-agents/hooks/kimi-hook.js). */
function getHookScriptPath(): string {
  return path.join(os.homedir(), HOOK_SCRIPTS_DIR, KIMI_HOOK_SCRIPT_NAME);
}

/** Read Kimi config file. Returns empty string if missing. */
function readKimiConfig(): string {
  const configPath = getKimiConfigPath();
  try {
    if (fs.existsSync(configPath)) {
      return fs.readFileSync(configPath, 'utf-8');
    }
  } catch (e) {
    console.error(`[Pixel Agents] Failed to read Kimi config: ${e}`);
  }
  return '';
}

/** Write config back to ~/.kimi/config.toml via atomic tmp + rename. */
function writeKimiConfig(content: string): void {
  const configPath = getKimiConfigPath();
  const dir = path.dirname(configPath);
  try {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const tmpPath = configPath + '.pixel-agents-tmp';
    fs.writeFileSync(tmpPath, content, 'utf-8');
    fs.renameSync(tmpPath, configPath);
  } catch (e) {
    console.error(`[Pixel Agents] Failed to write Kimi config: ${e}`);
  }
}

/** Build the shell command that Kimi CLI will execute for each hook event. */
function makeHookCommand(): string {
  const scriptPath = getHookScriptPath();
  return `node "${scriptPath}"`;
}

/** Render a single [[hooks]] block as a string. */
function renderHookBlock(event: string): string {
  return `[[hooks]]\nevent = "${event}"\ncommand = "${makeHookCommand()}"\nmatcher = ""\ntimeout = 5`;
}

/** Check if a config line or block belongs to Pixel Agents. */
function isOurHookBlock(block: string): boolean {
  return block.includes(HOOK_SCRIPT_MARKER);
}

/** Parse inline array format: hooks = [{...}, {...}] and return individual object strings. */
function parseInlineArray(content: string): { before: string; objects: string[]; after: string } | null {
  const match = content.match(/^(.*?)hooks\s*=\s*\[([\s\S]*?)\](.*)$/);
  if (!match) return null;
  const objects: string[] = [];
  const raw = match[2].trim();
  if (raw) {
    // Split by `},` but be careful about nested braces
    let depth = 0;
    let current = '';
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i];
      if (ch === '{') depth++;
      else if (ch === '}') depth--;
      current += ch;
      if (depth === 0 && ch === '}') {
        // Capture this object (may have trailing comma)
        objects.push(current.trim());
        current = '';
      }
    }
  }
  return { before: match[1], objects, after: match[3] };
}

/** Remove Pixel Agents entries and append fresh ones. Handles both inline array and [[hooks]] formats. */
function updateConfigContent(original: string): string {
  let content = original;

  // Check for [[hooks]] format
  if (content.includes('[[hooks]]')) {
    // Split into blocks separated by [[hooks]]
    const parts = content.split(/(?=\[\[hooks\]\])/);
    const kept: string[] = [];
    for (const part of parts) {
      if (part.trimStart().startsWith('[[hooks]]')) {
        if (!isOurHookBlock(part)) {
          kept.push(part);
        }
      } else {
        kept.push(part);
      }
    }
    content = kept.join('');
  } else {
    // Check for inline array format: hooks = [...]
    const inline = parseInlineArray(content);
    if (inline) {
      const filtered = inline.objects.filter((obj) => !isOurHookBlock(obj));
      if (filtered.length === 0) {
        // Remove the whole hooks = [] line
        content = inline.before + inline.after;
      } else {
        // Reconstruct inline array
        const arrayContent = filtered.join(',\n  ');
        content = `${inline.before}hooks = [\n  ${arrayContent}\n]${inline.after}`;
      }
    }
  }

  // Append new [[hooks]] blocks
  const newBlocks = KIMI_HOOK_EVENTS.map(renderHookBlock).join('\n\n');

  // Find a good insertion point: after the last top-level key or at the end
  content = content.trimEnd();
  if (content) {
    content += '\n\n' + newBlocks + '\n';
  } else {
    content = newBlocks + '\n';
  }

  return content;
}

/** Check if Pixel Agents hooks are already installed in ~/.kimi/config.toml. */
export function areHooksInstalled(): boolean {
  const content = readKimiConfig();
  if (!content.includes(HOOK_SCRIPT_MARKER)) return false;

  // Count how many of our events have entries
  let foundCount = 0;
  for (const event of KIMI_HOOK_EVENTS) {
    // Simple check: look for event name near our script marker
    const regex = new RegExp(`event\\s*=\\s*"${event}"[\\s\\S]{0,500}?${HOOK_SCRIPT_MARKER}`);
    if (regex.test(content)) {
      foundCount++;
    }
  }
  return foundCount >= KIMI_HOOK_EVENTS.length;
}

/** Install Pixel Agents hook entries into ~/.kimi/config.toml. Idempotent. */
export function installHooks(): void {
  const original = readKimiConfig();
  const updated = updateConfigContent(original);
  if (updated !== original) {
    writeKimiConfig(updated);
    console.log('[Pixel Agents] Hooks installed in ~/.kimi/config.toml');
  }
}

/** Remove all Pixel Agents hook entries from ~/.kimi/config.toml. */
export function uninstallHooks(): void {
  const original = readKimiConfig();
  if (!original.includes(HOOK_SCRIPT_MARKER)) return;

  let content = original;

  // Handle [[hooks]] format
  if (content.includes('[[hooks]]')) {
    const parts = content.split(/(?=\[\[hooks\]\])/);
    const kept = parts.filter((part) => {
      if (part.trimStart().startsWith('[[hooks]]')) {
        return !isOurHookBlock(part);
      }
      return true;
    });
    content = kept.join('');
  }

  // Handle inline array format
  const inline = parseInlineArray(content);
  if (inline) {
    const filtered = inline.objects.filter((obj) => !isOurHookBlock(obj));
    if (filtered.length === 0) {
      content = inline.before + inline.after;
    } else {
      const arrayContent = filtered.join(',\n  ');
      content = `${inline.before}hooks = [\n  ${arrayContent}\n]${inline.after}`;
    }
  }

  if (content !== original) {
    writeKimiConfig(content);
    console.log('[Pixel Agents] Hooks removed from ~/.kimi/config.toml');
  }
}

/** Copy the shipped hook script from the extension to ~/.pixel-agents/hooks/ */
export function copyHookScript(extensionPath: string): void {
  const src = path.join(extensionPath, 'dist', 'hooks', KIMI_HOOK_SCRIPT_NAME);
  const dst = getHookScriptPath();
  const dstDir = path.dirname(dst);

  try {
    if (!fs.existsSync(dstDir)) {
      fs.mkdirSync(dstDir, { recursive: true, mode: 0o700 });
    }
    if (!fs.existsSync(src)) {
      console.warn(`[Pixel Agents] Hook script not found at ${src}`);
      return;
    }
    fs.copyFileSync(src, dst);
    fs.chmodSync(dst, 0o700);
    console.log(`[Pixel Agents] Hook script installed at ${dst}`);
  } catch (e) {
    console.error(`[Pixel Agents] Failed to copy hook script: ${e}`);
  }
}
