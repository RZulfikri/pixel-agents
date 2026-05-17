/**
 * SSE broadcaster for the standalone Pixel Agents server.
 *
 * Maintains a set of connected browser clients and broadcasts
 * extension-style messages to all of them.
 */

import type { ServerResponse } from 'http';

export interface Client {
  id: number;
  res: ServerResponse;
}

let nextClientId = 1;

export class StandaloneBroadcaster {
  private clients = new Map<number, Client>();

  /** Add a new SSE client. Returns the client ID. */
  addClient(res: ServerResponse): number {
    const id = nextClientId++;
    this.clients.set(id, { id, res });

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });

    res.on('close', () => {
      this.clients.delete(id);
    });

    return id;
  }

  /** Broadcast a message to all connected clients. */
  broadcast(msg: Record<string, unknown>): void {
    const data = JSON.stringify(msg);
    const payload = `data: ${data}\n\n`;
    for (const [, client] of this.clients) {
      try {
        client.res.write(payload);
      } catch {
        // Client disconnected; ignore
      }
    }
  }

  /** Send a message to a specific client. */
  sendTo(clientId: number, msg: Record<string, unknown>): void {
    const client = this.clients.get(clientId);
    if (!client) return;
    try {
      client.res.write(`data: ${JSON.stringify(msg)}\n\n`);
    } catch {
      // Client disconnected; ignore
    }
  }

  /** Number of connected clients. */
  get clientCount(): number {
    return this.clients.size;
  }
}
