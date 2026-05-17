import type { OfficeState } from '../office/engine/officeState.js';

interface SessionOffice {
  sessionId: string;
  officeState: OfficeState;
  folderName?: string;
  cwd?: string;
  topic?: string;
  projectDir?: string;
  role?: string;
  agents: number[];
  agentStatuses: Record<number, string>;
}

interface SessionSwitcherProps {
  offices: Map<string, SessionOffice>;
  activeSessionId: string | null;
  onSelectSession: (sessionId: string) => void;
}

export function SessionSwitcher({
  offices,
  activeSessionId,
  onSelectSession,
}: SessionSwitcherProps) {
  const sessions = [...offices.entries()];

  if (sessions.length === 0) {
    return (
      <div
        className="flex flex-col gap-2 p-3 border-r-2 border-border"
        style={{
          width: 200,
          background: 'var(--color-bg)',
          height: '100%',
        }}
      >
        <div className="text-xs text-text-muted text-center py-4">Belum ada sesi aktif</div>
      </div>
    );
  }

  return (
    <div
      className="flex flex-col gap-1 p-2 border-r-2 border-border overflow-y-auto"
      style={{
        width: 220,
        background: 'var(--color-bg)',
        height: '100%',
      }}
    >
      <div className="text-xs font-bold text-text mb-2 px-1 font-pixel">
        SESI AKTIF ({sessions.length})
      </div>
      {sessions.map(([sessionId, office]) => {
        const isActive = sessionId === activeSessionId;
        const hasWaiting = office.agents.some(
          (agentId) => office.agentStatuses[agentId] === 'waiting',
        );
        const hasPermission = office.agents.some(() => {
          // Check if any agent has permission wait - simplified
          return false; // Will be enhanced if needed
        });

        return (
          <button
            key={sessionId}
            onClick={() => onSelectSession(sessionId)}
            className={`text-left px-3 py-2 text-sm border-2 cursor-pointer transition-colors font-pixel ${
              isActive ? 'bg-accent text-white' : 'bg-bg text-text'
            }`}
            style={{
              borderColor: isActive ? 'var(--color-accent)' : 'var(--color-border)',
            }}
            title={office.role ? `Role: ${office.role}` : undefined}
          >
            <div className="flex items-center justify-between gap-1">
              <span className="truncate font-bold" style={{ maxWidth: 160 }}>
                {office.folderName || `${sessionId.slice(0, 8)}...`}
              </span>
              <div className="flex gap-1 shrink-0">
                {hasWaiting && (
                  <span
                    className="w-2 h-2 rounded-full inline-block bg-green-400"
                    title="Waiting"
                  />
                )}
                {hasPermission && (
                  <span
                    className="w-2 h-2 rounded-full inline-block bg-amber-400"
                    title="Permission"
                  />
                )}
              </div>
            </div>
            {office.cwd && (
              <div className="text-xs mt-1 truncate text-text-muted" title={office.cwd}>
                {office.cwd}
              </div>
            )}
            {office.topic && (
              <div className="text-xs mt-1 truncate opacity-70" title={office.topic}>
                {office.topic}
              </div>
            )}
            <div className="text-xs mt-1 text-text-muted">{office.agents.length} agen</div>
          </button>
        );
      })}
    </div>
  );
}
