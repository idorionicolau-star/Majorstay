import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockLowStockEmail = vi.fn();
vi.mock('@/lib/kitchen-alert-server', () => ({ sendKitchenLowStockEmail: (...a: unknown[]) => mockLowStockEmail(...a) }));

// Mock dependencies for the consumption route
const mockVerifyIdToken = vi.fn();
const mockRunTransaction = vi.fn();
const mockDocGet = vi.fn();
const mockDocUpdate = vi.fn();
const mockDocSet = vi.fn();

vi.mock('@/lib/firebase-admin', () => {
  const firestoreInstance = () => ({
    doc: (path: string) => ({
      path,
      get: () => mockDocGet(path),
      update: (data: unknown) => mockDocUpdate(path, data),
      set: (data: unknown) => mockDocSet(path, data),
    }),
    collection: (path: string) => ({
      path,
      doc: () => ({
        path: `${path}/auto-id`,
        set: (data: unknown) => mockDocSet(path, data),
      }),
    }),
    runTransaction: (fn: (tx: any) => Promise<any>) => mockRunTransaction(fn),
  });

  firestoreInstance.FieldValue = {
    serverTimestamp: () => 'SERVER_TIMESTAMP',
    arrayUnion: (...values: unknown[]) => ({ __arrayUnion: values }),
  };

  return {
    verifyIdToken: (...args: unknown[]) => mockVerifyIdToken(...args),
    initializeAdmin: () => ({
      firestore: firestoreInstance,
    }),
  };
});

import { POST } from '@/app/api/stays/consumption/route';
import { dishDayKey } from '@/lib/dishes';

describe('Pratos do dia', () => {
  const companyId = 'hotel';
  const stayId = 'stay-1';
  const dishPath = `companies/${companyId}/dishes/d1`;
  const stayPath = `companies/${companyId}/stays/${stayId}`;
  let db: Record<string, any> = {};

  const call = (payload: Record<string, unknown>) =>
    POST(new Request('http://localhost/api/stays/consumption', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ companyId, stayId, ...payload }) }));

  beforeEach(() => {
    db = {
      [`companies/${companyId}/employees/u1`]: { username: 'Rita', role: 'Employee', permissions: { rooms: 'write' } },
      [stayPath]: { status: 'open', roomName: 'Quarto 1', roomId: 'r1', contractedHours: 2, ratePerHourApplied: 300, consumptions: [], totalAmountDue: 600 },
      [dishPath]: { name: 'Frango com batata', price: 450, available: 3, availableDay: dishDayKey(), active: true },
    };
    mockVerifyIdToken.mockResolvedValue({ uid: 'u1', companyId, superAdmin: false });
    mockDocGet.mockImplementation(async (path: string) => ({ exists: Boolean(db[path]), data: () => db[path] }));
    mockRunTransaction.mockImplementation(async (fn: (tx: any) => Promise<any>) =>
      fn({
        get: async (ref: { path: string }) => ({ exists: Boolean(db[ref.path]), data: () => db[ref.path] }),
        update: (ref: { path: string }, data: Record<string, any>) => { if (db[ref.path]) db[ref.path] = { ...db[ref.path], ...data }; },
        set: (ref: { path: string }, data: Record<string, any>, opts?: { merge?: boolean }) => { db[ref.path] = opts?.merge ? { ...(db[ref.path] || {}), ...data } : data; },
      })
    );
  });

  const moves = () => Object.entries(db).filter(([k]) => k.includes('/kitchenMoves/')).map(([, v]) => v);

  it('prato antigo: vende ao preço do servidor, desconta e passa ao formato novo', async () => {
    const res = await call({ action: 'add', items: [{ productId: 'dish:d1', quantity: 2, unitPrice: 1 }] });
    expect(res.status).toBe(200);
    const c = db[stayPath].consumptions[0];
    expect(c.unitPrice).toBe(450);
    expect(c.totalPrice).toBe(900);
    expect(c.dishId).toBe('d1');
    expect(c.portionId).toBe('p1');
    expect(c.kitchenDeduct).toBe(2);
    expect(c.productId).toBeUndefined();
    expect(db[dishPath].stock).toBe(1);
    expect(db[dishPath].unit).toBe('prato');
    expect(db[dishPath].portions).toHaveLength(1);
    expect(db[stayPath].totalAmountDue).toBe(1500);
    expect(moves()).toHaveLength(1);
    expect(moves()[0]).toMatchObject({ type: 'sale', foodId: 'd1', qty: 2, quantity: 2, amount: 900 });
  });

  it('recusa mais doses do que as disponíveis', async () => {
    const res = await call({ action: 'add', items: [{ productId: 'dish:d1', quantity: 4 }] });
    expect(res.status).toBe(400);
    expect(db[dishPath].available).toBe(3);
    expect(db[dishPath].stock).toBeUndefined();
  });

  it('prato antigo de ontem (ainda no formato velho) conta como esgotado', async () => {
    db[dishPath].availableDay = '2000-01-01';
    const res = await call({ action: 'add', items: [{ productId: 'dish:d1', quantity: 1 }] });
    expect(res.status).toBe(400);
  });

  it('ao remover o consumo o stock volta', async () => {
    await call({ action: 'add', items: [{ productId: 'dish:d1', quantity: 2 }] });
    const id = db[stayPath].consumptions[0].id;
    const res = await call({ action: 'remove', consumptionId: id, reason: 'Enganei-me' });
    expect(res.status).toBe(200);
    expect(db[dishPath].stock).toBe(3);
    expect(moves().some((m) => m.type === 'return' && m.qty === 2)).toBe(true);
  });
});

