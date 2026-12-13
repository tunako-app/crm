import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { OpenFgaClient } from '@openfga/sdk';
import type { AppId } from '@tunako/contracts';
import {
  buildEvent,
  Db,
  type EventType,
  Fga,
  Nats,
  subjectForType,
  TUNAKO_CONFIG,
  type TunakoConfig,
  TunakoModule,
  type Tuple,
} from '@tunako/nest';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import pg from 'pg';
import { CrmCards } from '../src/cards';
import { Clock } from '../src/clock';
import { INBOUND_DURABLE } from '../src/consumers';
import { CrmModule } from '../src/crm.module';

// Real PostgreSQL, NATS JetStream and OpenFGA (the platform stack). A test owns what it creates: a database, a
// stream and an OpenFGA store, thrown away at the end. Every other app (ID, Tasks, Drive, Mail, Sign, Chat),
// Invoicerr and the company register are small fakes in this file that answer the contracts' shapes.
const ADMIN_URL = process.env.TEST_ADMIN_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:5132/postgres';
const FGA_URL = process.env.TEST_OPENFGA_URL ?? 'http://127.0.0.1:5180';
const PLATFORM = [
  process.env.PLATFORM_DIR,
  join(__dirname, '../../platform'),
  join(__dirname, '../platform'),
].find((d): d is string => !!d && existsSync(join(d, 'stack/openfga/model.json')));
if (!PLATFORM)
  throw new Error('the platform checkout (stack/openfga/model.json) was not found: set PLATFORM_DIR');
const MODEL = JSON.parse(readFileSync(join(PLATFORM, 'stack/openfga/model.json'), 'utf8'), (_k, v) =>
  v === null ? undefined : v,
);

export const ALL_APPS: AppId[] = [
  'id',
  'home',
  'people',
  'drive',
  'mail',
  'chat',
  'notes',
  'tasks',
  'expenses',
  'crm',
  'sign',
  'vault',
  'devices',
];

export const waitFor = async (cond: () => Promise<boolean> | boolean, ms = 10_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('waitFor timed out');
};

export interface Reply<T = any> {
  status: number;
  body: T;
  headers: Headers;
}

export type Handler = (req: {
  method: string;
  path: string;
  query: URLSearchParams;
  body: any;
  headers: IncomingMessage['headers'];
}) => { status?: number; body?: unknown; raw?: Buffer; type?: string } | undefined;

/** One HTTP server that plays a neighbour: every call is recorded, the handler answers (404 by default). */
export class Fake {
  calls: Array<{ method: string; path: string; query: string; body: any; auth?: string }> = [];
  handler: Handler = () => undefined;
  offline = false;
  readonly server: Server;
  url = '';

  constructor() {
    this.server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      if (this.offline) return void req.socket.destroy();
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const raw = Buffer.concat(chunks);
      const u = new URL(req.url ?? '/', 'http://x');
      const type = req.headers['content-type'] ?? '';
      const body =
        type.includes('json') && raw.length
          ? JSON.parse(raw.toString())
          : raw.length
            ? { raw: raw.toString('latin1') }
            : undefined;
      this.calls.push({
        method: req.method ?? 'GET',
        path: u.pathname,
        query: u.search,
        body,
        auth: req.headers.authorization ?? (req.headers['x-api-key'] as string | undefined),
      });
      const r = this.handler({
        method: req.method ?? 'GET',
        path: u.pathname,
        query: u.searchParams,
        body,
        headers: req.headers,
      });
      res.statusCode = r?.status ?? 404;
      if (r?.raw) {
        res.setHeader('content-type', r.type ?? 'application/octet-stream');
        res.end(r.raw);
      } else if (r?.body !== undefined) {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(r.body));
      } else res.end();
    });
  }

  async listen(): Promise<void> {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  of(method: string, re: RegExp) {
    return this.calls.filter((c) => c.method === method && re.test(c.path));
  }

  reset() {
    this.calls = [];
    this.offline = false;
  }
}

