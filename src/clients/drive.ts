import { Injectable, Logger } from '@nestjs/common';
import { Peers } from './http';

export interface Folder {
  id: string;
  urn: string;
}

/**
 * Drive: the folder `Clients / <account>` and a sub folder per opportunity (CRM-040). Folders are made with the
 * CRM's service account (a salesperson may not write in the company space) and shared with the owning team, so
 * Drive's own rights decide who sees a file. No service token, no Drive or a failure: the record has no folder.
 */
@Injectable()
export class DriveClient {
  private readonly log = new Logger('DriveClient');

  constructor(private readonly peers: Peers) {}

  enabled = () => this.peers.on('drive') && this.peers.serviceAuth !== null;

  private async child(auth: string, parentId: string, name: string): Promise<Folder> {
    const list = await this.peers.call<Array<Folder & { name: string }>>(
      'drive',
      auth,
      'GET',
      `/api/folders?parentId=${encodeURIComponent(parentId)}`,
    );
    return (
      list.find((f) => f.name === name) ??
      (await this.peers.call<Folder>('drive', auth, 'POST', '/api/folders', { name, parentId }))
    );
  }

  /** `Clients / <name>`, made when missing, shared as editor with the owning team. */
  async accountFolder(name: string, teamId: string): Promise<Folder | null> {
    const auth = this.peers.serviceAuth;
    if (!this.enabled() || !auth) return null;
    try {
      const spaces = await this.peers.call<Array<{ id: string; spaceKind?: string }>>(
        'drive',
        auth,
        'GET',
        '/api/spaces',
      );
      const space = spaces.find((s) => s.spaceKind === 'company') ?? spaces[0];
      if (!space) return null;
      const clients = await this.child(auth, space.id, 'Clients');
      const folder = await this.child(auth, clients.id, name);
      await this.share(folder.id, { teamId, role: 'editor' });
      return folder;
    } catch (err) {
      this.log.warn(`account folder not made: ${(err as Error).message}`);
      return null;
    }
  }

  async subFolder(parentId: string, name: string): Promise<Folder | null> {
    const auth = this.peers.serviceAuth;
    if (!this.enabled() || !auth) return null;
    try {
      return await this.child(auth, parentId, name);
    } catch (err) {
      this.log.warn(`sub folder not made: ${(err as Error).message}`);
      return null;
    }
  }

  /** Puts a file in a folder with the caller's own token (the folder's editors are the owning team). */
  async upload(
    auth: string,
    folderId: string,
    name: string,
    mime: string,
    bytes: Buffer,
  ): Promise<{ id: string; urn: string }> {
    const form = new FormData();
    form.set('file', new Blob([new Uint8Array(bytes)], { type: mime }), name);
    form.set('name', name);
    form.set('folderId', folderId);
    return this.peers.upload('drive', auth, '/api/files/upload', form);
  }

  async share(
    folderId: string,
    to: { teamId: string; role: string } | { userId: string; role: string },
  ): Promise<void> {
    const auth = this.peers.serviceAuth;
    if (!this.enabled() || !auth) return;
    try {
      await this.peers.call('drive', auth, 'POST', `/api/folders/${encodeURIComponent(folderId)}/shares`, to);
    } catch (err) {
      this.log.warn(`folder not shared: ${(err as Error).message}`);
    }
  }
}
