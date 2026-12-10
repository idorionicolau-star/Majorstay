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
  set: async (d: Doc) => { db[path] = d; },
  update: async (d: Doc) => { db[path] = { ...db[path], ...d }; },
  delete: async () => { delete db[path]; },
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
    runTransaction: async (fn: (tx: any) => Promise<any>) => {
      const pending: (() => void)[] = [];
      let wrote = false;
      const tx = {
        get: async (ref: any) => {
          if (wrote) throw new Error('leitura depois de escrita na transação');
          return { exists: ref.path in db, id: ref.id, data: () => db[ref.path] };
        },
        set: (ref: any, d: Doc, o?: { merge?: boolean }) => { wrote = true; pending.push(() => { db[ref.path] = o?.merge ? { ...(db[ref.path] || {}), ...d } : d; }); },
        update: (ref: any, d: Doc) => { wrote = true; pending.push(() => { db[ref.path] = { ...db[ref.path], ...d }; }); },
      };
      const out = await fn(tx);
      pending.forEach((f) => f());
      return out;
    },
  });
  (firestoreInstance as any).FieldValue = { serverTimestamp: () => 'TS' };
  return { verifyIdToken: (...a: unknown[]) => mockVerify(...a), initializeAdmin: () => ({ firestore: firestoreInstance }) };
});

import { POST } from '@/app/api/tabs/route';

