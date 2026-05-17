import { useCallback, useEffect, useRef, useState } from 'react';

import { EditorState } from '../office/editor/editorState.js';
import { OfficeState } from '../office/engine/officeState.js';
import { setFloorSprites } from '../office/floorTiles.js';
import { buildDynamicCatalog } from '../office/layout/furnitureCatalog.js';
import { migrateLayoutColors } from '../office/layout/layoutSerializer.js';
import { setCharacterTemplates } from '../office/sprites/spriteData.js';
import type { OfficeLayout, ToolActivity } from '../office/types.js';
import { setWallSprites } from '../office/wallTiles.js';

export interface SubagentCharacter {
  id: number;
  parentAgentId: number;
  parentToolId: string;
  label: string;
}

interface FurnitureAsset {
  id: string;
  name: string;
  label: string;
  category: string;
  file: string;
  width: number;
  height: number;
  footprintW: number;
  footprintH: number;
  isDesk: boolean;
  canPlaceOnWalls: boolean;
  groupId?: string;
  canPlaceOnSurfaces?: boolean;
  backgroundTiles?: number;
  orientation?: string;
  state?: string;
  mirrorSide?: boolean;
  rotationScheme?: string;
  animationGroup?: string;
  frame?: number;
}

export interface DialogMessage {
  speaker: 'user' | 'assistant';
  text: string;
  timestamp: number;
}

interface SessionOffice {
  sessionId: string;
  officeState: OfficeState;
  editorState: EditorState;
  folderName?: string;
  cwd?: string;
  topic?: string;
  projectDir?: string;
  role?: string;
  agentName?: string;
  agents: number[];
  selectedAgent: number | null;
  agentTools: Record<number, ToolActivity[]>;
  agentStatuses: Record<number, string>;
  subagentTools: Record<number, Record<string, ToolActivity[]>>;
  subagentCharacters: SubagentCharacter[];
  dialogs: DialogMessage[];
  layoutReady: boolean;
  layoutWasReset: boolean;
}

interface SessionOfficeState {
  offices: Map<string, SessionOffice>;
  activeSessionId: string | null;
  loadedAssets?: { catalog: FurnitureAsset[]; sprites: Record<string, string[][]> };
  layoutReady: boolean;
  defaultLayout: OfficeLayout | null;
  extensionVersion: string;
  lastSeenVersion: string;
}

function createSessionOffice(sessionId: string, layout: OfficeLayout | null): SessionOffice {
  const os = new OfficeState();
  if (layout) {
    os.rebuildFromLayout(layout);
  }
  return {
    sessionId,
    officeState: os,
    editorState: new EditorState(),
    agents: [],
    selectedAgent: null,
    agentTools: {},
    agentStatuses: {},
    subagentTools: {},
    subagentCharacters: [],
    dialogs: [],
    layoutReady: true,
    layoutWasReset: false,
  };
}

