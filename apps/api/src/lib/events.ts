import { EventEmitter } from 'node:events';
import pg from 'pg';
import type { JobEvent } from '@toonforge/shared';

/** Fans out Postgres job_events notifications to SSE subscribers, filtered by workspace. */
export class JobEventBus {
  private emitter = new EventEmitter().setMaxListeners(0);
  private client?: pg.Client;

  async start(url: string): Promise<void> {
    this.client = new pg.Client({ connectionString: url });
    await this.client.connect();
    this.client.on('notification', (msg) => {
      if (!msg.payload) return;
      const event = JSON.parse(msg.payload) as JobEvent;
      this.emitter.emit(event.workspace_id, event);
    });
    await this.client.query('LISTEN job_events');
  }

  subscribe(workspaceId: string, fn: (e: JobEvent) => void): () => void {
    this.emitter.on(workspaceId, fn);
    return () => this.emitter.off(workspaceId, fn);
  }

  /** For tests and in-process publishers. */
  publish(e: JobEvent): void {
    this.emitter.emit(e.workspace_id, e);
  }

  async stop(): Promise<void> {
    await this.client?.end();
  }
}
