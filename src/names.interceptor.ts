import { type CallHandler, type ExecutionContext, Injectable, type NestInterceptor } from '@nestjs/common';
import type { AuthUser } from '@tunako/nest';
import type { Observable } from 'rxjs';
import { Names } from './names';

/**
 * Remembers the name of every person who uses the CRM the first time the CRM sees them, so that owners and authors
 * show as names. People's and ID's events fill the same table for people who never open the CRM.
 */
@Injectable()
export class NamesInterceptor implements NestInterceptor {
  private readonly seen = new Set<string>();

  constructor(private readonly names: Names) {}

  async intercept(ctx: ExecutionContext, next: CallHandler): Promise<Observable<unknown>> {
    const user = ctx.switchToHttp().getRequest<{ user?: AuthUser }>().user;
    if (user && !this.seen.has(user.id)) {
      this.seen.add(user.id);
      await this.names.ensure(user.id, user.name).catch(() => this.seen.delete(user.id));
    }
    return next.handle();
  }
}
