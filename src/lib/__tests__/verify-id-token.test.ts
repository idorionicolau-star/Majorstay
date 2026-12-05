import { describe, it, expect, vi, beforeEach } from 'vitest';

const verifyIdTokenMock = vi.fn();
const userGet = vi.fn();

vi.mock('firebase-admin', () => {
  const firestore = () => ({ doc: () => ({ get: userGet, set: vi.fn(async () => {}) }) });
  const api = {
    apps: [{}],
    initializeApp: vi.fn(),
    credential: { cert: vi.fn(), applicationDefault: vi.fn() },
    auth: () => ({ verifyIdToken: verifyIdTokenMock }),
    firestore,
  };
  return { ...api, default: api };
});

import { verifyIdToken } from '@/lib/firebase-admin';
import { authFailedResponse } from '@/lib/auth-failure';

const req = () => new Request('http://localhost/api/x', { headers: { Authorization: 'Bearer tok' } });

beforeEach(() => {
  verifyIdTokenMock.mockReset();
  userGet.mockReset();
});

describe('verifyIdToken: distingue sessão expirada de falha do servidor', () => {
  it('token certo e perfil lido: devolve a empresa', async () => {
    verifyIdTokenMock.mockResolvedValue({ uid: 'ana' });
    userGet.mockResolvedValue({ exists: true, data: () => ({ companyId: 'h1' }) });
    const d = (await verifyIdToken(req())) as any;
    expect(d.companyId).toBe('h1');
  });

  it('token expirado: null e "Sessão expirada" (401)', async () => {
    verifyIdTokenMock.mockRejectedValue(Object.assign(new Error('expired'), { code: 'auth/id-token-expired' }));
    const r = req();
    expect(await verifyIdToken(r)).toBeNull();
    expect(authFailedResponse(r).status).toBe(401);
  });

  it('cota do Firestore esgotada: null mas a resposta diz "limite diário" (503), não "sessão expirada"', async () => {
    verifyIdTokenMock.mockResolvedValue({ uid: 'ana' });
    userGet.mockRejectedValue(Object.assign(new Error('8 RESOURCE_EXHAUSTED: Quota exceeded.'), { code: 8 }));
    const r = req();
    expect(await verifyIdToken(r)).toBeNull();
    const res = authFailedResponse(r);
    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe('QUOTA');
  });

  it('base de dados com outra falha: 503 "falha no servidor"', async () => {
    verifyIdTokenMock.mockResolvedValue({ uid: 'ana' });
    userGet.mockRejectedValue(new Error('UNAVAILABLE'));
    const r = req();
    expect(await verifyIdToken(r)).toBeNull();
    const res = authFailedResponse(r);
    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe('SERVER');
  });

  it('credenciais do servidor estragadas (erro que não é de token): 503', async () => {
    verifyIdTokenMock.mockRejectedValue(new Error('Could not load the default credentials'));
    const r = req();
    expect(await verifyIdToken(r)).toBeNull();
    expect(authFailedResponse(r).status).toBe(503);
  });
});
