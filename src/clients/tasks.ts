import { Injectable, Logger } from '@nestjs/common';
import { Peers } from './http';

export interface TaskSpec {
  title: string;
  assigneeId: string;
  dueOn: string;
  dueTime?: string | null;
  sourceUrn: string;
  sourceLabel: string;
  externalKey: string;
}

/**
 * Tasks, the home of every follow-up (CRM-029, CRM-031): the CRM makes, moves and removes the task and never
 * keeps a copy of its state. A call that fails leaves the follow-up kept by the CRM alone, and says so.
 */
@Injectable()
export class TasksClient {
  private readonly log = new Logger('TasksClient');

  constructor(private readonly peers: Peers) {}

  enabled = () => this.peers.on('tasks');

  /** Creates the task, or moves it when `existingId` is known. Returns the task id, null when Tasks is out. */
  async upsert(auth: string, spec: TaskSpec, existingId?: string | null): Promise<string | null> {
    if (!this.enabled()) return null;
    try {
      const fields = {
        title: spec.title,
        assigneeId: spec.assigneeId,
        dueOn: spec.dueOn,
        dueTime: spec.dueTime ?? null,
      };
      if (existingId) {
        await this.peers.call('tasks', auth, 'PATCH', `/api/tasks/${encodeURIComponent(existingId)}`, fields);
        return existingId;
      }
      const made = await this.peers.call<{ id: string }>('tasks', auth, 'POST', '/api/tasks', {
        ...fields,
        source: { app: 'crm', urn: spec.sourceUrn, label: spec.sourceLabel },
        externalKey: spec.externalKey,
      });
      return made.id;
    } catch (err) {
      this.log.warn(`task not written: ${(err as Error).message}`);
      return null;
    }
  }

  async remove(auth: string, taskId: string): Promise<void> {
    if (!this.enabled()) return;
    try {
      await this.peers.call('tasks', auth, 'DELETE', `/api/tasks/${encodeURIComponent(taskId)}`);
    } catch (err) {
      this.log.warn(`task not removed: ${(err as Error).message}`);
    }
  }
}
