import { describe, expect, it } from 'vitest';
import { providerBalance } from './provider-balance';

const reply = (body: unknown, status = 200) => {
  const urls: string[] = [];
  const fn = (async (url: string) => {
    urls.push(url);
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  return { fn, urls };
};

describe('provider balance', () => {
  it('reads DeepSeek, preferring the currency that has credit', async () => {
    const { fn, urls } = reply({
      balance_infos: [
        { currency: 'CNY', total_balance: '0.00' },
        { currency: 'USD', total_balance: '12.50' },
      ],
    });
    expect(await providerBalance('https://api.deepseek.com/v1', 'k', fn)).toEqual({
      amount: 12.5,
      currency: 'USD',
    });
    expect(urls).toEqual(['https://api.deepseek.com/user/balance']);
  });

  it('reads Moonshot and OpenRouter', async () => {
    const kimi = reply({ data: { available_balance: 4.2 } });
    expect(await providerBalance('https://api.moonshot.ai/v1', 'k', kimi.fn)).toMatchObject({
      amount: 4.2,
    });
    const or = reply({ data: { total_credits: 10, total_usage: 7.5 } });
    expect(await providerBalance('https://openrouter.ai/api/v1', 'k', or.fn)).toMatchObject({
      amount: 2.5,
    });
  });

  it('never calls an unknown or insecure host, and fails on errors and garbage', async () => {
    const none = reply({});
    expect(await providerBalance('https://api.z.ai/api/paas/v4', 'k', none.fn)).toBeNull();
    expect(await providerBalance('http://api.deepseek.com/v1', 'k', none.fn)).toBeNull();
    expect(none.urls).toEqual([]);
    await expect(providerBalance('https://api.moonshot.ai/v1', 'k', none.fn)).rejects.toThrow();
    const denied = reply({}, 401);
    await expect(providerBalance('https://openrouter.ai/api/v1', 'k', denied.fn)).rejects.toThrow(
      '401',
    );
  });
});
