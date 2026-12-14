import { Injectable } from '@nestjs/common';
import { Peers } from './http';

export interface SignDraft {
  id: string;
  urn: string;
}

/** Sign: a draft signature request with the frozen quote PDF, the opportunity's contacts as signers (CRM-051). */
@Injectable()
export class SignClient {
  constructor(private readonly peers: Peers) {}

  enabled = () => this.peers.on('sign');

  createRequest(
    auth: string,
    body: {
      fileUrn: string;
      title: string;
      originUrn: string;
      originLabel: string;
      amount?: { amount: number; currency: string };
      signers: Array<{ name: string; email?: string; role: 'signer'; step: number; sourceUrn: string }>;
      idempotencyKey: string;
    },
  ): Promise<SignDraft> {
    return this.peers.call<SignDraft>('sign', auth, 'POST', '/api/requests', {
      ...body,
      defaultSignaturePlacement: true,
    });
  }
}
