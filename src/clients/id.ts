import { Injectable, Logger } from '@nestjs/common';
import { Peers } from './http';

export interface IdTeam {
  id: string;
  name: string;
}
export interface IdMember {
  userId: string;
  name: string;
}

/** ID: the groups and their members (read with the admin's token), the display names, and a group's app roles. */
@Injectable()
export class IdClient {
  private readonly log = new Logger('IdClient');

  constructor(private readonly peers: Peers) {}

  teams = (auth: string) => this.peers.call<IdTeam[]>('id', auth, 'GET', '/api/teams');

  team = (auth: string, id: string) =>
    this.peers.call<IdTeam>('id', auth, 'GET', `/api/teams/${encodeURIComponent(id)}`);

  async members(auth: string, teamId: string): Promise<IdMember[]> {
    const rows = await this.peers.call<Array<{ userId?: string; id?: string; name: string }>>(
      'id',
      auth,
      'GET',
      `/api/teams/${encodeURIComponent(teamId)}/members`,
    );
    return rows.map((r) => ({ userId: (r.userId ?? r.id) as string, name: r.name }));
  }

  async setAppRole(auth: string, teamId: string, role: string): Promise<void> {
    try {
      const current = await this.peers.call<Array<{ app: string; role: string }>>(
        'id',
        auth,
        'GET',
        `/api/teams/${encodeURIComponent(teamId)}/app-roles`,
      );
      const rest = (Array.isArray(current) ? current : []).filter((r) => r.app !== 'crm');
      await this.peers.call('id', auth, 'PUT', `/api/teams/${encodeURIComponent(teamId)}/app-roles`, [
        ...rest,
        ...(role === 'none' ? [] : [{ app: 'crm', role }]),
      ]);
    } catch (err) {
      this.log.warn(`app role not written in ID: ${(err as Error).message}`);
    }
  }

  async userName(auth: string, userId: string): Promise<string | null> {
    try {
      const u = await this.peers.call<{ name: string }>(
        'id',
        auth,
        'GET',
        `/api/users/${encodeURIComponent(userId)}`,
      );
      return u.name;
    } catch {
      return null;
    }
  }
}
