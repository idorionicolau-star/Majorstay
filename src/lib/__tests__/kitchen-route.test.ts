import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockLowStockEmail = vi.fn();
vi.mock('@/lib/kitchen-alert-server', () => ({ sendKitchenLowStockEmail: (...a: unknown[]) => mockLowStockEmail(...a) }));

type Doc = Record<string, any>;
let db: Record<string, Doc> = {};
let autoId = 0;
const mockVerify = vi.fn();

const refOf = (path: string): any => ({
  path, id: path.split('/').pop(),
  get: async () => ({ exists: path in db, id: path.split('/').pop(), data: () => db[path] }),
  set: async (d: Doc, o?: { merge?: boolean }) => { db[path] = o?.merge ? { ...(db[path] || {}), ...d } : d; },
  update: async (d: Doc) => { db[path] = { ...db[path], ...d }; },
});

vi.mock('@/lib/firebase-admin', () => {
  const firestoreInstance = () => ({
    doc: (p: string) => refOf(p),
    collection: (path: string) => {
      const wheres: [string, any][] = [];
      const q: any = {
        doc: (id?: string) => refOf(`${path}/${id ?? `auto${++autoId}`}`),
        where: (f: string, _op: string, v: any) => { wheres.push([f, v]); return q; },
        limit: () => q,
        get: async () => ({
          docs: Object.keys(db)
            .filter((k) => k.startsWith(`${path}/`) && !k.slice(path.length + 1).includes('/'))
            .filter((k) => wheres.every(([f, v]) => db[k][f] === v))
            .map((k) => ({ id: k.split('/').pop(), data: () => db[k] })),
        }),
      };
      return q;
    },
    batch: () => {
      const ops: (() => void)[] = [];
      return { set: (ref: any, d: Doc, o?: { merge?: boolean }) => { ops.push(() => { db[ref.path] = o?.merge ? { ...(db[ref.path] || {}), ...d } : d; }); }, commit: async () => { ops.forEach((f) => f()); } };
    },
    runTransaction: async (fn: (tx: any) => Promise<any>) => {
      const pending: (() => void)[] = [];
      const tx = {
        get: async (ref: any) => ({ exists: ref.path in db, id: ref.id, data: () => db[ref.path] }),
        set: (ref: any, d: Doc, o?: { merge?: boolean }) => { pending.push(() => { db[ref.path] = o?.merge ? { ...(db[ref.path] || {}), ...d } : d; }); },
      };
      const out = await fn(tx);
      pending.forEach((f) => f());
      return out;
    },
  });
  return { verifyIdToken: (...a: unknown[]) => mockVerify(...a), initializeAdmin: () => ({ firestore: firestoreInstance }) };
});

import { POST } from '@/app/api/dishes/route';
import { dishDayKey } from '@/lib/dishes';

const C = 'h1';
const call = async (body: Record<string, unknown>) => {
  const r = (await POST(new Request('http://localhost/api/dishes', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ companyId: C, ...body }) }))) as Response;
  return { status: r.status, json: await r.json() };
};
const as = (uid: string) => mockVerify.mockResolvedValue({ uid, companyId: C });
const moves = () => Object.entries(db).filter(([k]) => k.includes('/kitchenMoves/')).map(([, v]) => v);
const frango = {
  name: 'Frango', unit: 'un', stock: 2, minStock: 1, active: true, v: 2,
  portions: [{ id: 'int', name: 'Inteiro', price: 1200, deduct: 1 }, { id: 'meio', name: 'Meio', price: 650, deduct: 0.5 }],
};

beforeEach(() => {
  autoId = 0;
  mockLowStockEmail.mockReset();
  db = {
    [`companies/${C}/employees/boss`]: { username: 'Chefe', role: 'Admin' },
    [`companies/${C}/employees/ana`]: { username: 'Ana', role: 'Employee', permissions: { rooms: 'write' } },
    [`companies/${C}/employees/dono`]: { username: 'Dono', role: 'Dono' },
    [`companies/${C}/employees/zé`]: { username: 'Zé', role: 'Employee', permissions: {} },
    [`companies/${C}/dishes/frango`]: { ...frango },
  };
});

describe('cozinha: listar', () => {
  it('mostra alimentos e as porções à venda com quantas saem', async () => {
    as('ana');
    const { status, json } = await call({ action: 'list' });
    expect(status).toBe(200);
    expect(json.foods[0]).toMatchObject({ name: 'Frango', unit: 'un', stock: 2 });
    expect(json.dishes).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'frango:meio', name: 'Frango (Meio)', price: 650, available: 4 }),
    ]));
    expect(json.canStock).toBe(true);
    expect(json.canManage).toBe(false);
  });

  it('pratos do dia antigos passam sozinhos ao formato novo, sem perder nada', async () => {
    db[`companies/${C}/dishes/d1`] = { name: 'Matapa', price: 300, available: 6, availableDay: dishDayKey(), active: true };
    as('ana');
    const { json } = await call({ action: 'list' });
    expect(json.foods.find((f: any) => f.id === 'd1')).toMatchObject({ unit: 'prato', stock: 6 });
    expect(db[`companies/${C}/dishes/d1`]).toMatchObject({ unit: 'prato', stock: 6, v: 2, portions: [{ id: 'p1', name: 'Matapa', price: 300, deduct: 1 }] });
  });

  it('sem acesso aos quartos: 403', async () => {
    as('zé');
    expect((await call({ action: 'list' })).status).toBe(403);
  });
});