describe('Cozinha: frango em porções', () => {
  const companyId = 'hotel';
  const stayId = 'stay-1';
  const foodPath = `companies/${companyId}/dishes/frango`;
  const stayPath = `companies/${companyId}/stays/${stayId}`;
  let db: Record<string, any> = {};
  const call = (payload: Record<string, unknown>) =>
    POST(new Request('http://localhost/api/stays/consumption', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ companyId, stayId, ...payload }) }));

  beforeEach(() => {
    db = {
      [`companies/${companyId}/employees/u1`]: { username: 'Rita', role: 'Employee', permissions: { rooms: 'write' } },
      [stayPath]: { status: 'open', roomName: 'Quarto 1', roomId: 'r1', contractedHours: 2, ratePerHourApplied: 300, consumptions: [], totalAmountDue: 600 },
      [foodPath]: {
        name: 'Frango', unit: 'un', stock: 2, minStock: 1, active: true, v: 2,
        portions: [{ id: 'int', name: 'Inteiro', price: 1200, deduct: 1 }, { id: 'meio', name: 'Meio', price: 650, deduct: 0.5 }, { id: 'dose', name: 'Dose', price: 350, deduct: 0.25 }],
      },
    };
    mockVerifyIdToken.mockResolvedValue({ uid: 'u1', companyId, superAdmin: false });
    mockDocGet.mockImplementation(async (path: string) => ({ exists: Boolean(db[path]), data: () => db[path] }));
    mockRunTransaction.mockImplementation(async (fn: (tx: any) => Promise<any>) =>
      fn({
        get: async (ref: { path: string }) => ({ exists: Boolean(db[ref.path]), data: () => db[ref.path] }),
        update: (ref: { path: string }, data: Record<string, any>) => { if (db[ref.path]) db[ref.path] = { ...db[ref.path], ...data }; },
        set: (ref: { path: string }, data: Record<string, any>, opts?: { merge?: boolean }) => { db[ref.path] = opts?.merge ? { ...(db[ref.path] || {}), ...data } : data; },
      })
    );
  });

  it('chegar ao mínimo numa venda no quarto avisa por e-mail', async () => {
    mockLowStockEmail.mockReset();
    await call({ action: 'add', items: [{ productId: 'dish:frango:int', quantity: 1 }] });
    expect(mockLowStockEmail).toHaveBeenCalledWith(companyId, [{ name: 'Frango', stock: 1, minStock: 1, unit: 'un' }]);
  });

  it('meio frango + 2 doses tiram 1 frango, cada um ao seu preço', async () => {
    const res = await call({ action: 'add', items: [{ productId: 'dish:frango:meio', quantity: 1, unitPrice: 1 }, { productId: 'dish:frango:dose', quantity: 2 }] });
    expect(res.status).toBe(200);
    const [a, b] = db[stayPath].consumptions;
    expect(a).toMatchObject({ productName: 'Frango (Meio)', unitPrice: 650, totalPrice: 650, kitchenDeduct: 0.5 });
    expect(b).toMatchObject({ productName: 'Frango (Dose)', unitPrice: 350, totalPrice: 700, kitchenDeduct: 0.5 });
    expect(db[foodPath].stock).toBe(1);
    expect(db[foodPath].portions).toHaveLength(3);
  });

  it('não vende meio frango se só há 0,4', async () => {
    db[foodPath].stock = 0.4;
    const res = await call({ action: 'add', items: [{ productId: 'dish:frango:meio', quantity: 1 }] });
    expect(res.status).toBe(400);
    expect(db[foodPath].stock).toBe(0.4);
  });

  it('porção que já não existe é recusada', async () => {
    const res = await call({ action: 'add', items: [{ productId: 'dish:frango:xxx', quantity: 1 }] });
    expect(res.status).toBe(400);
  });

  it('retirar o consumo devolve o que tinha saído', async () => {
    await call({ action: 'add', items: [{ productId: 'dish:frango:int', quantity: 1 }] });
    expect(db[foodPath].stock).toBe(1);
    const id = db[stayPath].consumptions[0].id;
    await call({ action: 'remove', consumptionId: id, reason: 'Cliente desistiu' });
    expect(db[foodPath].stock).toBe(2);
  });
});