export function useSessionOffices() {
  const stateRef = useRef<SessionOfficeState>({
    offices: new Map(),
    activeSessionId: null,
    layoutReady: false,
    defaultLayout: null,
    extensionVersion: '',
    lastSeenVersion: '',
  });
  const [, forceUpdate] = useState(0);
  const fallbackEditorStateRef = useRef(new EditorState());

  const tick = useCallback(() => forceUpdate((n) => n + 1), []);

  const getActiveOffice = useCallback((): SessionOffice | undefined => {
    const state = stateRef.current;
    if (!state.activeSessionId) return undefined;
    return state.offices.get(state.activeSessionId);
  }, []);

  const getActiveOfficeState = useCallback((): OfficeState | undefined => {
    return getActiveOffice()?.officeState;
  }, [getActiveOffice]);

  useEffect(() => {
    const state = stateRef.current;

    const handler = (e: MessageEvent) => {
      const msg = e.data;
      const type = msg.type as string;
      // ── Global / one-time messages ───────────────────────────────────────────

      if (type === 'layoutLoaded') {
        const rawLayout = msg.layout as OfficeLayout | null;
        const layout = rawLayout && rawLayout.version === 1 ? migrateLayoutColors(rawLayout) : null;
        state.defaultLayout = layout;
        state.layoutReady = true;

        // Apply layout to all existing offices
        for (const office of state.offices.values()) {
          if (layout) {
            office.officeState.rebuildFromLayout(layout);
          }
          office.layoutReady = true;
        }
        tick();
        return;
      }

      if (type === 'characterSpritesLoaded') {
        const characters = msg.characters;
        setCharacterTemplates(characters);
        return;
      }

      if (type === 'floorTilesLoaded') {
        setFloorSprites(msg.sprites);
        return;
      }

      if (type === 'wallTilesLoaded') {
        setWallSprites(msg.sets);
        return;
      }

      if (type === 'furnitureAssetsLoaded') {
        try {
          const catalog = msg.catalog as FurnitureAsset[];
          const sprites = msg.sprites as Record<string, string[][]>;
          buildDynamicCatalog({ catalog, sprites });
          state.loadedAssets = { catalog, sprites };
          tick();
        } catch (err) {
          console.error('Error processing furnitureAssetsLoaded:', err);
        }
        return;
      }

      if (type === 'settingsLoaded') {
        if (typeof msg.extensionVersion === 'string') {
          state.extensionVersion = msg.extensionVersion;
        }
        if (typeof msg.lastSeenVersion === 'string') {
          state.lastSeenVersion = msg.lastSeenVersion;
        }
        tick();
        return;
      }

      if (type === 'existingAgents') {
        const incoming = msg.agents as number[];
        const meta = (msg.agentMeta || {}) as Record<
          number,
          { palette?: number; hueShift?: number; seatId?: string }
        >;
        const folderNames = (msg.folderNames || {}) as Record<number, string>;
        const sessionIds = (msg.sessionIds || {}) as Record<number, string>;
        const topics = (msg.topics || {}) as Record<number, string>;
        const projectDirs = (msg.projectDirs || {}) as Record<number, string>;
        const roles = (msg.roles || {}) as Record<number, string>;
        const cwds = (msg.cwds || {}) as Record<number, string>;
        const agentNames = (msg.agentNames || {}) as Record<number, string>;

        for (const id of incoming) {
          const agentSessionId = sessionIds[id];
          if (!agentSessionId) continue;

          // Ensure office exists
          if (!state.offices.has(agentSessionId)) {
            const newOffice = createSessionOffice(agentSessionId, state.defaultLayout);
            state.offices.set(agentSessionId, newOffice);
          }

          const targetOffice = state.offices.get(agentSessionId)!;
          if (!targetOffice.agents.includes(id)) {
            targetOffice.agents.push(id);
            const m = meta[id];
            targetOffice.officeState.addAgent(
              id,
              m?.palette,
              m?.hueShift,
              m?.seatId,
              true,
              folderNames[id],
            );
          }

          // Set metadata from first agent that has it
          if (topics[id] && !targetOffice.topic) targetOffice.topic = topics[id];
          if (projectDirs[id] && !targetOffice.projectDir)
            targetOffice.projectDir = projectDirs[id];
          if (roles[id] && !targetOffice.role) targetOffice.role = roles[id];
          if (cwds[id] && !targetOffice.cwd) targetOffice.cwd = cwds[id];
          if (folderNames[id] && !targetOffice.folderName)
            targetOffice.folderName = folderNames[id];
          if (agentNames[id] && !targetOffice.agentName) targetOffice.agentName = agentNames[id];
        }

        if (!state.activeSessionId && state.offices.size > 0) {
          state.activeSessionId = [...state.offices.keys()][0];
        }
        tick();
        return;
      }

      // ── Session lifecycle messages ───────────────────────────────────────────

      if (type === 'sessionStarted') {
        const sessionId = msg.sessionId as string;
        const agentId = msg.agentId as number;
        const folderName = msg.folderName as string | undefined;

        if (!state.offices.has(sessionId)) {
          const office = createSessionOffice(sessionId, state.defaultLayout);
          state.offices.set(sessionId, office);
        }

        const office = state.offices.get(sessionId)!;
        if (folderName && !office.folderName) {
          office.folderName = folderName;
        }
        if (!office.agents.includes(agentId)) {
          office.agents.push(agentId);
          office.officeState.addAgent(agentId, undefined, undefined, undefined, true, folderName);
        }

        state.activeSessionId = sessionId;
        tick();
        return;
      }

      if (type === 'sessionEnded') {
        const sessionId = msg.sessionId as string;
        if (state.offices.has(sessionId)) {
          state.offices.delete(sessionId);
          // Switch to another session if the active one was closed
          if (state.activeSessionId === sessionId) {
            const remaining = [...state.offices.keys()];
            state.activeSessionId = remaining.length > 0 ? remaining[0] : null;
          }
          tick();
        }
        return;
      }

      // ── Agent messages (require sessionId) ───────────────────────────────────

      const sessionId = msg.sessionId as string | undefined;
      if (!sessionId) return; // Legacy messages without sessionId are ignored

      const office = state.offices.get(sessionId);
      if (!office) return;
      const os = office.officeState;

      if (type === 'agentDialog') {
        const speaker = msg.speaker as 'user' | 'assistant';
        const text = msg.text as string;
        const timestamp = msg.timestamp as number;
        if (text && text.trim()) {
          office.dialogs.push({ speaker, text: text.trim(), timestamp });
          // Keep only last 50 messages to prevent memory bloat
          if (office.dialogs.length > 50) {
            office.dialogs = office.dialogs.slice(-50);
          }
          tick();
        }
        return;
      }

      if (type === 'agentCreated') {
        const id = msg.id as number;
        const folderName = msg.folderName as string | undefined;
        const isTeammate = msg.isTeammate as boolean | undefined;
        const teammateName = msg.teammateName as string | undefined;
        const teammateParentId = msg.parentAgentId as number | undefined;

        if (!office.agents.includes(id)) {
          office.agents.push(id);
          if (!isTeammate) {
            office.selectedAgent = id;
          }
          if (isTeammate && teammateParentId !== undefined) {
            const parentCh = os.characters.get(teammateParentId);
            os.addAgent(
              id,
              parentCh?.palette,
              parentCh?.hueShift,
              undefined,
              undefined,
              parentCh?.folderName,
            );
            const ch = os.characters.get(id);
            if (ch) {
              ch.leadAgentId = teammateParentId;
              ch.teamName = parentCh?.teamName;
              ch.agentName = teammateName;
            }
          } else {
            os.addAgent(id, undefined, undefined, undefined, undefined, folderName);
          }
          tick();
        }
        return;
      }

      if (type === 'agentClosed') {
        const id = msg.id as number;
        office.agents = office.agents.filter((a) => a !== id);
        if (office.selectedAgent === id) office.selectedAgent = null;
        delete office.agentTools[id];
        delete office.agentStatuses[id];
        delete office.subagentTools[id];
        office.subagentCharacters = office.subagentCharacters.filter((s) => s.parentAgentId !== id);
        os.removeAllSubagents(id);
        os.removeAgent(id);
        tick();
        return;
      }

      if (type === 'agentToolStart') {
        const id = msg.id as number;
        const toolId = msg.toolId as string;
        const status = msg.status as string;
        const toolName = (msg.toolName as string | undefined) ?? '';

        const list = office.agentTools[id] || [];
        if (!list.some((t) => t.toolId === toolId)) {
          office.agentTools[id] = [...list, { toolId, status, done: false, permissionWait: false }];
        }
        os.setAgentTool(id, toolName);
        os.setAgentActive(id, true);
        os.clearPermissionBubble(id);

        if (toolName === 'Task' || toolName === 'Agent') {
          const label = status.startsWith('Subtask:') ? status.slice('Subtask:'.length).trim() : '';
          const subId = os.addSubagent(id, toolId);
          if (!office.subagentCharacters.some((s) => s.id === subId)) {
            office.subagentCharacters.push({
              id: subId,
              parentAgentId: id,
              parentToolId: toolId,
              label,
            });
          }
        }
        tick();
        return;
      }

      if (type === 'agentToolDone') {
        const id = msg.id as number;
        const toolId = msg.toolId as string;
        const list = office.agentTools[id];
        if (list) {
          office.agentTools[id] = list.map((t) => (t.toolId === toolId ? { ...t, done: true } : t));
        }
        tick();
        return;
      }

      if (type === 'agentToolsClear') {
        const id = msg.id as number;
        delete office.agentTools[id];
        delete office.subagentTools[id];
        os.removeAllSubagents(id);
        office.subagentCharacters = office.subagentCharacters.filter((s) => s.parentAgentId !== id);
        os.setAgentTool(id, null);
        os.clearPermissionBubble(id);
        tick();
        return;
      }

      if (type === 'agentStatus') {
        const id = msg.id as number;
        const status = msg.status as string;
        if (status === 'active') {
          delete office.agentStatuses[id];
        } else {
          office.agentStatuses[id] = status;
        }
        os.setAgentActive(id, status === 'active');
        if (status === 'waiting') {
          os.showWaitingBubble(id);
        }
        tick();
        return;
      }

      if (type === 'agentToolPermission') {
        const id = msg.id as number;
        const list = office.agentTools[id];
        if (list) {
          office.agentTools[id] = list.map((t) => (t.done ? t : { ...t, permissionWait: true }));
        }
        os.showPermissionBubble(id);
        tick();
        return;
      }

      if (type === 'subagentToolPermission') {
        const id = msg.id as number;
        const parentToolId = msg.parentToolId as string;
        const subId = os.getSubagentId(id, parentToolId);
        if (subId !== null) {
          os.showPermissionBubble(subId);
        }
        return;
      }

      if (type === 'agentToolPermissionClear') {
        const id = msg.id as number;
        const list = office.agentTools[id];
        if (list && list.some((t) => t.permissionWait)) {
          office.agentTools[id] = list.map((t) =>
            t.permissionWait ? { ...t, permissionWait: false } : t,
          );
        }
        os.clearPermissionBubble(id);
        for (const [subId, meta] of os.subagentMeta) {
          if (meta.parentAgentId === id) {
            os.clearPermissionBubble(subId);
          }
        }
        tick();
        return;
      }

      if (type === 'subagentToolStart') {
        const id = msg.id as number;
        const parentToolId = msg.parentToolId as string;
        const toolId = msg.toolId as string;
        const status = msg.status as string;
        const agentSubs = office.subagentTools[id] || {};
        const list = agentSubs[parentToolId] || [];
        if (!list.some((t) => t.toolId === toolId)) {
          office.subagentTools[id] = {
            ...agentSubs,
            [parentToolId]: [...list, { toolId, status, done: false }],
          };
        }
        const subId = os.getSubagentId(id, parentToolId);
        if (subId !== null) {
          const subToolName = status.split(' ')[0] || status;
          os.setAgentTool(subId, subToolName);
          os.setAgentActive(subId, true);
        }
        tick();
        return;
      }

      if (type === 'subagentToolDone') {
        const id = msg.id as number;
        const parentToolId = msg.parentToolId as string;
        const toolId = msg.toolId as string;
        const agentSubs = office.subagentTools[id];
        if (!agentSubs) return;
        const list = agentSubs[parentToolId];
        if (!list) return;
        office.subagentTools[id] = {
          ...agentSubs,
          [parentToolId]: list.map((t) => (t.toolId === toolId ? { ...t, done: true } : t)),
        };
        tick();
        return;
      }

      if (type === 'subagentClear') {
        const id = msg.id as number;
        const parentToolId = msg.parentToolId as string;
        const agentSubs = office.subagentTools[id];
        if (agentSubs) {
          const next = { ...agentSubs };
          delete next[parentToolId];
          if (Object.keys(next).length === 0) {
            delete office.subagentTools[id];
          } else {
            office.subagentTools[id] = next;
          }
        }
        os.removeSubagent(id, parentToolId);
        office.subagentCharacters = office.subagentCharacters.filter(
          (s) => !(s.parentAgentId === id && s.parentToolId === parentToolId),
        );
        tick();
        return;
      }

      if (type === 'agentSelected') {
        const id = msg.id as number;
        office.selectedAgent = id;
        tick();
        return;
      }
    };

    window.addEventListener('message', handler);
    return () => window.removeEventListener('message', handler);
  }, [tick]);

  const activeOffice = getActiveOffice();
  const activeOfficeState = getActiveOfficeState();

  return {
    // Session management
    offices: stateRef.current.offices,
    activeSessionId: stateRef.current.activeSessionId,
    setActiveSessionId: (id: string | null) => {
      stateRef.current.activeSessionId = id;
      tick();
    },

    // Current office data (for the active session)
    officeState: activeOfficeState,
    editorState: activeOffice?.editorState ?? fallbackEditorStateRef.current,
    agents: activeOffice?.agents ?? [],
    selectedAgent: activeOffice?.selectedAgent ?? null,
    agentTools: activeOffice?.agentTools ?? {},
    agentStatuses: activeOffice?.agentStatuses ?? {},
    subagentTools: activeOffice?.subagentTools ?? {},
    subagentCharacters: activeOffice?.subagentCharacters ?? [],
    dialogs: activeOffice?.dialogs ?? [],
    agentName: activeOffice?.agentName,
    layoutReady: stateRef.current.layoutReady && (activeOffice?.layoutReady ?? false),
    layoutWasReset: activeOffice?.layoutWasReset ?? false,
    loadedAssets: stateRef.current.loadedAssets,

    // Settings
    extensionVersion: stateRef.current.extensionVersion,
    lastSeenVersion: stateRef.current.lastSeenVersion,
  };
}
