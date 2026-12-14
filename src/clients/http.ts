import { Inject, Injectable, Logger } from '@nestjs/common';
import type { AppId } from '@tunako/contracts';
import { Apps, TUNAKO_CONFIG, type TunakoConfig } from '@tunako/nest';

/** Another app (or Invoicerr) refused or did not answer. The status is the app's own, or 503 when it was not reached. */
export class PeerError extends Error {
  constructor(
    readonly app: string,
    readonly status: number,
    message: string,
    readonly body?: unknown,
  ) {
    super(message);
  }
}

/**
 * The small door every client of another app goes through: `fetch` with the token of the person who acts (their
 * own `Authorization` header, so the other app's rules decide), or the CRM's service account for background work
 * (`CRM_SERVICE_TOKEN`). A person's right is never widened by the CRM.
 */
@Injectable()
export class Peers {
  private readonly log = new Logger('Peers');

  constructor(
    @Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig,
    private readonly apps: Apps,
  ) {}

  /** Is the app enabled in this organization? Everything that reaches it is skipped when it is not. */
  on = (app: AppId): boolean => this.apps.isEnabled(app);

  get serviceAuth(): string | null {
    return process.env.CRM_SERVICE_TOKEN ? `Bearer ${process.env.CRM_SERVICE_TOKEN}` : null;
  }

  /** A multipart upload (a file for Drive); the answer is read like any other call. */
  async upload<T = unknown>(app: AppId, auth: string, path: string, form: FormData): Promise<T> {
    return this.call<T>(app, auth, 'POST', path, form, 60_000);
  }

  async call<T = unknown>(
    app: AppId,
    auth: string,
    method: string,
    path: string,
    body?: unknown,
    timeoutMs = 8000,
  ): Promise<T> {
    const isForm = body instanceof FormData;
    const base = this.cfg.appUrls[app].replace(/\/$/, '');
    let res: Response;
    try {
      res = await fetch(`${base}${path}`, {
        method,
        headers: {
          Authorization: auth,
          ...(body === undefined || isForm ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : isForm ? body : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      this.log.warn(`${app} is not reachable: ${(err as Error).message}`);
      throw new PeerError(app, 503, `${app} is not reachable`);
    }
    const text = await res.text();
    const parsed = text ? safeJson(text) : null;
    if (!res.ok)
      throw new PeerError(app, res.status, `${app} answered ${res.status} on ${method} ${path}`, parsed);
    return parsed as T;
  }
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