const C = 'h1';
const FOOD = `companies/${C}/dishes/frango`;
const TAB = `companies/${C}/tabs/t1`;
const call = async (body: Record<string, unknown>) => {
  const r = (await POST(new Request('http://localhost/api/tabs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ companyId: C, ...body }) }))) as Response;
  return { status: r.status, json: await r.json() };
};
const docs = (part: string) => Object.entries(db).filter(([k]) => k.includes(`/${part}/`)).map(([, v]) => v);

beforeEach(() => {
  autoId = 0;
  mockLowStockEmail.mockReset();
  mockVerify.mockResolvedValue({ uid: 'ana', companyId: C });
  db = {
    [`companies/${C}`]: { name: 'Hotel', saleCounter: 5 },
    [`companies/${C}/employees/ana`]: { username: 'Ana', role: 'Employee', permissions: { sales: 'write', rooms: 'write' } },
    [`companies/${C}/employees/rui`]: { username: 'Rui', role: 'Employee', permissions: { rooms: 'write' } },
    [`companies/${C}/products/cerveja`]: { name: 'Cerveja', price: 100, stock: 10 },
    [FOOD]: {
      name: 'Frango', unit: 'un', stock: 2, minStock: 1, active: true, v: 2,
      portions: [{ id: 'int', name: 'Inteiro', price: 1200, deduct: 1 }, { id: 'meio', name: 'Meio', price: 650, deduct: 0.5 }, { id: 'dose', name: 'Dose', price: 350, deduct: 0.25 }],
    },
    [TAB]: { clientName: 'Mesa 3', status: 'open', items: [], openedAt: '2026-12-09T10:00:00Z', openedByName: 'Ana' },
    [`companies/${C}/stays/s1`]: { status: 'open', roomName: 'Quarto 4', consumptions: [], totalAmountDue: 1000 },
  };
});

describe('contas abertas: bebidas continuam iguais', () => {
  it('lançar cerveja desce o stock do produto', async () => {
    const r = await call({ action: 'add', tabId: 't1', productId: 'cerveja', quantity: 2 });
    expect(r.status).toBe(200);
    expect(db[`companies/${C}/products/cerveja`].stock).toBe(8);
  });
});

describe('contas abertas: pratos da cozinha', () => {
  it('lançar meio frango: preço da porção e tira 0,5 do frango', async () => {
    const r = await call({ action: 'add', tabId: 't1', productId: 'dish:frango:meio', quantity: 1 });
    expect(r.status).toBe(200);
    expect(db[TAB].items[0]).toMatchObject({ productId: 'dish:frango:meio', productName: 'Frango (Meio)', unitPrice: 650, totalPrice: 650, dishId: 'frango', kitchenDeduct: 0.5 });
    expect(db[FOOD].stock).toBe(1.5);
    expect(docs('kitchenMoves')[0]).toMatchObject({ type: 'sale', where: 'conta', qty: 0.5, clientName: 'Mesa 3' });
  });

  it('o mesmo prato junta-se na mesma linha', async () => {
    await call({ action: 'add', tabId: 't1', productId: 'dish:frango:meio', quantity: 1 });
    await call({ action: 'add', tabId: 't1', productId: 'dish:frango:meio', quantity: 1 });
    expect(db[TAB].items).toHaveLength(1);
    expect(db[TAB].items[0]).toMatchObject({ quantity: 2, totalPrice: 1300, kitchenDeduct: 1 });
    expect(db[FOOD].stock).toBe(1);
  });

  it('sem stock suficiente: recusa e não mexe em nada', async () => {
    const r = await call({ action: 'add', tabId: 't1', productId: 'dish:frango:int', quantity: 3 });
    expect(r.status).toBe(400);
    expect(r.json.error).toMatch(/só há 2/);
    expect(db[FOOD].stock).toBe(2);
    expect(db[TAB].items).toHaveLength(0);
  });

  it('"menos 1" devolve uma porção; retirar devolve tudo', async () => {
    await call({ action: 'add', tabId: 't1', productId: 'dish:frango:dose', quantity: 3 });
    expect(db[FOOD].stock).toBe(1.25);
    const itemId = db[TAB].items[0].id;
    expect((await call({ action: 'dec', tabId: 't1', itemId })).status).toBe(200);
    expect(db[FOOD].stock).toBe(1.5);
    expect(db[TAB].items[0]).toMatchObject({ quantity: 2, kitchenDeduct: 0.5 });
    expect((await call({ action: 'remove', tabId: 't1', itemId, reason: 'cliente desistiu' })).status).toBe(200);
    expect(db[FOOD].stock).toBe(2);
    expect(docs('kitchenMoves').filter((m) => m.type === 'return')).toHaveLength(2);
  });

  it('cobrar: as vendas do prato vão para o caixa, marcadas como cozinha', async () => {
    await call({ action: 'add', tabId: 't1', productId: 'dish:frango:meio', quantity: 1 });
    await call({ action: 'add', tabId: 't1', productId: 'cerveja', quantity: 1 });
    const r = await call({ action: 'close', tabId: 't1', paymentMethod: 'M-Pesa' });
    expect(r.status).toBe(200);
    expect(r.json.total).toBe(750);
    const sales = docs('sales');
    expect(sales).toHaveLength(2);
    expect(sales.find((s) => s.productName === 'Frango (Meio)')).toMatchObject({ amountPaid: 650, kitchenFoodId: 'frango', kitchenDeduct: 0.5, soldBy: 'Ana', paymentMethod: 'M-Pesa' });
    expect(db[TAB].status).toBe('closed');
  });

  it('passar para o quarto: o prato vai com o alimento (para poder voltar ao stock)', async () => {
    await call({ action: 'add', tabId: 't1', productId: 'dish:frango:meio', quantity: 1 });
    const r = await call({ action: 'toRoom', tabId: 't1', stayId: 's1' });
    expect(r.status).toBe(200);
    const c = db[`companies/${C}/stays/s1`].consumptions[0];
    expect(c).toMatchObject({ dishId: 'frango', portionId: 'meio', kitchenDeduct: 0.5, productName: 'Frango (Meio)' });
    expect(c.productId).toBeUndefined();
    expect(db[`companies/${C}/stays/s1`].totalAmountDue).toBe(1650);
  });
});

describe('venda rápida da cozinha (paga logo)', () => {
  it('vende várias porções, desce o stock e cria as vendas com o número da guia', async () => {
    const r = await call({ action: 'quickSale', paymentMethod: 'Numerário', items: [{ productId: 'dish:frango:meio', quantity: 1 }, { productId: 'dish:frango:dose', quantity: 2 }] });
    expect(r.status).toBe(200);
    expect(r.json.total).toBe(1350);
    expect(db[FOOD].stock).toBe(1);
    const sales = docs('sales');
    expect(sales).toHaveLength(2);
    expect(sales[0]).toMatchObject({ location: 'Cozinha', status: 'Pago', soldBy: 'Ana', paymentMethod: 'Numerário', clientName: 'Consumidor Final (Balcão)' });
    expect(db[`companies/${C}`].saleCounter).toBe(6);
    expect(docs('kitchenMoves').every((m) => m.where === 'balcão')).toBe(true);
  });

  it('conta o stock no total do pedido (2 inteiros + 1 meio com 2 frangos = recusa)', async () => {
    const r = await call({ action: 'quickSale', paymentMethod: 'Numerário', items: [{ productId: 'dish:frango:int', quantity: 2 }, { productId: 'dish:frango:meio', quantity: 1 }] });
    expect(r.status).toBe(400);
    expect(db[FOOD].stock).toBe(2);
    expect(docs('sales')).toHaveLength(0);
  });

  it('só pratos da cozinha, forma de pagamento válida, e precisa de Vendas', async () => {
    expect((await call({ action: 'quickSale', paymentMethod: 'Numerário', items: [{ productId: 'cerveja', quantity: 1 }] })).status).toBe(400);
    expect((await call({ action: 'quickSale', paymentMethod: 'Fiado', items: [{ productId: 'dish:frango:meio', quantity: 1 }] })).status).toBe(400);
    mockVerify.mockResolvedValue({ uid: 'rui', companyId: C });
    expect((await call({ action: 'quickSale', paymentMethod: 'Numerário', items: [{ productId: 'dish:frango:meio', quantity: 1 }] })).status).toBe(403);
    expect(db[FOOD].stock).toBe(2);
  });
});

describe('aviso de stock mínimo (e-mail)', () => {
  it('ao chegar ao mínimo (2 → 1, mínimo 1) avisa uma vez', async () => {
    await call({ action: 'add', tabId: 't1', productId: 'dish:frango:int', quantity: 1 });
    expect(mockLowStockEmail).toHaveBeenCalledWith(C, [{ name: 'Frango', stock: 1, minStock: 1, unit: 'un' }]);
  });

  it('acima do mínimo não avisa', async () => {
    await call({ action: 'add', tabId: 't1', productId: 'dish:frango:dose', quantity: 1 });
    expect(mockLowStockEmail).toHaveBeenCalledWith(C, []);
  });

  it('venda rápida que leva ao mínimo também avisa', async () => {
    await call({ action: 'quickSale', paymentMethod: 'Numerário', items: [{ productId: 'dish:frango:meio', quantity: 2 }] });
    expect(mockLowStockEmail).toHaveBeenCalledWith(C, [{ name: 'Frango', stock: 1, minStock: 1, unit: 'un' }]);
  });
});

