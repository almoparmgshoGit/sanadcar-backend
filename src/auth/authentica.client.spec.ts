import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthenticaClient, AuthenticaError, toE164 } from './authentica.client.js';

const KEY = 'test-key-0123456789';

function mockFetch(status: number, body: unknown) {
  const fn = vi.fn(async (_url: string, _init: RequestInit) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }));
  vi.stubGlobal('fetch', fn);
  return fn;
}

describe('AuthenticaClient', () => {
  const client = new AuthenticaClient();
  afterEach(() => vi.unstubAllGlobals());

  it('sends an SMS OTP to the E.164 number with the key in X-Authorization only', async () => {
    const fetch = mockFetch(200, { success: true, data: null, message: 'OTP send successfully' });
    await client.send({ apiKey: KEY, templateId: 31 }, toE164('512345678'));

    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe('https://api.authentica.sa/api/v2/send-otp');
    expect(init.method).toBe('POST');
    expect(init.redirect).toBe('manual');
    expect((init.headers as Record<string, string>)['X-Authorization']).toBe(KEY);
    expect(JSON.parse(init.body as string)).toEqual({ method: 'sms', phone: '+966512345678', template_id: 31 });
  });

  it('omits template_id when none is set', async () => {
    const fetch = mockFetch(200, { success: true });
    await client.send({ apiKey: KEY, templateId: null }, '+966512345678');
    expect(JSON.parse(fetch.mock.calls[0][1].body as string)).toEqual({ method: 'sms', phone: '+966512345678' });
  });

  it('throws on a refused send, without leaking the phone or key', async () => {
    mockFetch(401, { errors: [{ message: 'Unauthorized' }] });
    const error = await client.send({ apiKey: KEY, templateId: null }, '+966512345678').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AuthenticaError);
    expect((error as AuthenticaError).status).toBe(401);
    expect((error as Error).message).not.toContain('512345678');
    expect((error as Error).message).not.toContain(KEY);
  });

  it('treats success:false as a failed send even with HTTP 200', async () => {
    mockFetch(200, { success: false, message: 'Insufficient balance' });
    await expect(client.send({ apiKey: KEY, templateId: null }, '+966512345678')).rejects.toBeInstanceOf(AuthenticaError);
  });

  it('verifies: true for the right code, false for 422 or status:false', async () => {
    mockFetch(200, { status: true, message: 'OTP verified successfully' });
    await expect(client.verify(KEY, '+966512345678', '1234')).resolves.toBe(true);

    mockFetch(422, { message: 'The otp is invalid' });
    await expect(client.verify(KEY, '+966512345678', '0000')).resolves.toBe(false);

    mockFetch(200, { status: false, message: 'Invalid OTP' });
    await expect(client.verify(KEY, '+966512345678', '0000')).resolves.toBe(false);
  });

  it('throws (not "wrong code") when the provider fails to verify', async () => {
    mockFetch(500, 'Server Error');
    await expect(client.verify(KEY, '+966512345678', '1234')).rejects.toBeInstanceOf(AuthenticaError);
  });

  it('reads the balance with a GET and no body', async () => {
    const fetch = mockFetch(200, { success: true, data: { balance: 21934 }, message: 'Balance retrieved successfully' });
    await expect(client.balance(KEY)).resolves.toBe(21934);
    const init = fetch.mock.calls[0][1];
    expect(init.method).toBe('GET');
    expect(init.body).toBeUndefined();
  });

  it('reports a network failure as status 0', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new TypeError('fetch failed'))));
    const error = await client.balance(KEY).catch((e: unknown) => e);
    expect((error as AuthenticaError).status).toBe(0);
  });
});
