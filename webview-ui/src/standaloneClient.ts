/**
 * Standalone client — connects to the Pixel Agents standalone server
 * via Server-Sent Events (SSE) and dispatches messages into the same
 * MessageEvent pipeline that VS Code postMessage uses.
 */

let eventSource: EventSource | null = null;
let isConnected = false;

export function initStandaloneClient(onConnect?: () => void): void {
  if (eventSource) return;

  // Connect to the same-origin SSE endpoint
  const url = `${window.location.origin}/api/events`;
  console.log('[StandaloneClient] Connecting to', url);

  eventSource = new EventSource(url);

  eventSource.onopen = () => {
    isConnected = true;
    console.log('[StandaloneClient] Connected');
    onConnect?.();
  };

  eventSource.onmessage = (e) => {
    try {
      const data = JSON.parse(e.data) as Record<string, unknown>;
      // Dispatch as a MessageEvent so useExtensionMessages receives it
      // exactly like a VS Code postMessage
      window.dispatchEvent(new MessageEvent('message', { data }));
    } catch (err) {
      console.error('[StandaloneClient] Failed to parse message:', err);
    }
  };

  eventSource.onerror = (err) => {
    console.error('[StandaloneClient] SSE error:', err);
    isConnected = false;
    // Auto-reconnect is built into EventSource
  };
}

export function isStandaloneConnected(): boolean {
  return isConnected;
}

export function sendStandaloneMessage(msg: Record<string, unknown>): void {
  fetch('/api/message', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(msg),
  }).catch((err) => {
    console.error('[StandaloneClient] Failed to send message:', err);
  });
}
