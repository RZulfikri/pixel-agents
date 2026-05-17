#!/usr/bin/env node
/**
 * Pixel Agents — Standalone Server
 *
 * Runs without VS Code. Serves the webview UI and pushes live agent updates
 * via Server-Sent Events (SSE).
 *
 * Features:
 * - Static file serving from dist/webview/
 * - SSE endpoint /api/events for live agent updates
 * - Hook endpoint /api/hooks/kimi for Kimi CLI events
 * - File watching for Kimi session transcripts
 * - Layout and config persistence
 *
 * Usage: node server/dist/standalone.js
 * Or:    npm run standalone
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';

import { HOOK_API_PREFIX, MAX_HOOK_BODY_SIZE } from './constants.js';
import { StandaloneBroadcaster } from './standaloneBroadcaster.js';

// ── Paths ────────────────────────────────────────────────────────────────────

const PIXEL_DIR = path.join(os.homedir(), '.pixel-agents');
const SERVER_JSON = path.join(PIXEL_DIR, 'server.json');
const STANDALONE_WORKSPACE_STATE = path.join(PIXEL_DIR, 'standalone-workspace-state.json');
const STANDALONE_GLOBAL_STATE = path.join(PIXEL_DIR, 'standalone-global-state.json');
const STANDALONE_SERVER_JSON = path.join(PIXEL_DIR, 'standalone-server.json');
const LAYOUT_FILE = path.join(PIXEL_DIR, 'layout.json');
const CONFIG_FILE = path.join(PIXEL_DIR, 'config.json');

// dist/webview/ relative to project root
function findProjectRoot(): string {
  let dir = __dirname;
  while (dir !== path.dirname(dir)) {
    if (
      fs.existsSync(path.join(dir, 'package.json')) &&
      fs.existsSync(path.join(dir, 'dist', 'webview'))
    ) {
      return dir;
    }
    dir = path.dirname(dir);
  }
  return process.cwd();
}

const WEBVIEW_DIR = path.join(findProjectRoot(), 'dist', 'webview');

// ── Types ────────────────────────────────────────────────────────────────────

interface StandaloneAgent {
  id: number;
  sessionId: string;
  terminalName: string;
  jsonlFile: string;
  projectDir: string;
  folderName?: string;
  cwd?: string;
  topic?: string;
  role?: string;
  agentName?: string;
  palette?: number;
  hueShift?: number;
  seatId?: string | null;
}

interface AgentState {
  id: number;
  sessionId: string;
  jsonlFile: string;
  projectDir: string;
  folderName?: string;
  cwd?: string;
  topic?: string;
  role?: string;
  agentName?: string;
  fileOffset: number;
  lineBuffer: string;
  isWaiting: boolean;
  permissionSent: boolean;
  hadToolsInTurn: boolean;
  lastDataAt: number;
  linesProcessed: number;
  hookDelivered: boolean;
  activeToolIds: Set<string>;
  activeToolStatuses: Map<string, string>;
  activeToolNames: Map<string, string>;
  activeSubagentToolIds: Map<string, Set<string>>;
  activeSubagentToolNames: Map<string, Map<string, string>>;
  backgroundAgentToolIds: Set<string>;
}

interface ServerConfig {
  port: number;
  pid: number;
  token: string;
  startedAt: number;
}

// ── State ────────────────────────────────────────────────────────────────────

const agents = new Map<number, AgentState>();
const pollingTimers = new Map<number, ReturnType<typeof setInterval>>();
const waitingTimers = new Map<number, ReturnType<typeof setTimeout>>();
const permissionTimers = new Map<number, ReturnType<typeof setTimeout>>();
let nextAgentId = 1;
let authToken = '';

const broadcaster = new StandaloneBroadcaster();

// ── Persistence helpers ──────────────────────────────────────────────────────

function readJsonFile<T>(filePath: string): T | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf-8')) as T;
  } catch {
    return null;
  }
}

function writeJsonFile(filePath: string, data: unknown): void {
  try {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = filePath + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, filePath);
  } catch (e) {
    console.error(`[Standalone] Failed to write ${path.basename(filePath)}:`, e);
  }
}

function loadPersistedAgents(): StandaloneAgent[] {
  const state = readJsonFile<Record<string, unknown>>(STANDALONE_WORKSPACE_STATE);
  const list = state?.['pixel-agents.agents'] as StandaloneAgent[] | undefined;
  return list ?? [];
}

function loadGlobalState(): Record<string, unknown> {
  return readJsonFile(STANDALONE_GLOBAL_STATE) ?? {};
}

function loadLayout(): Record<string, unknown> | null {
  return readJsonFile(LAYOUT_FILE);
}

function loadConfig(): Record<string, unknown> | null {
  return readJsonFile(CONFIG_FILE);
}

// ── File watching ────────────────────────────────────────────────────────────

const FILE_WATCHER_POLL_INTERVAL_MS = 500;
const MAX_READ_BYTES = 65536;

function startFileWatching(agentId: number): void {
  const agent = agents.get(agentId);
  if (!agent) return;

  const interval = setInterval(() => {
    if (!agents.has(agentId)) {
      clearInterval(interval);
      return;
    }
    readNewLines(agentId);
  }, FILE_WATCHER_POLL_INTERVAL_MS);

  pollingTimers.set(agentId, interval);
}

function readNewLines(agentId: number): void {
  const agent = agents.get(agentId);
  if (!agent) return;

  try {
    const stat = fs.statSync(agent.jsonlFile);
    if (stat.size <= agent.fileOffset) return;

    const bytesToRead = Math.min(stat.size - agent.fileOffset, MAX_READ_BYTES);
    const buf = Buffer.alloc(bytesToRead);
    const fd = fs.openSync(agent.jsonlFile, 'r');
    fs.readSync(fd, buf, 0, buf.length, agent.fileOffset);
    fs.closeSync(fd);
    agent.fileOffset += bytesToRead;

    const text = agent.lineBuffer + buf.toString('utf-8');
    const lines = text.split('\n');
    agent.lineBuffer = lines.pop() || '';

    for (const line of lines) {
      if (!line.trim()) continue;
      processTranscriptLine(agentId, line);
    }
  } catch (e) {
    if (e instanceof Error && 'code' in e && (e as NodeJS.ErrnoException).code === 'ENOENT') return;
    console.log(`[Standalone] Watcher: Agent ${agentId} - read error:`, e);
  }
}

function processTranscriptLine(agentId: number, line: string): void {
  const agent = agents.get(agentId);
  if (!agent) return;
  agent.linesProcessed++;
  agent.lastDataAt = Date.now();

  try {
    const record = JSON.parse(line) as Record<string, unknown>;
    const type = record.type as string | undefined;

    if (type === 'message') {
      const msg = record.message as Record<string, unknown> | undefined;
      const msgType = msg?.type as string | undefined;

      if (msgType === 'TurnBegin') {
        agent.activeToolIds.clear();
        agent.activeToolStatuses.clear();
        agent.activeToolNames.clear();
        agent.activeSubagentToolIds.clear();
        agent.activeSubagentToolNames.clear();
        agent.isWaiting = false;
        agent.hadToolsInTurn = false;
        agent.permissionSent = false;
        broadcaster.broadcast({ type: 'agentToolsClear', id: agentId, sessionId: agent.sessionId });
        broadcaster.broadcast({
          type: 'agentStatus',
          id: agentId,
          status: 'active',
          sessionId: agent.sessionId,
        });
      } else if (msgType === 'TurnEnd') {
        agent.isWaiting = true;
        agent.hadToolsInTurn = false;
        broadcaster.broadcast({
          type: 'agentStatus',
          id: agentId,
          status: 'waiting',
          sessionId: agent.sessionId,
        });
      } else if (msgType === 'ToolCall') {
        const payload = msg?.payload as Record<string, unknown> | undefined;
        const toolName = payload?.type as string | undefined;
        if (toolName) {
          const toolId = `tool-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
          const status = toolName;
          agent.activeToolIds.add(toolId);
          agent.activeToolStatuses.set(toolId, status);
          agent.activeToolNames.set(toolId, toolName);
          agent.hadToolsInTurn = true;
          broadcaster.broadcast({
            type: 'agentToolStart',
            id: agentId,
            toolId,
            status,
            toolName,
            sessionId: agent.sessionId,
          });
        }
      } else if (msgType === 'ToolResult') {
        for (const toolId of agent.activeToolIds) {
          broadcaster.broadcast({
            type: 'agentToolDone',
            id: agentId,
            toolId,
            sessionId: agent.sessionId,
          });
        }
      }
    }

    // Handle raw chat messages (user / assistant) for RPG dialog display
    const role = record.role as string | undefined;
    if (role === 'user' || role === 'assistant') {
      const text = extractDialogText(record);
      if (text && text.trim().length > 0 && !text.includes('<system>')) {
        broadcaster.broadcast({
          type: 'agentDialog',
          id: agentId,
          sessionId: agent.sessionId,
          speaker: role,
          text: text.trim(),
          timestamp: Date.now(),
        });
      }
    }
  } catch {
    // Not JSON or unknown format — ignore
  }
}

// ── Agent lifecycle ──────────────────────────────────────────────────────────

function extractDialogText(record: Record<string, unknown>): string | undefined {
  const content = record.content;
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    // Modern format: array of { type, text } blocks
    const textParts = content
      .filter(
        (c): c is { type: string; text: string } =>
          typeof c === 'object' &&
          c !== null &&
          typeof (c as Record<string, unknown>).text === 'string',
      )
      .map((c) => c.text);
    return textParts.join(' ');
  }
  return undefined;
}

function readSessionTopic(projectDir: string): string | undefined {
  try {
    // Try state.json first (has custom_title set by user)
    const statePath = path.join(projectDir, 'state.json');
    if (fs.existsSync(statePath)) {
      const raw = fs.readFileSync(statePath, 'utf-8');
      const state = JSON.parse(raw) as Record<string, unknown>;
      const title = state.custom_title as string | undefined;
      if (title && title.trim()) return title.trim();
    }

    // Fallback: read first user message from context.jsonl
    const contextPath = path.join(projectDir, 'context.jsonl');
    if (fs.existsSync(contextPath)) {
      const fd = fs.openSync(contextPath, 'r');
      const buf = Buffer.alloc(4096);
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
      fs.closeSync(fd);
      const text = buf.toString('utf-8', 0, bytesRead);
      const lines = text.split('\n');
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const record = JSON.parse(line) as Record<string, unknown>;
          if (record.role === 'user') {
            const content = record.content as Array<{ type: string; text: string }> | undefined;
            const textParts = content?.filter((c) => c.type === 'text').map((c) => c.text);
            const fullText = textParts?.join(' ') ?? '';
            // Skip system/compaction messages
            if (fullText.includes('<system>') || fullText.includes('<current_focus>')) continue;
            const cleaned = fullText
              .replace(/<[^>]+>/g, ' ')
              .replace(/\s+/g, ' ')
              .trim();
            if (cleaned.length > 3) {
              return cleaned.length > 80 ? cleaned.slice(0, 80) + '...' : cleaned;
            }
          }
        } catch {
          // ignore parse error
        }
      }
    }
  } catch {
    // ignore
  }
  return undefined;
}

function readAgentRole(projectDir: string): string | undefined {
  try {
    const contextPath = path.join(projectDir, 'context.jsonl');
    if (!fs.existsSync(contextPath)) return undefined;
    // Read just the first line (system prompt can be very long)
    const firstLine = fs.readFileSync(contextPath, 'utf-8').split('\n')[0];
    if (!firstLine) return undefined;
    const record = JSON.parse(firstLine) as Record<string, unknown>;
    if (record.role === '_system_prompt') {
      const content = record.content as string | undefined;
      if (content) {
        // Extract "You are X" from system prompt
        const match = /You are ([^,.]+)/.exec(content);
        if (match) {
          return match[1].trim();
        }
      }
    }
  } catch {
    // ignore
  }
  return undefined;
}

function readAgentName(projectDir: string, folderName?: string): string | undefined {
  try {
    // Priority 1: custom_title from state.json
    const statePath = path.join(projectDir, 'state.json');
    if (fs.existsSync(statePath)) {
      const raw = fs.readFileSync(statePath, 'utf-8');
      const state = JSON.parse(raw) as Record<string, unknown>;
      const title = state.custom_title as string | undefined;
      if (title && title.trim().length > 1) {
        const clean = title
          .trim()
          .replace(/<[^>]+>/g, '')
          .replace(/\s+/g, ' ');
        return clean.length > 40 ? clean.slice(0, 40) + '...' : clean;
      }
    }
  } catch {
    // ignore
  }
  // Priority 2: folder name (basename of CWD)
  if (folderName && folderName.trim().length > 0) {
    return folderName.trim();
  }
  return undefined;
}

function createAgentState(persisted: StandaloneAgent): AgentState {
  return {
    id: persisted.id,
    sessionId: persisted.sessionId,
    jsonlFile: persisted.jsonlFile,
    projectDir: persisted.projectDir,
    folderName: persisted.folderName,
    cwd: persisted.cwd,
    topic: persisted.topic,
    role: persisted.role,
    agentName: persisted.agentName,
    fileOffset: 0,
    lineBuffer: '',
    isWaiting: false,
    permissionSent: false,
    hadToolsInTurn: false,
    lastDataAt: Date.now(),
    linesProcessed: 0,
    hookDelivered: false,
    activeToolIds: new Set(),
    activeToolStatuses: new Map(),
    activeToolNames: new Map(),
    activeSubagentToolIds: new Map(),
    activeSubagentToolNames: new Map(),
    backgroundAgentToolIds: new Set(),
  };
}

function addAgent(persisted: StandaloneAgent): void {
  if (agents.has(persisted.id)) return;

  const agent = createAgentState(persisted);
  agents.set(persisted.id, agent);
  if (persisted.id >= nextAgentId) nextAgentId = persisted.id + 1;

  // Find the actual transcript file (wire.jsonl or context.jsonl)
  let transcriptFile = persisted.jsonlFile;
  if (!fs.existsSync(transcriptFile)) {
    const dir = path.dirname(transcriptFile);
    const contextFile = path.join(dir, 'context.jsonl');
    if (fs.existsSync(contextFile)) {
      transcriptFile = contextFile;
      agent.jsonlFile = transcriptFile;
    }
  }

  // Extract session topic from state.json
  if (!agent.topic) {
    const sessionDir = path.dirname(agent.jsonlFile);
    agent.topic = readSessionTopic(sessionDir);
  }

  // Extract agent role from system prompt
  if (!agent.role) {
    const sessionDir = path.dirname(agent.jsonlFile);
    agent.role = readAgentRole(sessionDir);
  }

  // Extract agent name for RPG dialog display
  if (!agent.agentName) {
    const sessionDir = path.dirname(agent.jsonlFile);
    agent.agentName = readAgentName(sessionDir, agent.folderName);
  }

  if (fs.existsSync(transcriptFile)) {
    try {
      const stat = fs.statSync(transcriptFile);
      agent.fileOffset = stat.size;
      startFileWatching(persisted.id);
      readNewLines(persisted.id);
    } catch {
      // ignore
    }
  }

  broadcaster.broadcast({
    type: 'sessionStarted',
    sessionId: persisted.sessionId,
    agentId: persisted.id,
    folderName: persisted.folderName,
  });

  broadcaster.broadcast({
    type: 'agentCreated',
    id: persisted.id,
    sessionId: persisted.sessionId,
    folderName: persisted.folderName,
  });

  console.log(
    `[Standalone] Agent ${persisted.id} added (${persisted.terminalName}, ${path.basename(transcriptFile)})`,
  );
}

function removeAgent(agentId: number): void {
  const agent = agents.get(agentId);
  if (!agent) return;

  const timer = pollingTimers.get(agentId);
  if (timer) clearInterval(timer);
  pollingTimers.delete(agentId);

  const wt = waitingTimers.get(agentId);
  if (wt) clearTimeout(wt);
  waitingTimers.delete(agentId);

  const pt = permissionTimers.get(agentId);
  if (pt) clearTimeout(pt);
  permissionTimers.delete(agentId);

  const sessionId = agent?.sessionId;
  agents.delete(agentId);
  broadcaster.broadcast({ type: 'agentClosed', id: agentId, sessionId });

  // Only broadcast sessionEnded if this was the last agent in the session
  const hasOtherAgentsInSession = [...agents.values()].some((a) => a.sessionId === sessionId);
  if (!hasOtherAgentsInSession && sessionId) {
    broadcaster.broadcast({ type: 'sessionEnded', sessionId });
  }
  console.log(`[Standalone] Agent ${agentId} removed`);
}

// ── Hook handling ────────────────────────────────────────────────────────────

function handleKimiHook(event: Record<string, unknown>): void {
  const eventName = event.hook_event_name as string | undefined;
  const sessionId = event.session_id as string | undefined;
  if (!eventName || !sessionId) return;

  // Find agent by session ID
  let agentId: number | undefined;
  for (const [id, agent] of agents) {
    if (agent.sessionId === sessionId) {
      agentId = id;
      break;
    }
  }

  if (eventName === 'SessionStart') {
    const cwd = event.cwd as string | undefined;
    if (agentId === undefined) {
      const transcriptPath = event.transcript_path as string | undefined;
      const projectDir = transcriptPath ? path.dirname(transcriptPath) : (cwd ?? os.homedir());
      const jsonlFile = transcriptPath ?? '';

      const persisted: StandaloneAgent = {
        id: nextAgentId++,
        sessionId,
        terminalName: `Kimi Code #${nextAgentId - 1}`,
        jsonlFile,
        projectDir,
        folderName: cwd ? path.basename(cwd) : undefined,
        cwd,
      };
      addAgent(persisted);
    } else if (agentId !== undefined) {
      const agent = agents.get(agentId);
      if (agent) {
        agent.hookDelivered = true;
        if (cwd) {
          agent.cwd = cwd;
          agent.folderName = path.basename(cwd);
          persistAgentMetadata(agentId);
        }
      }
    }
    return;
  }

  if (agentId === undefined) return;
  const agent = agents.get(agentId);
  if (!agent) return;

  agent.hookDelivered = true;

  switch (eventName) {
    case 'SessionEnd': {
      const reason = event.reason as string | undefined;
      if (reason === 'exit' || reason === 'logout') {
        removeAgent(agentId);
      } else {
        agent.isWaiting = true;
        broadcaster.broadcast({
          type: 'agentStatus',
          id: agentId,
          status: 'waiting',
          sessionId: agent.sessionId,
        });
      }
      break;
    }
    case 'Stop': {
      agent.isWaiting = true;
      agent.hadToolsInTurn = false;
      broadcaster.broadcast({
        type: 'agentStatus',
        id: agentId,
        status: 'waiting',
        sessionId: agent.sessionId,
      });
      break;
    }
    case 'PermissionRequest': {
      agent.permissionSent = true;
      broadcaster.broadcast({
        type: 'agentToolPermission',
        id: agentId,
        sessionId: agent.sessionId,
      });
      break;
    }
    case 'PreToolUse': {
      const toolName = event.tool_name as string | undefined;
      if (toolName) {
        agent.isWaiting = false;
        agent.hadToolsInTurn = true;
        const toolId = `hook-${Date.now()}`;
        agent.activeToolIds.add(toolId);
        agent.activeToolStatuses.set(toolId, toolName);
        agent.activeToolNames.set(toolId, toolName);
        broadcaster.broadcast({
          type: 'agentToolStart',
          id: agentId,
          toolId,
          status: toolName,
          toolName,
          sessionId: agent.sessionId,
        });
        broadcaster.broadcast({
          type: 'agentStatus',
          id: agentId,
          status: 'active',
          sessionId: agent.sessionId,
        });
      }
      break;
    }
    case 'PostToolUse':
    case 'PostToolUseFailure': {
      agent.activeToolIds.clear();
      agent.activeToolStatuses.clear();
      agent.activeToolNames.clear();
      broadcaster.broadcast({ type: 'agentToolsClear', id: agentId, sessionId: agent.sessionId });
      break;
    }
    case 'Notification': {
      const notificationType = event.notification_type as string | undefined;
      if (notificationType === 'idle_prompt') {
        agent.isWaiting = true;
        broadcaster.broadcast({
          type: 'agentStatus',
          id: agentId,
          status: 'waiting',
          sessionId: agent.sessionId,
        });
      } else if (notificationType === 'permission_prompt') {
        agent.permissionSent = true;
        broadcaster.broadcast({
          type: 'agentToolPermission',
          id: agentId,
          sessionId: agent.sessionId,
        });
      }
      break;
    }
  }
}

// ── HTTP request router ──────────────────────────────────────────────────────

function serveStaticFile(urlPath: string, res: http.ServerResponse): void {
  const safePath = path.normalize(urlPath).replace(/^(\.\.[\/\\])+/, '');
  const filePath = path.join(WEBVIEW_DIR, safePath || 'index.html');

  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch {
    res.writeHead(404);
    res.end('Not found');
    return;
  }

  if (stat.isDirectory()) {
    serveStaticFile(path.join(safePath, 'index.html'), res);
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  const mimeTypes: Record<string, string> = {
    '.html': 'text/html',
    '.js': 'application/javascript',
    '.css': 'text/css',
    '.json': 'application/json',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.otf': 'font/otf',
  };

  res.writeHead(200, { 'Content-Type': mimeTypes[ext] ?? 'application/octet-stream' });
  const stream = fs.createReadStream(filePath);
  stream.pipe(res);
  stream.on('error', () => {
    if (!res.headersSent) {
      res.writeHead(500);
      res.end('Error reading file');
    }
  });
}

function handleHookRequest(req: http.IncomingMessage, res: http.ServerResponse, url: string): void {
  const authHeader = req.headers['authorization'] ?? '';
  const expectedToken = `Bearer ${authToken}`;
  const authBuf = Buffer.from(authHeader);
  const expectedBuf = Buffer.from(expectedToken);
  if (authBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(authBuf, expectedBuf)) {
    res.writeHead(401);
    res.end('unauthorized');
    return;
  }

  const providerId = url.slice(HOOK_API_PREFIX.length + 1);
  if (!providerId || !/^[a-z0-9-]+$/.test(providerId)) {
    res.writeHead(400);
    res.end('invalid provider id');
    return;
  }

  let body = '';
  let bodySize = 0;
  let responded = false;

  req.on('data', (chunk: Buffer) => {
    bodySize += chunk.length;
    if (bodySize > MAX_HOOK_BODY_SIZE && !responded) {
      responded = true;
      res.writeHead(413);
      res.end('payload too large');
      req.destroy();
      return;
    }
    if (!responded) {
      body += chunk.toString();
    }
  });

  req.on('end', () => {
    if (responded) return;
    try {
      const event = JSON.parse(body) as Record<string, unknown>;
      if (event.session_id && event.hook_event_name) {
        if (providerId === 'kimi' || providerId === 'claude') {
          handleKimiHook(event);
        }
      }
      res.writeHead(200);
      res.end('ok');
    } catch {
      res.writeHead(400);
      res.end('invalid json');
    }
  });
}

function sendInitialState(clientId: number): void {
  const layout = loadLayout();
  const globalState = loadGlobalState();

  broadcaster.sendTo(clientId, {
    type: 'layoutLoaded',
    layout,
    wasReset: false,
  });

  const agentIds = [...agents.keys()].sort((a, b) => a - b);
  const agentMeta: Record<number, { palette?: number; hueShift?: number; seatId?: string | null }> =
    {};
  const folderNames: Record<number, string> = {};
  const cwds: Record<number, string> = {};

  for (const [id, agent] of agents) {
    const persisted = loadPersistedAgents().find((a) => a.id === id);
    if (persisted) {
      agentMeta[id] = {
        palette: persisted.palette,
        hueShift: persisted.hueShift,
        seatId: persisted.seatId,
      };
    }
    if (agent.folderName) folderNames[id] = agent.folderName;
    if (agent.cwd) cwds[id] = agent.cwd;
  }

  const sessionIds: Record<number, string> = {};
  const topics: Record<number, string> = {};
  const projectDirs: Record<number, string> = {};
  const roles: Record<number, string> = {};
  const agentNames: Record<number, string> = {};
  for (const [id, agent] of agents) {
    sessionIds[id] = agent.sessionId;
    if (agent.topic) topics[id] = agent.topic;
    projectDirs[id] = agent.projectDir;
    if (agent.role) roles[id] = agent.role;
    if (agent.agentName) agentNames[id] = agent.agentName;
  }

  broadcaster.sendTo(clientId, {
    type: 'existingAgents',
    agents: agentIds,
    agentMeta,
    folderNames,
    cwds,
    sessionIds,
    topics,
    projectDirs,
    roles,
    agentNames,
  });

  broadcaster.sendTo(clientId, {
    type: 'settingsLoaded',
    soundEnabled: false,
    watchAllSessions: globalState['pixel-agents.watchAllSessions'] ?? true,
    alwaysShowLabels: globalState['pixel-agents.alwaysShowLabels'] ?? true,
    hooksEnabled: true,
    hooksInfoShown: true,
    extensionVersion: '1.3.0-standalone',
    lastSeenVersion: globalState['pixel-agents.lastSeenVersion'] ?? '1.3',
    externalAssetDirectories: loadConfig()?.externalAssetDirectories ?? [],
  });
}

function handleApiRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  urlPath: string,
): void {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  // Hook endpoint
  if (req.method === 'POST' && urlPath.startsWith(HOOK_API_PREFIX + '/')) {
    handleHookRequest(req, res, urlPath);
    return;
  }

  // Health check
  if (req.method === 'GET' && urlPath === '/api/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', mode: 'standalone' }));
    return;
  }

  if (urlPath === '/api/agents' && req.method === 'GET') {
    const agentList = [...agents.values()].map((a) => ({
      id: a.id,
      sessionId: a.sessionId,
      projectDir: a.projectDir,
      isWaiting: a.isWaiting,
    }));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(agentList));
    return;
  }

  if (urlPath === '/api/layout' && req.method === 'GET') {
    const layout = loadLayout();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(layout));
    return;
  }

  if (urlPath === '/api/settings' && req.method === 'GET') {
    const globalState = loadGlobalState();
    const config = loadConfig();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        soundEnabled: false,
        watchAllSessions: globalState['pixel-agents.watchAllSessions'] ?? true,
        alwaysShowLabels: globalState['pixel-agents.alwaysShowLabels'] ?? true,
        hooksEnabled: true,
        hooksInfoShown: true,
        externalAssetDirectories: config?.externalAssetDirectories ?? [],
        lastSeenVersion: globalState['pixel-agents.lastSeenVersion'] ?? '1.3',
        extensionVersion: '1.3.0-standalone',
      }),
    );
    return;
  }

  if (urlPath === '/api/events' && req.method === 'GET') {
    const clientId = broadcaster.addClient(res);
    console.log(`[Standalone] Browser connected (clients: ${broadcaster.clientCount})`);
    sendInitialState(clientId);
    return;
  }

  if (urlPath === '/api/message' && req.method === 'POST') {
    let body = '';
    req.on('data', (chunk: Buffer) => {
      body += chunk.toString();
    });
    req.on('end', () => {
      try {
        const msg = JSON.parse(body) as Record<string, unknown>;
        handleBrowserMessage(msg);
      } catch {
        // ignore
      }
      res.writeHead(200);
      res.end('ok');
    });
    return;
  }

  res.writeHead(404);
  res.end('Not found');
}

function persistAgentMetadata(agentId: number): void {
  const agent = agents.get(agentId);
  if (!agent) return;
  const state = readJsonFile<Record<string, unknown>>(STANDALONE_WORKSPACE_STATE) ?? {};
  const persistedAgents = (state['pixel-agents.agents'] as StandaloneAgent[] | undefined) ?? [];
  const persisted = persistedAgents.find((a) => a.id === agentId);
  if (persisted) {
    if (agent.folderName) persisted.folderName = agent.folderName;
    if (agent.cwd) persisted.cwd = agent.cwd;
    if (agent.topic) persisted.topic = agent.topic;
    if (agent.role) persisted.role = agent.role;
    state['pixel-agents.agents'] = persistedAgents;
    writeJsonFile(STANDALONE_WORKSPACE_STATE, state);
  }
}

function handleBrowserMessage(msg: Record<string, unknown>): void {
  const type = msg.type as string | undefined;

  if (type === 'saveLayout') {
    const layout = msg.layout as Record<string, unknown> | undefined;
    if (layout) writeJsonFile(LAYOUT_FILE, layout);
  } else if (type === 'saveAgentSeats') {
    const seats = msg.seats as Record<string, unknown> | undefined;
    if (seats) {
      const state = readJsonFile<Record<string, unknown>>(STANDALONE_WORKSPACE_STATE) ?? {};
      const persistedAgents = (state['pixel-agents.agents'] as StandaloneAgent[] | undefined) ?? [];
      for (const [idStr, seatInfo] of Object.entries(seats ?? {})) {
        const id = parseInt(idStr, 10);
        const agent = persistedAgents.find((a) => a.id === id);
        if (agent && typeof seatInfo === 'object' && seatInfo !== null) {
          const s = seatInfo as Record<string, unknown>;
          if (typeof s.palette === 'number') agent.palette = s.palette;
          if (typeof s.hueShift === 'number') agent.hueShift = s.hueShift;
          if (s.seatId !== undefined) agent.seatId = s.seatId as string | null;
        }
      }
      state['pixel-agents.agents'] = persistedAgents;
      writeJsonFile(STANDALONE_WORKSPACE_STATE, state);
    }
  } else if (type === 'setLastSeenVersion') {
    const version = msg.version as string | undefined;
    if (version) {
      const state = loadGlobalState();
      state['pixel-agents.lastSeenVersion'] = version;
      writeJsonFile(STANDALONE_GLOBAL_STATE, state);
    }
  } else if (type === 'setAlwaysShowLabels') {
    const enabled = msg.enabled as boolean | undefined;
    if (typeof enabled === 'boolean') {
      const state = loadGlobalState();
      state['pixel-agents.alwaysShowLabels'] = enabled;
      writeJsonFile(STANDALONE_GLOBAL_STATE, state);
    }
  } else if (type === 'setWatchAllSessions') {
    const enabled = msg.enabled as boolean | undefined;
    if (typeof enabled === 'boolean') {
      const state = loadGlobalState();
      state['pixel-agents.watchAllSessions'] = enabled;
      writeJsonFile(STANDALONE_GLOBAL_STATE, state);
    }
  }
}

function handleRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
  const urlPath = req.url ?? '/';

  if (urlPath.startsWith('/api/')) {
    handleApiRequest(req, res, urlPath);
    return;
  }

  serveStaticFile(urlPath, res);
}

// ── Main ─────────────────────────────────────────────────────────────────────

function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function discoverKimiSessions(): StandaloneAgent[] {
  const sessionsDir = path.join(os.homedir(), '.kimi', 'sessions');
  if (!fs.existsSync(sessionsDir)) return [];

  const discovered: StandaloneAgent[] = [];
  const now = Date.now();
  const MAX_AGE_MS = 24 * 60 * 60 * 1000; // 24 hours

  for (const groupDir of fs.readdirSync(sessionsDir)) {
    const groupPath = path.join(sessionsDir, groupDir);
    if (!fs.statSync(groupPath).isDirectory()) continue;

    for (const sessionId of fs.readdirSync(groupPath)) {
      const sessionPath = path.join(groupPath, sessionId);
      if (!fs.statSync(sessionPath).isDirectory()) continue;

      // Skip if session already registered
      const alreadyRegistered = [...agents.values()].some((a) => a.sessionId === sessionId);
      if (alreadyRegistered) continue;

      // Check for transcript files
      const wireFile = path.join(sessionPath, 'wire.jsonl');
      const contextFile = path.join(sessionPath, 'context.jsonl');
      const transcriptFile = fs.existsSync(wireFile)
        ? wireFile
        : fs.existsSync(contextFile)
          ? contextFile
          : '';
      if (!transcriptFile) continue;

      // Skip archived sessions
      const stateFile = path.join(sessionPath, 'state.json');
      if (fs.existsSync(stateFile)) {
        try {
          const state = JSON.parse(fs.readFileSync(stateFile, 'utf-8')) as Record<string, unknown>;
          if (state.archived === true) continue;
        } catch {
          // ignore
        }
      }

      // Check if session is recent (context.jsonl modified within 24h)
      try {
        const stat = fs.statSync(transcriptFile);
        if (now - stat.mtime.getTime() > MAX_AGE_MS) continue;
      } catch {
        continue;
      }

      const agentId = nextAgentId++;
      const topic = readSessionTopic(sessionPath);
      const role = readAgentRole(sessionPath);

      discovered.push({
        id: agentId,
        sessionId,
        terminalName: `Kimi Code #${agentId}`,
        jsonlFile: transcriptFile,
        projectDir: sessionPath,
        topic,
        role,
      });
    }
  }

  return discovered;
}

async function main(): Promise<void> {
  console.log('[Standalone] Starting Pixel Agents standalone server...');

  // Load persisted agents
  const persistedAgents = loadPersistedAgents();
  console.log(`[Standalone] Loading ${persistedAgents.length} persisted agent(s)`);
  for (const persisted of persistedAgents) {
    addAgent(persisted);
  }

  // Auto-discover active Kimi sessions that existed before server started
  const discovered = discoverKimiSessions();
  if (discovered.length > 0) {
    console.log(`[Standalone] Discovered ${discovered.length} active Kimi session(s)`);
    for (const agent of discovered) {
      addAgent(agent);
    }
    // Persist discovered agents
    const state = readJsonFile<Record<string, unknown>>(STANDALONE_WORKSPACE_STATE) ?? {};
    const allAgents = (state['pixel-agents.agents'] as StandaloneAgent[] | undefined) ?? [];
    for (const agent of discovered) {
      if (!allAgents.some((a) => a.id === agent.id)) {
        allAgents.push(agent);
      }
    }
    state['pixel-agents.agents'] = allAgents;
    writeJsonFile(STANDALONE_WORKSPACE_STATE, state);
  }

  // Generate auth token for hooks
  authToken = crypto.randomUUID();

  // Check if another standalone server is already running
  const existing = readJsonFile<ServerConfig>(SERVER_JSON);
  if (existing && isProcessRunning(existing.pid) && existing.pid !== process.pid) {
    console.log(
      `[Standalone] Another server is running on port ${existing.port} (PID ${existing.pid})`,
    );
    console.log(`[Standalone] Exiting to avoid conflicts.`);
    process.exit(0);
  }

  // Start combined HTTP server
  const server = http.createServer(handleRequest);
  // SSE connections must stay open indefinitely; no global socket timeout
  server.setTimeout(0);

  await new Promise<void>((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr && typeof addr === 'object') {
        const port = addr.port;
        const config: ServerConfig = {
          port,
          pid: process.pid,
          token: authToken,
          startedAt: Date.now(),
        };
        writeJsonFile(SERVER_JSON, config);
        writeJsonFile(STANDALONE_SERVER_JSON, { port, startedAt: Date.now() });
        console.log(`[Standalone] Server listening on http://127.0.0.1:${port}`);
        console.log(`[Standalone] Press Ctrl+C to stop`);
        server.removeListener('error', reject);
        server.on('error', (err) => {
          console.error(`[Standalone] Server error:`, err);
        });
        resolve();
      } else {
        reject(new Error('Failed to get server address'));
      }
    });
  });

  // Graceful shutdown
  process.on('SIGINT', () => {
    console.log('\n[Standalone] Shutting down...');
    server.close();
    for (const [, timer] of pollingTimers) clearInterval(timer);
    for (const [, timer] of waitingTimers) clearTimeout(timer);
    for (const [, timer] of permissionTimers) clearTimeout(timer);
    try {
      if (fs.existsSync(SERVER_JSON)) {
        const existing = JSON.parse(fs.readFileSync(SERVER_JSON, 'utf-8')) as ServerConfig;
        if (existing.pid === process.pid) fs.unlinkSync(SERVER_JSON);
      }
    } catch {
      // ignore
    }
    process.exit(0);
  });
}

main().catch((err) => {
  console.error('[Standalone] Fatal error:', err);
  process.exit(1);
});
