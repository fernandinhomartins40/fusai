import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Prisma, PrismaClient } from '@fusai/db';
import type { FastifyError, FastifyRequest } from 'fastify';
import {
  type FastifyPluginAsyncZod,
  hasZodFastifySchemaValidationErrors,
} from 'fastify-type-provider-zod';
import secureJson from 'secure-json-parse';
import { z } from 'zod';
import { audit } from '../../lib/audit';
import { panelAlertEmail } from '../../lib/email-templates';
import { HttpError, notFound } from '../../lib/errors';
import type { Mailer } from '../../lib/mailer';
import { adminRoutes } from '../admin/routes';
import { retentionRoutes } from '../privacy/routes';

const WINDOW_MS = 5 * 60_000;
const DAY_MS = 86_400_000;

const dateParam = z
  .string()
  .optional()
  .transform((v) => (v ? new Date(v) : undefined))
  .refine((d) => !d || !Number.isNaN(d.getTime()), 'Data inválida');
const periodQuery = z.object({ from: dateParam, to: dateParam });
const usersQuery = z.object({
  q: z.string().trim().optional(),
  status: z.string().optional(),
  page: z.coerce.number().int().min(1).catch(1),
  per_page: z.coerce
    .number()
    .int()
    .min(1)
    .catch(50)
    .transform((n) => Math.min(n, 200)),
});
const actionBody = z.object({
  action: z.enum(['block', 'unblock'], 'Ação não suportada neste app'),
  reason: z.string('Informe reason').trim().min(1, 'Informe reason').max(500),
  actor: z.string('Informe actor').trim().min(1, 'Informe actor').max(200),
});

type AdminOptions = Parameters<typeof adminRoutes>[1];

const PANEL_URL = 'https://painel.fuseagencia.com.br/fusai';
const notifyBody = z.object({ lines: z.array(z.string().trim().min(1).max(300)).min(1).max(20) });

/** Super admins and anonymized accounts are never listed, so they cannot be acted on either. */
const visible = { role: 'USER', deletedAt: null } satisfies Prisma.UserWhereInput;

const userSelect = {
  id: true,
  name: true,
  email: true,
  emailVerified: true,
  banned: true,
  createdAt: true,
  memberships: { take: 1, select: { org: { select: { name: true, phone: true } } } },
} satisfies Prisma.UserSelect;

type Row = Prisma.UserGetPayload<{ select: typeof userSelect }>;

const toUser = (u: Row) => ({
  id: u.id,
  name: u.name,
  email: u.email,
  phone: u.memberships[0]?.org.phone ?? null,
  plan: null,
  status: u.banned ? 'blocked' : 'active',
  created_at: u.createdAt.toISOString(),
});

/** The signature covers the RAW body. */
const rawBodies = new WeakMap<FastifyRequest, Buffer>();

function validSignature(req: FastifyRequest, key: string): boolean {
  if (req.body !== undefined && !rawBodies.has(req)) return false; // body nobody signed
  const ts = String(req.headers['x-fuse-timestamp'] ?? '');
  if (!/^\d{13}$/.test(ts) || Math.abs(Date.now() - Number(ts)) > WINDOW_MS) return false;
  const expected = Buffer.from(
    createHmac('sha256', key)
      .update(`${ts}\n${req.method}\n${req.url}\n`)
      .update(rawBodies.get(req) ?? '')
      .digest('hex'),
  );
  const received = Buffer.from(String(req.headers['x-fuse-signature'] ?? ''));
  return received.length === expected.length && timingSafeEqual(received, expected);
}

/**
 * Fuse Admin v1 connector, read by the Fuse Control panel. Every call is signed with
 * FUSE_ADMIN_KEY; without a key of 32+ characters the routes do not exist (404).
 * The whole super admin API is also served here (`…/internal/admin/*`): the owner runs fusai
 * from the Fuse Control panel. The signature replaces the super admin session.
 */
