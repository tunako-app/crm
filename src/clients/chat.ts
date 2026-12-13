import { Injectable } from '@nestjs/common';
import { idOfUrn } from '../urns';
import { Peers } from './http';

/** Chat: only a check that the channel the admin chose exists (the announcement itself is Chat's, on our event). */
@Injectable()
export class ChatClient {
  constructor(private readonly peers: Peers) {}

  enabled = () => this.peers.on('chat');

  async channelExists(auth: string, urn: string): Promise<boolean> {
    if (!this.enabled()) return true;
    try {
      await this.peers.call('chat', auth, 'GET', `/api/channels/${encodeURIComponent(idOfUrn(urn))}`);
      return true;
    } catch {
      return false;
    }
  }
}