describe('cozinha: entradas e quebras', () => {
  it('funcionária regista entrada de 20 frangos', async () => {
    as('ana');
    const { status, json } = await call({ action: 'stockIn', id: 'frango', qty: 20, cost: 5000, notes: 'mercado' });
    expect(status).toBe(200);
    expect(json.stock).toBe(22);
    expect(db[`companies/${C}/dishes/frango`].stock).toBe(22);
    expect(moves()[0]).toMatchObject({ type: 'in', qty: 20, cost: 5000, byName: 'Ana', stockAfter: 22 });
  });

  it('quebra precisa de motivo e não tira mais do que há', async () => {
    as('ana');
    expect((await call({ action: 'stockLoss', id: 'frango', qty: 1 })).status).toBe(400);
    expect((await call({ action: 'stockLoss', id: 'frango', qty: 3, reason: 'estragado' })).status).toBe(400);
    const ok = await call({ action: 'stockLoss', id: 'frango', qty: 0.5, reason: 'estragado' });
    expect(ok.status).toBe(200);
    expect(db[`companies/${C}/dishes/frango`].stock).toBe(1.5);
  });

  it('o dono só vê: não mexe no stock', async () => {
    as('dono');
    expect((await call({ action: 'list' })).status).toBe(200);
    expect((await call({ action: 'stockIn', id: 'frango', qty: 1 })).status).toBe(403);
  });
});

describe('cozinha: alimentos e preços só o administrador', () => {
  const body = { name: 'Porco', unit: 'kg', minStock: 2, portions: [{ name: 'Dose', price: 500, deduct: 0.25 }] };

  it('funcionária não cria nem muda preços', async () => {
    as('ana');
    expect((await call({ action: 'saveFood', ...body })).status).toBe(403);
    expect((await call({ action: 'saveFood', id: 'frango', ...frango, portions: [{ id: 'meio', name: 'Meio', price: 1, deduct: 0.5 }] })).status).toBe(403);
    expect(db[`companies/${C}/dishes/frango`].portions[1].price).toBe(650);
  });

  it('administrador cria (stock começa a 0) e edita sem mexer no stock', async () => {
    as('boss');
    const r = await call({ action: 'saveFood', ...body });
    expect(r.status).toBe(200);
    expect(db[`companies/${C}/dishes/${r.json.id}`]).toMatchObject({ name: 'Porco', unit: 'kg', stock: 0, minStock: 2 });
    const e = await call({ action: 'saveFood', id: 'frango', name: 'Frango', unit: 'un', minStock: 2, stock: 999, portions: [{ id: 'meio', name: 'Meio', price: 700, deduct: 0.5 }] });
    expect(e.status).toBe(200);
    expect(db[`companies/${C}/dishes/frango`]).toMatchObject({ stock: 2, minStock: 2 });
    expect(db[`companies/${C}/dishes/frango`].portions).toEqual([{ id: 'meio', name: 'Meio', price: 700, deduct: 0.5 }]);
  });

  it('valores inválidos: 400', async () => {
    as('boss');
    expect((await call({ action: 'saveFood', ...body, portions: [{ name: 'Dose', price: 0, deduct: 0.25 }] })).status).toBe(400);
  });

  it('apagar: deixa de aparecer', async () => {
    as('boss');
    expect((await call({ action: 'delete', id: 'frango' })).status).toBe(200);
    as('ana');
    expect((await call({ action: 'list' })).json.foods).toHaveLength(0);
  });
});

describe('cozinha: histórico', () => {
  it('mostra os movimentos do alimento, do mais recente', async () => {
    as('ana');
    await call({ action: 'stockIn', id: 'frango', qty: 5 });
    await call({ action: 'stockLoss', id: 'frango', qty: 1, reason: 'estragado' });
    const { json } = await call({ action: 'moves', id: 'frango' });
    expect(json.moves).toHaveLength(2);
    expect(json.moves.map((m: any) => m.type).sort()).toEqual(['in', 'loss']);
  });
});

describe('quebra que leva ao mínimo', () => {
  it('avisa por e-mail', async () => {
    as('ana');
    await call({ action: 'stockLoss', id: 'frango', qty: 1, reason: 'estragado' });
    expect(mockLowStockEmail).toHaveBeenCalledWith(C, [{ name: 'Frango', stock: 1, minStock: 1, unit: 'un' }]);
  });
  it('entrada nunca avisa', async () => {
    as('ana');
    await call({ action: 'stockIn', id: 'frango', qty: 1 });
    expect(mockLowStockEmail).toHaveBeenCalledWith(C, []);
  });
});