export const fuseAdminRoutes: FastifyPluginAsyncZod<{
  prisma: PrismaClient;
  key: string | undefined;
  mailer: Mailer;
  admin: Omit<AdminOptions, 'guards' | 'prisma'>;
}> = async (app, { prisma, key, mailer, admin }) => {
  if (!key || key.length < 32) return;

  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body, done) => {
    rawBodies.set(req, body as Buffer);
    try {
      const options = { protoAction: 'error', constructorAction: 'error' } as const;
      done(null, body.length ? secureJson.parse(body.toString(), options) : undefined);
    } catch {
      done(Object.assign(new Error('JSON inválido'), { statusCode: 400 }), undefined);
    }
  });
  app.setErrorHandler<FastifyError>((err, req, reply) => {
    if (err instanceof z.ZodError) {
      return reply.status(400).send({ error: err.issues[0]?.message ?? 'Dados inválidos' });
    }
    if (hasZodFastifySchemaValidationErrors(err)) {
      return reply.status(400).send({ error: err.validation[0]?.message ?? 'Dados inválidos' });
    }
    const status = err.statusCode && err.statusCode < 500 ? err.statusCode : 500;
    if (status >= 500) req.log.error(err);
    return reply.status(status).send({
      error: status >= 500 ? 'Erro interno' : err.message,
      ...(status < 500 && err.code ? { code: err.code } : {}),
    });
  });
  // Before the schema validation: an unsigned call learns nothing about the routes.
  app.addHook('preValidation', async (req) => {
    if (!validSignature(req, key)) {
      throw new HttpError(401, 'unauthorized', 'Assinatura inválida ou expirada');
    }
    // Who appears in the audit log and in manual balance adjustments.
    req.user = {
      id: 'fuse-control',
      name: 'Fuse Control',
      email: '',
      emailVerified: true,
      role: 'SUPER_ADMIN',
      impersonatedBy: null,
      twoFactorEnabled: true,
      mfaVerified: true,
    };
  });

  // Inherits the signature hook above, so the session guard is not needed.
  const signed = async () => {};
  await app.register(adminRoutes, {
    ...admin,
    prisma,
    guards: { requireUser: signed, requireSuperAdmin: signed },
  });
  await app.register(retentionRoutes, { prisma, guards: { requireSuperAdmin: signed } });

  async function findUser(id: string) {
    const user = await prisma.user.findFirst({ where: { id, ...visible }, select: userSelect });
    if (!user) throw notFound('Usuário não encontrado');
    return user;
  }

  /** Alert of the panel, by email, to the super admins only. */
  app.post('/notify', async (req) => {
    const { lines } = notifyBody.parse(req.body);
    const admins = await prisma.user.findMany({
      where: { role: 'SUPER_ADMIN', deletedAt: null, OR: [{ banned: false }, { banned: null }] },
      select: { email: true },
    });
    let sent = 0;
    for (const { email } of admins) {
      await mailer.send(panelAlertEmail(email, lines, PANEL_URL, admin.env.APP_URL)).then(
        () => sent++,
        (err) => req.log.error({ err }, 'panel alert email failed'),
      );
    }
    if (!sent) throw new HttpError(502, 'email_failed', 'Nenhum e-mail pôde ser enviado');
    return { sent };
  });

  app.get('/capabilities', async () => ({
    version: '1',
    app: 'fusai',
    features: ['health', 'metrics', 'users', 'actions'],
  }));

  app.get('/health', async () => {
    const ok = await prisma.$queryRaw`SELECT 1`.then(
      () => true,
      () => false,
    );
    return {
      ok,
      version: process.env.APP_VERSION ?? 'dev',
      checks: { db: ok ? 'ok' : 'fail' },
    };
  });

  app.get('/metrics/summary', async (req) => {
    const query = periodQuery.parse(req.query);
    const to = query.to ?? new Date();
    const from = query.from ?? new Date(to.getTime() - 30 * DAY_MS);
    // Active = customers (organizations) that used the API in the period.
    const active = async (days: number) =>
      (
        await prisma.usageLog.groupBy({
          by: ['orgId'],
          where: { createdAt: { gte: new Date(to.getTime() - days * DAY_MS), lte: to } },
        })
      ).length;
    const paid = {
      creditedAt: { gte: from, lte: to },
      status: { not: 'REFUNDED' },
    } satisfies Prisma.PaymentWhereInput;
    const [signups, activeDaily, activeMonthly, payers, revenue] = await Promise.all([
      prisma.user.count({ where: { role: 'USER', createdAt: { gte: from, lte: to } } }),
      active(1),
      active(30),
      prisma.payment.groupBy({ by: ['orgId'], where: paid }),
      prisma.payment.aggregate({ where: paid, _sum: { amountCents: true } }),
    ]);
    return {
      signups,
      active_daily: activeDaily,
      active_monthly: activeMonthly,
      paying: payers.length,
      revenue_cents: revenue._sum.amountCents ?? 0,
      currency: 'BRL',
    };
  });

  app.get('/users', async (req) => {
    const { q, status, page, per_page } = usersQuery.parse(req.query);
    if (status === 'pending') return { total: 0, page, users: [] };
    const contains = { contains: q, mode: 'insensitive' } as const;
    const where: Prisma.UserWhereInput = {
      ...visible,
      AND: [
        q ? { OR: [{ email: contains }, { name: contains }] } : {},
        status === 'blocked' ? { banned: true } : {},
        status === 'active' ? { OR: [{ banned: false }, { banned: null }] } : {},
      ],
    };
    const [total, rows] = await Promise.all([
      prisma.user.count({ where }),
      prisma.user.findMany({
        where,
        select: userSelect,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * per_page,
        take: per_page,
      }),
    ]);
    return { total, page, users: rows.map(toUser) };
  });

  app.get<{ Params: { id: string } }>('/users/:id', async (req) => {
    const user = await findUser(req.params.id);
    return {
      user: toUser(user),
      extra: {
        email_verified: user.emailVerified,
        organization: user.memberships[0]?.org.name ?? null,
      },
    };
  });

  app.post<{ Params: { id: string } }>('/users/:id/actions', async (req) => {
    const { action, reason, actor } = actionBody.parse(req.body);
    const { id } = await findUser(req.params.id);
    const metadata = { reason, via: 'fuse-control', actor };
    // Same effect as the ban/unban of the super admin panel (admin/users.ts).
    if (action === 'block') {
      const [, sessions] = await prisma.$transaction([
        prisma.user.update({
          where: { id },
          data: { banned: true, banReason: reason, banExpires: null },
        }),
        prisma.session.deleteMany({ where: { userId: id } }),
      ]);
      await audit(prisma, req, 'user.ban', id, { ...metadata, sessionsRevoked: sessions.count });
    } else {
      await prisma.user.update({
        where: { id },
        data: { banned: false, banReason: null, banExpires: null },
      });
      await audit(prisma, req, 'user.unban', id, metadata);
    }
    return { ok: true, user: toUser(await findUser(id)) };
  });
};