/** The state the fakes share: what ID knows, what Drive made, what Tasks holds. */
export interface World {
  teams: Map<
    string,
    {
      id: string;
      name: string;
      members: Array<{ id: string; name: string }>;
      appRoles: Array<{ app: string; role: string }>;
    }
  >;
  users: Map<string, string>;
  tasks: Map<string, any>;
  folders: Map<string, { id: string; urn: string; name: string; parentId: string }>;
  shares: Array<{ folder: string; body: any }>;
  uploads: Array<{ folderId: string; name: string }>;
  mailContacts: Map<string, any>;
  threads: Array<{ id: string; address: string; subject: string; at: string }>;
  meetings: Array<{ id: string; address: string; title: string; at: string }>;
  signRequests: any[];
  channels: Set<string>;
}

export async function startCrm(opts: { apps?: AppId[] } = {}) {
  const id = randomBytes(4).toString('hex');
  const dbName = `crm_test_${id}`;
  const storeName = `crm-test-${id}`;
  process.env.CRM_JOBS = 'off';
  process.env.CRM_SECRET_KEY = 'test-secret';
  process.env.CRM_SERVICE_TOKEN = 'service-token';

  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${dbName}`);
  await admin.end();

  const fgaAdmin = new OpenFgaClient({ apiUrl: FGA_URL });
  const storeId = (await fgaAdmin.createStore({ name: storeName })).id;
  await new OpenFgaClient({ apiUrl: FGA_URL, storeId }).writeAuthorizationModel(MODEL);

  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };

  const world: World = {
    teams: new Map(),
    users: new Map(),
    tasks: new Map(),
    folders: new Map(),
    shares: [],
    uploads: [],
    mailContacts: new Map(),
    threads: [],
    meetings: [],
    signRequests: [],
    channels: new Set(['ventes']),
  };

  // ---- the neighbours: one fake server per app, mounted at its own APP_URL ----
  const fakes = {
    id: new Fake(),
    tasks: new Fake(),
    drive: new Fake(),
    mail: new Fake(),
    sign: new Fake(),
    chat: new Fake(),
    invoicerr: new Fake(),
    register: new Fake(),
  };
  for (const f of Object.values(fakes)) await f.listen();
  const org = 'acme';

  fakes.id.handler = ({ method, path, body }) => {
    if (path === '/jwks') return { status: 200, body: { keys: [jwk] } };
    let m: RegExpExecArray | null;
    if (path === '/api/teams')
      return {
        status: 200,
        body: [...world.teams.values()].map((t) => ({
          id: t.id,
          name: t.name,
          urn: `urn:tunako:${org}:id:team:${t.id}`,
        })),
      };
    if ((m = /^\/api\/teams\/([^/]+)\/members$/.exec(path)))
      return { status: 200, body: world.teams.get(m[1])?.members ?? [] };
    if ((m = /^\/api\/teams\/([^/]+)\/app-roles$/.exec(path))) {
      const t = world.teams.get(m[1]);
      if (!t) return { status: 404 };
      if (method === 'PUT') t.appRoles = body;
      return { status: 200, body: t.appRoles };
    }
    if ((m = /^\/api\/teams\/([^/]+)$/.exec(path))) {
      const t = world.teams.get(m[1]);
      return t ? { status: 200, body: { id: t.id, name: t.name } } : { status: 404 };
    }
    if ((m = /^\/api\/users\/([^/]+)$/.exec(path))) {
      const n = world.users.get(m[1]);
      return n ? { status: 200, body: { id: m[1], name: n } } : { status: 404 };
    }
    return undefined;
  };

  let taskSeq = 0;
  fakes.tasks.handler = ({ method, path, body }) => {
    let m: RegExpExecArray | null;
    if (method === 'POST' && path === '/api/tasks') {
      const existing = [...world.tasks.values()].find(
        (t) => t.externalKey === body.externalKey && t.source?.urn === body.source?.urn,
      );
      if (existing) return { status: 200, body: existing };
      const task = { id: `t${++taskSeq}`, ...body };
      world.tasks.set(task.id, task);
      return { status: 201, body: task };
    }
    if ((m = /^\/api\/tasks\/([^/]+)$/.exec(path))) {
      const t = world.tasks.get(m[1]);
      if (!t) return { status: 404 };
      if (method === 'PATCH') Object.assign(t, body);
      if (method === 'DELETE') {
        world.tasks.delete(m[1]);
        return { status: 204 };
      }
      return { status: 200, body: t };
    }
    return undefined;
  };

  let folderSeq = 0;
  fakes.drive.handler = ({ method, path, query, body }) => {
    let m: RegExpExecArray | null;
    if (path === '/api/spaces')
      return {
        status: 200,
        body: [{ id: 'space1', urn: `urn:tunako:${org}:drive:folder:space1`, spaceKind: 'company' }],
      };
    if (path === '/api/folders' && method === 'GET')
      return {
        status: 200,
        body: [...world.folders.values()].filter((f) => f.parentId === query.get('parentId')),
      };
    if (path === '/api/folders' && method === 'POST') {
      const fid = `fo${++folderSeq}`;
      const f = {
        id: fid,
        urn: `urn:tunako:${org}:drive:folder:${fid}`,
        name: body.name,
        parentId: body.parentId,
      };
      world.folders.set(fid, f);
      return { status: 201, body: f };
    }
    if ((m = /^\/api\/folders\/([^/]+)\/shares$/.exec(path)) && method === 'POST') {
      world.shares.push({ folder: m[1], body });
      return { status: 204 };
    }
    if (path === '/api/files/upload' && method === 'POST') {
      const raw = String(body?.raw ?? '');
      const name = /name="name"\r\n\r\n([^\r]*)/.exec(raw)?.[1] ?? 'file';
      const folderId = /name="folderId"\r\n\r\n([^\r]*)/.exec(raw)?.[1] ?? '';
      world.uploads.push({ folderId, name });
      const fid = `file${world.uploads.length}`;
      return { status: 201, body: { id: fid, urn: `urn:tunako:${org}:drive:file:${fid}`, name } };
    }
    return undefined;
  };

  let mailSeq = 0;
  fakes.mail.handler = ({ method, path, query, body }) => {
    let m: RegExpExecArray | null;
    if (method === 'POST' && path === '/api/contacts') {
      const key = body.source?.urn as string;
      const existing = [...world.mailContacts.values()].find((c) => c.source?.urn === key);
      const c = existing ?? { id: `mc${++mailSeq}` };
      Object.assign(c, body);
      world.mailContacts.set(c.id, c);
      return { status: existing ? 200 : 201, body: { id: c.id } };
    }
    if ((m = /^\/api\/contacts\/([^/]+)$/.exec(path)) && method === 'DELETE') {
      world.mailContacts.delete(m[1]);
      return { status: 204 };
    }
    if (path === '/api/mailboxes') return { status: 200, body: [{ id: 'box1' }] };
    if (/^\/api\/mailboxes\/[^/]+\/threads$/.exec(path)) {
      const a = query.get('participant');
      return {
        status: 200,
        body: {
          items: world.threads
            .filter((t) => t.address === a)
            .map((t) => ({
              id: t.id,
              urn: `urn:tunako:${org}:mail:mailthread:${t.id}`,
              subject: t.subject,
              snippet: 'Bonjour',
              lastMessageAt: t.at,
              from: [{ address: t.address }],
            })),
          nextCursor: null,
        },
      };
    }
    if (path === '/api/events')
      return {
        status: 200,
        body: world.meetings
          .filter((e) => e.address === query.get('attendee'))
          .map((e) => ({
            id: e.id,
            urn: `urn:tunako:${org}:mail:event:${e.id}`,
            title: e.title,
            start: e.at,
            kind: 'event',
          })),
      };
    return undefined;
  };

  fakes.sign.handler = ({ method, path, body }) => {
    if (method === 'POST' && path === '/api/requests') {
      const rid = `sr${world.signRequests.length + 1}`;
      world.signRequests.push({ id: rid, ...body });
      return { status: 201, body: { id: rid, urn: `urn:tunako:${org}:sign:signrequest:${rid}` } };
    }
    return undefined;
  };

  fakes.chat.handler = ({ path }) => {
    const m = /^\/api\/channels\/([^/]+)$/.exec(path);
    return m && world.channels.has(m[1]) ? { status: 200, body: { id: m[1] } } : undefined;
  };

  const drive = fakes.drive;
  process.env.APP_URL_ID = fakes.id.url;
  process.env.APP_URL_TASKS = fakes.tasks.url;
  process.env.APP_URL_DRIVE = drive.url;
  process.env.APP_URL_MAIL = fakes.mail.url;
  process.env.APP_URL_SIGN = fakes.sign.url;
  process.env.APP_URL_CHAT = fakes.chat.url;

  const module = await Test.createTestingModule({
    imports: [
      TunakoModule.forRoot({
        app: 'crm',
        migrationsDir: join(__dirname, '..', 'migrations'),
        cards: CrmCards,
        config: {
          databaseUrl: ADMIN_URL.replace(/\/postgres$/, `/${dbName}`),
          natsStream: `TEST_${id}`,
          natsSubjectPrefix: `tunakotest${id}`,
          openfgaUrl: FGA_URL,
          openfgaStoreName: storeName,
          oidcJwksUrl: `${fakes.id.url}/jwks`,
          oidcIssuer: fakes.id.url,
          relay: false,
          enabledApps: opts.apps ?? ALL_APPS,
        },
      }),
      CrmModule,
    ],
  }).compile();
  const app: INestApplication = module.createNestApplication();
  app.setGlobalPrefix('api', { exclude: ['config.json'] });
  await app.listen(0, '127.0.0.1');
  const url = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;

  const cfg = app.get<TunakoConfig>(TUNAKO_CONFIG);
  const db = app.get(Db);
  const nats = app.get(Nats);
  const fga = app.get(Fga);
  const clock = app.get(Clock);

  const token = (userId: string, claims: Record<string, unknown> = {}) =>
    new SignJWT({ name: userId, org: cfg.org, ...claims })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setIssuer(cfg.oidcIssuer)
      .setAudience(cfg.oidcResource)
      .setSubject(userId)
      .setExpirationTime('10m')
      .sign(privateKey);

  async function call(
    user: string | null,
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<Reply> {
    const h: Record<string, string> = { ...headers };
    if (user) h.Authorization = `Bearer ${await token(user)}`;
    let payload: string | FormData | undefined;
    if (body instanceof FormData) payload = body;
    else if (typeof body === 'string') payload = body;
    else if (body !== undefined) {
      h['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const res = await fetch(`${url}${path}`, { method, headers: h, body: payload });
    const text = await res.text();
    const isJson = (res.headers.get('content-type') ?? '').includes('json');
    return { status: res.status, body: isJson && text ? JSON.parse(text) : text, headers: res.headers };
  }

  const orgObject = `organization:${cfg.org}`;
  const t = {
    app,
    url,
    cfg,
    db,
    nats,
    fga,
    clock,
    token,
    call,
    world,
    fakes,
    get: (user: string | null, path: string) => call(user, 'GET', path),
    post: (user: string | null, path: string, body?: unknown) => call(user, 'POST', path, body ?? {}),
    patch: (user: string | null, path: string, body: unknown) => call(user, 'PATCH', path, body),
    put: (user: string | null, path: string, body: unknown) => call(user, 'PUT', path, body),
    del: (user: string | null, path: string) => call(user, 'DELETE', path),
    grant: (tuples: Tuple[]) => fga.write(tuples),
    /** Members of the organization, plus admins, as the shared stack would have them. */
    async seedOrg(members: string[], roles: { admin?: string[] } = {}) {
      const tuples: Tuple[] = members.map((u) => ({
        user: `user:${u}`,
        relation: 'member',
        object: orgObject,
      }));
      for (const [role, users] of Object.entries(roles))
        for (const u of users ?? []) tuples.push({ user: `user:${u}`, relation: role, object: orgObject });
      await fga.write(tuples);
      for (const u of members) world.users.set(u, u[0].toUpperCase() + u.slice(1));
      for (const u of members)
        await db.query('INSERT INTO profiles (user_id, name) VALUES ($1, $2) ON CONFLICT DO NOTHING', [
          u,
          u[0].toUpperCase() + u.slice(1),
        ]);
    },
    /** An ID group with members, given a CRM role through the admin endpoint (as root, an org admin). */
    async team(
      teamId: string,
      role: 'admin' | 'manager' | 'sales' | 'reader' | 'none',
      members: string[],
      visibility: 'team' | 'organization' = 'team',
    ) {
      world.teams.set(teamId, {
        id: teamId,
        name: `Equipe ${teamId}`,
        members: members.map((m) => ({ id: m, name: m })),
        appRoles: [],
      });
      await fga.write(
        members.map((m) => ({ user: `user:${m}`, relation: 'member', object: `team:${teamId}` })),
      );
      const r = await call('root', 'PUT', `/api/admin/teams/${teamId}`, {
        role,
        accountVisibility: visibility,
      });
      if (r.status !== 200) throw new Error(`team ${teamId}: ${r.status} ${JSON.stringify(r.body)}`);
    },
    /** The events this app stored in its outbox, oldest first. */
    async outbox(
      type?: string,
    ): Promise<Array<{ type: string; subject: string; data: any; actor: string; id: string }>> {
      const { rows } = await db.query<{ envelope: any }>('SELECT envelope FROM outbox ORDER BY seq');
      return rows
        .map((r) => ({
          type: r.envelope.type,
          subject: r.envelope.subject,
          data: r.envelope.data,
          actor: r.envelope.tunakoactor,
          id: r.envelope.id,
        }))
        .filter((e) => !type || e.type === type);
    },
    /** What another app publishes: straight into the stream, where the consumer reads it. */
    async publish(type: EventType, subject: string, data: unknown, actor = 'system') {
      const event = buildEvent({
        org: cfg.org,
        app: type.split('.')[2],
        type,
        subject,
        actor,
        data: data as never,
      });
      const { js } = await nats.ready();
      await js.publish(subjectForType(type, cfg.natsSubjectPrefix), JSON.stringify(event), {
        msgID: event.id,
      });
      return event;
    },
    async drained() {
      const { jsm } = await nats.ready();
      const last = (await jsm.streams.info(cfg.natsStream)).state.last_seq;
      await waitFor(async () => {
        const i = await jsm.consumers.info(cfg.natsStream, INBOUND_DURABLE);
        return i.num_pending === 0 && i.num_ack_pending === 0 && i.delivered.stream_seq >= last;
      });
    },
    async stop() {
      await app.close();
      for (const f of Object.values(fakes)) await new Promise((r) => f.server.close(r));
      await new OpenFgaClient({ apiUrl: FGA_URL, storeId }).deleteStore();
      const a = new pg.Client({ connectionString: ADMIN_URL });
      await a.connect();
      await a.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await a.end();
    },
  };
  await t.seedOrg(['root'], { admin: ['root'] });
  return t;
}

export type TestCrm = Awaited<ReturnType<typeof startCrm>>;

/** A few things every spec needs: a sales team and its people, ready. */
export async function salesTeam(t: TestCrm) {
  await t.seedOrg(['alice', 'bob', 'carla', 'dan']);
  await t.team('sales', 'sales', ['alice', 'bob', 'carla']);
  await t.team('mgr', 'manager', ['carla']);
  await t.team('atelier', 'sales', ['dan']);
}

export const sirenOf = (n: number): string => {
  // A valid SIREN: eight digits and the Luhn check digit.
  const base = String(10_000_000 + n).slice(-8);
  for (let d = 0; d < 10; d++) {
    const s = `${base}${d}`;
    let sum = 0;
    for (let i = 0; i < 9; i++) {
      let x = Number(s[8 - i]);
      if (i % 2 === 1) {
        x *= 2;
        if (x > 9) x -= 9;
      }
      sum += x;
    }
    if (sum % 10 === 0) return s;
  }
  throw new Error('unreachable');
};
