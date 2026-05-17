import { isBrowserRuntime } from './runtime';
import { sendStandaloneMessage } from './standaloneClient.js';

declare function acquireVsCodeApi(): { postMessage(msg: unknown): void };

export const vscode: { postMessage(msg: unknown): void } = isBrowserRuntime
  ? {
      postMessage: (msg: unknown) => {
        console.log('[vscode.postMessage]', msg);
        sendStandaloneMessage(msg as Record<string, unknown>);
      },
    }
  : (acquireVsCodeApi() as { postMessage(msg: unknown): void });
