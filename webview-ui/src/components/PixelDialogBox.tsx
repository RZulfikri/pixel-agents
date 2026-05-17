import type { DialogMessage } from '../hooks/useSessionOffices.js';

interface PixelDialogBoxProps {
  agentName?: string;
  dialogs: DialogMessage[];
}

export function PixelDialogBox({ agentName, dialogs }: PixelDialogBoxProps) {
  if (dialogs.length === 0) return null;

  const latest = dialogs[dialogs.length - 1];
  const isUser = latest.speaker === 'user';
  const speakerLabel = isUser ? '▶ Kamu' : agentName || 'Agent';

  return (
    <div
      className="absolute left-1/2 -translate-x-1/2 z-20 w-[calc(100%-48px)] max-w-[720px]"
      style={{ bottom: 76 }}
    >
      <div
        className="border-4 p-3 font-pixel text-base"
        style={{
          background: 'var(--color-bg-dark)',
          borderColor: 'var(--color-border)',
          boxShadow: '2px 2px 0px var(--color-border)',
          imageRendering: 'pixelated',
        }}
      >
        {/* Speaker name */}
        <div
          className="text-xs font-bold mb-1"
          style={{
            color: isUser ? 'var(--color-accent-bright)' : 'var(--color-status-success)',
          }}
        >
          {speakerLabel}
        </div>

        {/* Dialog text */}
        <div
          className="text-sm leading-relaxed truncate"
          style={{ color: 'var(--color-text)' }}
          title={latest.text}
        >
          {latest.text}
        </div>

        {/* Mini history indicator (dots for recent messages) */}
        {dialogs.length > 1 && (
          <div className="flex gap-1 mt-2 justify-end">
            {dialogs.slice(-5).map((_d, i) => (
              <span
                key={i}
                className="inline-block w-1.5 h-1.5"
                style={{
                  background:
                    i === dialogs.slice(-5).length - 1
                      ? 'var(--color-accent)'
                      : 'var(--color-border)',
                }}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
