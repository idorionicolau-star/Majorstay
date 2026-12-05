import { describe, it, expect, vi, beforeEach } from 'vitest';
import { authFailedResponse, isQuotaError, markAuthFailure, serverErrorResponse } from '@/lib/auth-failure';
import { TtlCache, getEmployeeCached, setServerCacheEnabled } from '@/lib/server-cache';

describe('isQuotaError', () => {
  it('reconhece a cota esgotada do Firestore', () => {
    expect(isQuotaError({ code: 8, message: '8 RESOURCE_EXHAUSTED: Quota exceeded.' })).toBe(true);
    expect(isQuotaError({ code: 'resource-exhausted' })).toBe(true);
    expect(isQuotaError(new Error('Quota exceeded.'))).toBe(true);
  });
  it('outros erros não são cota', () => {
    expect(isQuotaError(new Error('permission denied'))).toBe(false);
    expect(isQuotaError({ code: 'auth/id-token-expired' })).toBe(false);
    expect(isQuotaError(null)).toBe(false);
  });
});

describe('authFailedResponse: a mensagem certa', () => {
  const req = () => new Request('http://localhost/api/x');
  it('sem motivo marcado: sessão expirada (401)', async () => {
    const r = authFailedResponse(req());
    expect(r.status).toBe(401);
    expect((await r.json()).error).toMatch(/Sessão expirada/);
  });
  it('cota esgotada: 503 com aviso de limite diário, não "sessão expirada"', async () => {
    const q = req(); markAuthFailure(q, 'quota');
    const r = authFailedResponse(q);
    expect(r.status).toBe(503);
    const j = await r.json();
    expect(j.code).toBe('QUOTA');
    expect(j.error).toMatch(/limite diário/);
    expect(j.error).not.toMatch(/Sessão/);
  });
  it('falha do servidor: 503', async () => {
    const q = req(); markAuthFailure(q, 'server');
    const r = authFailedResponse(q);
    expect(r.status).toBe(503);
    expect((await r.json()).error).toMatch(/Falha no servidor/);
  });
  it('serverErrorResponse: cota tem mensagem própria, o resto mantém a da rota', async () => {
    const a = serverErrorResponse({ code: 8 }, 'Não foi possível fazer o check-in.');
    expect(a.status).toBe(503);
    const b = serverErrorResponse(new Error('x'), 'Não foi possível fazer o check-in.');
    expect(b.status).toBe(500);
    expect((await b.json()).error).toBe('Não foi possível fazer o check-in.');
  });
});

describe('memória curta do servidor', () => {
  beforeEach(() => setServerCacheEnabled(true));

  it('TtlCache esquece ao fim do tempo', () => {
    let now = 0;
    const c = new TtlCache<string>(60_000, () => now);
    c.set('a', 'x');
    now = 59_000; expect(c.get('a')).toBe('x');
    now = 61_000; expect(c.get('a')).toBeUndefined();
  });

  it('ficha do funcionário: lida uma vez por minuto, igual a um documento', async () => {
    const get = vi.fn(async () => ({ exists: true, data: () => ({ role: 'Employee', permissions: { rooms: 'write' } }) }));
    const db = { doc: vi.fn(() => ({ get })) };
    const a = await getEmployeeCached(db, 'h-cache-1', 'ana');
    const b = await getEmployeeCached(db, 'h-cache-1', 'ana');
    expect(get).toHaveBeenCalledTimes(1);
    expect(a.exists).toBe(true);
    expect(b.data().permissions.rooms).toBe('write');
    setServerCacheEnabled(null);
  });

  it('nos testes normais a memória está desligada (cada teste lê o que preparou)', async () => {
    setServerCacheEnabled(null);
    const get = vi.fn(async () => ({ exists: false, data: () => undefined }));
    const db = { doc: vi.fn(() => ({ get })) };
    await getEmployeeCached(db, 'h-cache-2', 'rui');
    await getEmployeeCached(db, 'h-cache-2', 'rui');
    expect(get).toHaveBeenCalledTimes(2);
  });
});
