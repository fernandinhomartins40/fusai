/**
 * Prepaid balance of OUR account at each AI provider, for the providers that expose it to the
 * API key. `null` = the provider has no such endpoint (the panel then estimates it from usage).
 */
export type ProviderBalance = { amount: number; currency: string };

type Json = Record<string, unknown>;
type Reader = (get: (path: string) => Promise<Json>) => Promise<ProviderBalance>;

const num = (value: unknown): number => {
  const n = typeof value === 'number' || (typeof value === 'string' && value) ? Number(value) : NaN;
  if (!Number.isFinite(n)) throw new Error('O provedor devolveu um saldo que não deu para ler');
  return n;
};
const obj = (value: unknown): Json => (value && typeof value === 'object' ? (value as Json) : {});

const moonshot =
  (currency: string): Reader =>
  async (get) => ({
    amount: num(obj((await get('/v1/users/me/balance')).data).available_balance),
    currency,
  });
const siliconflow =
  (currency: string): Reader =>
  async (get) => ({
    amount: num(obj((await get('/v1/user/info')).data).totalBalance),
    currency,
  });

const READERS: Record<string, Reader> = {
  'api.deepseek.com': async (get) => {
    const infos = (await get('/user/balance')).balance_infos;
    const list = (Array.isArray(infos) ? infos : []).map((i) => ({
      amount: num(obj(i).total_balance),
      currency: String(obj(i).currency ?? 'USD'),
    }));
    const best = list.find((b) => b.amount > 0) ?? list[0];
    if (!best) throw new Error('O provedor não informou o saldo');
    return best;
  },
  'api.moonshot.ai': moonshot('USD'),
  'api.moonshot.cn': moonshot('CNY'),
  'api.siliconflow.com': siliconflow('USD'),
  'api.siliconflow.cn': siliconflow('CNY'),
  'openrouter.ai': async (get) => {
    const data = obj((await get('/api/v1/credits')).data);
    return { amount: num(data.total_credits) - num(data.total_usage), currency: 'USD' };
  },
};

export async function providerBalance(
  baseUrl: string,
  apiKey: string,
  fetchFn: typeof fetch = fetch,
): Promise<ProviderBalance | null> {
  const { hostname, origin, protocol } = new URL(baseUrl);
  const read = READERS[hostname];
  if (!read || protocol !== 'https:') return null;
  return read(async (path) => {
    const res = await fetchFn(origin + path, {
      headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) throw new Error(`O provedor respondeu HTTP ${res.status} ao consultar o saldo`);
    return (await res.json()) as Json;
  });
}
