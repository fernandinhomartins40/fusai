import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createFundedOrg, createTestApp, createUserSession, resetDb } from '../../../test/helpers';

const KEY = 'k'.repeat(64);

describe('Fuse Admin connector', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;

  beforeAll(async () => {
    ctx = await createTestApp({ env: { FUSE_ADMIN_KEY: KEY } });
  });
  afterAll(async () => {
    await ctx.app.close();
  });
  beforeEach(async () => {
    await resetDb();
  });

  function call(
    method: 'GET' | 'POST' | 'PATCH' | 'PUT',
    route: string,
    opts: { body?: object; ts?: number; key?: string } = {},
  ) {
    const url = `/fuse-admin/v1${route}`;
    const ts = opts.ts ?? Date.now();
    const payload = opts.body ? JSON.stringify(opts.body) : undefined;
    const signature = createHmac('sha256', opts.key ?? KEY)
      .update(`${ts}\n${method}\n${url}\n${payload ?? ''}`)
      .digest('hex');
    return ctx.app.inject({
      method,
      url,
      payload,
      headers: {
        'x-fuse-timestamp': String(ts),
        'x-fuse-signature': signature,
        ...(payload ? { 'content-type': 'application/json' } : {}),
      },
    });
  }

  it('does not exist without a key', async () => {
    const other = await createTestApp();
    const res = await other.app.inject({ url: '/fuse-admin/v1/health' });
    await other.app.close();
    expect(res.statusCode).toBe(404);
  });

  it('accepts a valid signature and refuses a wrong, expired or missing one', async () => {
    expect((await call('GET', '/health?a=1')).json()).toMatchObject({ ok: true });
    expect((await call('GET', '/health', { key: 'x'.repeat(64) })).statusCode).toBe(401);
    expect((await call('GET', '/health', { ts: Date.now() - 301_000 })).statusCode).toBe(401);
    expect((await ctx.app.inject({ url: '/fuse-admin/v1/users' })).statusCode).toBe(401);
  });

  it('lists customers only, without sensitive fields', async () => {
    await createUserSession(ctx.app, 'admin@example.com', 'SUPER_ADMIN');
    await createUserSession(ctx.app, 'dono@example.com');
    const res = await call('GET', '/users?per_page=9999');
    expect(res.json()).toMatchObject({ total: 1, page: 1 });
    const [user] = res.json().users;
    expect(Object.keys(user).sort()).toEqual([
      'created_at',
      'email',
      'id',
      'name',
      'phone',
      'plan',
      'status',
    ]);
    expect(user).toMatchObject({ email: 'dono@example.com', status: 'active' });
    expect((await call('GET', '/users?status=active&q=DONO')).json().total).toBe(1);
    expect((await call('GET', '/metrics/summary')).json()).toEqual({
      signups: 1,
      active_daily: 0,
      active_monthly: 0,
      paying: 0,
      revenue_cents: 0,
      currency: 'BRL',
    });
    expect((await call('GET', '/metrics/summary?from=ontem')).statusCode).toBe(400);
  });

  it('serves the super admin API to the panel, signed calls only', async () => {
    const body = {
      slug: 'nova',
      name: 'IA Nova',
      baseUrl: 'https://ia.example.com/v1',
      apiKey: 'sk-segredo-1234567890',
      status: 'ACTIVE',
    };
    const path = '/internal/admin/providers';
    const unsigned = await ctx.app.inject({
      method: 'POST',
      url: `/fuse-admin/v1${path}`,
      payload: body,
    });
    expect(unsigned.statusCode).toBe(401);
    expect((await call('POST', path, { body, key: 'x'.repeat(64) })).statusCode).toBe(401);
    expect(await ctx.prisma.provider.count()).toBe(0);

    const created = await call('POST', path, { body });
    expect(created.statusCode).toBe(201);
    expect(created.body).not.toContain('sk-segredo-1234567890');
    const { id } = created.json();
    expect(
      (await call('PATCH', `${path}/${id}`, { body: { status: 'DISABLED' } })).json(),
    ).toMatchObject({
      status: 'DISABLED',
    });
    expect((await call('POST', path, { body: { slug: 'X' } })).json().error).toEqual(
      expect.any(String),
    );
    expect(
      await ctx.prisma.auditLog.findFirst({ where: { action: 'provider.create' } }),
    ).toMatchObject({
      actorId: 'fuse-control',
    });

    // The session-guarded routes did not change.
    expect((await ctx.app.inject({ url: path })).statusCode).toBe(401);
  });

  it('reads and changes the retention of usage records', async () => {
    const path = '/internal/admin/privacy/retention';
    expect((await call('PUT', path, { body: { days: 30 } })).statusCode).toBe(400);
    expect((await call('PUT', path, { body: { days: 365 } })).json()).toEqual({ days: 365 });
    expect((await call('GET', path)).json()).toEqual({ days: 365 });
    expect((await ctx.app.inject({ url: `/fuse-admin/v1${path}` })).statusCode).toBe(401);
  });

  it('emails panel alerts to super admins only', async () => {
    await createUserSession(ctx.app, 'admin@example.com', 'SUPER_ADMIN');
    await createUserSession(ctx.app, 'dono@example.com');
    ctx.mailer.sent.length = 0;
    const res = await call('POST', '/notify', { body: { lines: ['crédito <b>acabou</b>'] } });
    expect(res.json()).toEqual({ sent: 1 });
    expect(ctx.mailer.sent.map((m) => m.to)).toEqual(['admin@example.com']);
    expect(ctx.mailer.sent[0]?.html).not.toContain('<b>acabou');
    expect((await call('POST', '/notify', { body: { lines: [] } })).statusCode).toBe(400);
  });

  it('reports the spend of each provider; unsupported balance is null', async () => {
    const { id } = await ctx.prisma.provider.create({
      data: { slug: 'nova', name: 'IA Nova', baseUrl: 'https://ia.example.com/v1', apiKeyEnc: '' },
    });
    const { org } = await createFundedOrg();
    const log = (requestId: string, days: number) =>
      ctx.prisma.usageLog.create({
        data: {
          requestId,
          orgId: org.id,
          projectId: 'p',
          modelId: 'm',
          providerId: id,
          status: 'SUCCESS',
          costUsdMicros: 2_000_000n,
          createdAt: new Date(Date.now() - days * 86_400_000),
        },
      });
    await log('a', 1);
    await log('b', 5);
    const since = Date.now() - 2 * 86_400_000;
    const res = await call('GET', `/internal/admin/providers/credits?since=${id}:${since}`);
    expect(res.json().providers).toEqual([
      expect.objectContaining({
        id,
        balance: null,
        balanceError: null,
        spentUsd: { d3: 2, d7: 4, d30: 4, since: 2 },
      }),
    ]);
    expect((await call('GET', '/internal/admin/providers/credits?since=x')).statusCode).toBe(400);
  });

  it('blocks and unblocks a customer, never a super admin', async () => {
    await createUserSession(ctx.app, 'admin@example.com', 'SUPER_ADMIN');
    await createUserSession(ctx.app, 'dono@example.com');
    const idOf = async (email: string) =>
      (await ctx.prisma.user.findUniqueOrThrow({ where: { email } })).id;
    const owner = await idOf('dono@example.com');
    const act = (id: string, body: object) =>
      call('POST', `/users/${id}/actions`, { body: { actor: 'fuse', reason: 'teste', ...body } });

    const res = await act(owner, { action: 'block' });
    expect(res.json()).toMatchObject({ ok: true, user: { status: 'blocked' } });
    expect(await ctx.prisma.session.count({ where: { userId: owner } })).toBe(0);
    expect(await ctx.prisma.auditLog.findFirst({ where: { action: 'user.ban' } })).toMatchObject({
      target: owner,
      metadata: { via: 'fuse-control', actor: 'fuse', reason: 'teste' },
    });
    expect((await act(owner, { action: 'unblock' })).json().user.status).toBe('active');

    expect((await act(owner, { action: 'approve' })).statusCode).toBe(400);
    expect((await act(owner, { action: 'block', reason: '' })).statusCode).toBe(400);
    const admin = await idOf('admin@example.com');
    expect((await act(admin, { action: 'block' })).statusCode).toBe(404);
  });
});
