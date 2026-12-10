export const dynamic = 'force-dynamic';

import { NextResponse } from 'next/server';
import { initializeAdmin, verifyIdToken } from '@/lib/firebase-admin';
import { getEmployeeCached } from '@/lib/server-cache';
import { authFailedResponse, isQuotaError, serverErrorResponse } from '@/lib/auth-failure';
import { nextGuideNumber } from '@/lib/sale-plan';
import { cleanClientName, tabTotal, type TabItem } from '@/lib/tabs';
import { isKitchenProduct, KITCHEN_ENABLED } from '@/lib/features';
import { sendKitchenLowStockEmail } from '@/lib/kitchen-alert-server';
import { lowStockCrossings, type LowStockItem } from '@/lib/kitchen-report';
import { dishIdOf, dishRef, findPortion, foodFields, isDishRef, normalizeFood, portionIdOf, portionLabel, portionsLeft, round3 } from '@/lib/dishes';

/**
 * Contas abertas do Lounge & Bar (companies/{c}/tabs).
 * POST { companyId, action }:
 *   list                                  → contas abertas
 *   open   { clientName }                 → abre conta
 *   add    { tabId, productId, quantity } → lança (preço do servidor; o stock desce já)
 *   dec    { tabId, itemId }              → menos 1 (o stock volta)
 *   remove { tabId, itemId, reason }      → tira um item (o stock volta)
 *   close  { tabId, paymentMethod }       → cobra: cria as vendas no caixa
 *   toRoom { tabId, stayId }              → passa os itens para a conta de um quarto
 *   cancel { tabId }                      → apaga uma conta sem itens
 *   quickSale { items: [{ productId, quantity }], paymentMethod, clientName? } → venda da cozinha paga logo (sem conta)
 * Pratos da cozinha: productId "dish:<alimento>:<porção>" — preço da porção e desconto no stock do alimento
 * (ex.: meio frango tira 0,5); retirar ou "menos 1" devolve. Cada movimento fica em kitchenMoves.
 * Precisa de Vendas (escrita) ou Admin; ver a lista também aceita Vendas (leitura) ou Dono.
 */
const PAYMENTS = ['Numerário', 'M-Pesa', 'e-Mola', 'POS / Cartão', 'Transferência', 'Dinheiro', 'Cartão', 'Ponto24'];
const round2 = (n: number) => Math.round(n * 100) / 100;

export async function POST(req: Request) {
  try {
    const body = await req.json().catch(() => ({}));
    const { companyId, action } = body;
    const decoded = (await verifyIdToken(req)) as { uid: string; name?: string; email?: string; superAdmin?: boolean; companyId?: string } | null;
    if (!decoded) return authFailedResponse(req);
    if (!companyId || typeof companyId !== 'string') return NextResponse.json({ error: 'Identificador de empresa em falta.' }, { status: 400 });
    if (!decoded.superAdmin && companyId !== decoded.companyId) return NextResponse.json({ error: 'Acesso negado a esta empresa.' }, { status: 403 });

    const admin = initializeAdmin();
    const db = admin.firestore();
    let name = decoded.name || decoded.email || 'Funcionário';
    let canView = decoded.superAdmin === true;
    let canWrite = canView;
    if (!canView) {
      const emp = await getEmployeeCached(db, companyId, decoded.uid);
      const d = emp.exists ? emp.data() || {} : {};
      name = (d.username as string) || name;
      const perm = d.permissions?.sales;
      canWrite = d.role === 'Admin' || perm === 'write';
      canView = canWrite || d.role === 'Dono' || perm === 'read';
    }
    if (!canView) return NextResponse.json({ error: 'Sem permissão para as contas abertas.' }, { status: 403 });

    const col = db.collection(`companies/${companyId}/tabs`);
    const now = () => new Date().toISOString();

    if (action === 'list') {
      const snap = await col.where('status', '==', 'open').limit(100).get();
      const tabs = snap.docs.map((d) => ({ id: d.id, ...(d.data() as any) })).sort((a, b) => String(a.openedAt).localeCompare(String(b.openedAt)));
      return NextResponse.json({ tabs });
    }

    if (!canWrite) return NextResponse.json({ error: 'Sem permissão para alterar contas abertas.' }, { status: 403 });

    if (action === 'open') {
      const clientName = cleanClientName(body.clientName);
      if (clientName.length < 2) return NextResponse.json({ error: 'Indique o nome do cliente.' }, { status: 400 });
      const open = await col.where('status', '==', 'open').limit(100).get();
      if (open.docs.length >= 100) return NextResponse.json({ error: 'Há contas abertas a mais. Feche algumas.' }, { status: 400 });
      const ref = col.doc();
      const phone = String(body.phone ?? '').replace(/[^0-9+ ]/g, '').trim().slice(0, 20);
      await ref.set({ clientName, ...(phone ? { phone } : {}), status: 'open', items: [], openedAt: now(), openedByUid: decoded.uid, openedByName: name, companyId });
      return NextResponse.json({ success: true, id: ref.id });
    }

    if (action === 'quickSale') {
      // Venda da cozinha paga logo, sem conta aberta: preço e stock do servidor, vendas no caixa como as outras
      const paymentMethod = String(body.paymentMethod || '');
      if (!PAYMENTS.includes(paymentMethod)) return NextResponse.json({ error: 'Escolha a forma de pagamento.' }, { status: 400 });
      const lines = (Array.isArray(body.items) ? body.items : []).map((l: any) => ({ productId: String(l?.productId || ''), quantity: l?.quantity }));
      if (lines.length === 0 || lines.length > 30) return NextResponse.json({ error: 'Escolha o que vai vender.' }, { status: 400 });
      for (const l of lines) {
        if (!isDishRef(l.productId)) return NextResponse.json({ error: 'Aqui só se vendem pratos da cozinha.' }, { status: 400 });
        if (!Number.isInteger(l.quantity) || l.quantity < 1 || l.quantity > 100) return NextResponse.json({ error: 'Quantidade inválida (1 a 100).' }, { status: 400 });
      }
      const clientName = cleanClientName(body.clientName) || 'Consumidor Final (Balcão)';
      const companyRef = db.doc(`companies/${companyId}`);
      const foodIds: string[] = Array.from(new Set(lines.map((l: { productId: string }) => dishIdOf(l.productId))));
      let low: LowStockItem[] = [];
      const result = await db.runTransaction(async (tx) => {
        const companySnap = await tx.get(companyRef);
        const foodSnaps = await Promise.all(foodIds.map((id) => tx.get(db.doc(`companies/${companyId}/dishes/${id}`))));
        const foods = new Map(foodIds.map((id, i) => [id, foodSnaps[i].exists ? normalizeFood(id, foodSnaps[i].data()) : null]));
        const left = new Map(foodIds.map((id) => [id, foods.get(id)?.stock ?? 0]));
        const sold: { food: NonNullable<ReturnType<typeof normalizeFood>>; label: string; quantity: number; price: number; need: number; ref: string }[] = [];
        for (const l of lines) {
          const food = foods.get(dishIdOf(l.productId));
          const portion = food ? findPortion(food, portionIdOf(l.productId)) : null;
          if (!food || !portion) throw new Error('Um dos pratos já não está disponível. Atualize a página.');
          const label = portionLabel(food, portion);
          const need = round3(l.quantity * portion.deduct);
          const have = left.get(food.id) || 0;
          if (need > have + 1e-9) throw new Error(`"${label}": só há ${portionsLeft(have, portion)} disponível(is).`);
          left.set(food.id, round3(have - need));
          sold.push({ food, label, quantity: l.quantity, price: portion.price, need, ref: dishRef(food.id, portion.id) });
        }
        const { guideNumber, saleCounter, numberingUpdate } = nextGuideNumber(companySnap.exists ? companySnap.data() || {} : {}, 'Venda a Dinheiro');
        const at = new Date();
        for (const s of sold) {
          const total = round2(s.price * s.quantity);
          tx.set(db.collection(`companies/${companyId}/sales`).doc(), {
            date: at.toISOString(), productId: s.ref, productName: s.label, quantity: s.quantity, unit: 'un', unitPrice: s.price,
            subtotal: total, totalValue: total, amountPaid: total, soldBy: name, guideNumber, location: 'Cozinha', status: 'Pago',
            documentType: 'Venda a Dinheiro', clientName, paymentMethod, notes: 'Cozinha — venda ao balcão',
            kitchenFoodId: s.food.id, kitchenDeduct: s.need, timestamp: admin.firestore.FieldValue.serverTimestamp(),
          });
          tx.set(db.collection(`companies/${companyId}/kitchenMoves`).doc(), {
            foodId: s.food.id, foodName: s.food.name, unit: s.food.unit, type: 'sale', qty: s.need, portionName: s.label, quantity: s.quantity,
            amount: total, where: 'balcão', guideNumber, by: decoded.uid, byName: name, at: at.toISOString(),
          });
        }
        low = lowStockCrossings([...left.entries()].map(([id, after]) => {
          const f = foods.get(id);
          return { name: f?.name || 'Alimento', unit: f?.unit || 'prato', minStock: f?.minStock || 0, before: f?.stock || 0, after };
        }));
        left.forEach((stock, id) => {
          const food = foods.get(id);
          tx.set(db.doc(`companies/${companyId}/dishes/${id}`), { ...(food?.legacy ? foodFields(food) : {}), stock, v: 2, updatedAt: now() }, { merge: true });
        });
        tx.update(companyRef, { saleCounter, ...numberingUpdate });
        return { guideNumber, total: round2(sold.reduce((t, s) => t + s.price * s.quantity, 0)), lines: sold.map((s) => ({ productName: s.label, quantity: s.quantity, totalPrice: round2(s.price * s.quantity) })) };
      });
      await sendKitchenLowStockEmail(companyId, low);
      return NextResponse.json({ success: true, ...result });
    }

    // Cozinha: devolve ao stock do alimento o que um item da conta tinha tirado (leitura antes das escritas)
    const kitchenReturn = async (tx: FirebaseFirestore.Transaction, item: TabItem, back: number, quantity: number, reason: string) => {
      if (!item.dishId || !(back > 0)) return;
      const foodRef = db.doc(`companies/${companyId}/dishes/${item.dishId}`);
      const snap = await tx.get(foodRef);
      const food = snap.exists ? normalizeFood(item.dishId, snap.data()) : null;
      if (!food) return;
      const stockAfter = round3(food.stock + back);
      tx.set(foodRef, { ...(food.legacy ? foodFields(food) : {}), stock: stockAfter, v: 2, updatedAt: now() }, { merge: true });
      tx.set(db.collection(`companies/${companyId}/kitchenMoves`).doc(), {
        foodId: food.id, foodName: food.name, unit: food.unit, type: 'return', qty: back, stockAfter,
        portionName: item.productName, quantity, reason, by: decoded.uid, byName: name, at: now(),
      });
    };

    const tabId = String(body.tabId || '');
    if (!tabId) return NextResponse.json({ error: 'Conta em falta.' }, { status: 400 });
    const tabRef = col.doc(tabId);

    if (action === 'cancel') {
      const snap = await tabRef.get();
      if (!snap.exists) return NextResponse.json({ error: 'Conta não encontrada.' }, { status: 404 });
      const t = snap.data() || {};
      if (t.status !== 'open' || (t.items || []).length > 0) return NextResponse.json({ error: 'Só se apaga uma conta aberta e vazia.' }, { status: 400 });
      await tabRef.delete();
      return NextResponse.json({ success: true });
    }

    if (action === 'add') {
      const quantity = body.quantity;
      if (!Number.isInteger(quantity) || quantity < 1 || quantity > 100) return NextResponse.json({ error: 'Quantidade inválida (1 a 100).' }, { status: 400 });
      const productId = String(body.productId || '');
      if (!productId) return NextResponse.json({ error: 'Produto em falta.' }, { status: 400 });
      let resultItems: TabItem[] = [];
      if (isDishRef(productId)) {
        // Cozinha: preço da porção e desconto no stock do alimento, já ao lançar (como o bar)
        const foodId = dishIdOf(productId);
        const foodRef = db.doc(`companies/${companyId}/dishes/${foodId}`);
        let low: LowStockItem[] = [];
        await db.runTransaction(async (tx) => {
          const tabSnap = await tx.get(tabRef);
          const foodSnap = await tx.get(foodRef);
          if (!tabSnap.exists || tabSnap.data()?.status !== 'open') throw new Error('Esta conta já não está aberta.');
          const food = foodSnap.exists ? normalizeFood(foodId, foodSnap.data()) : null;
          const portion = food ? findPortion(food, portionIdOf(productId)) : null;
          if (!food || !portion) throw new Error('Este prato já não está disponível. Atualize a página.');
          const label = portionLabel(food, portion);
          const need = round3(quantity * portion.deduct);
          if (need > food.stock + 1e-9) throw new Error(`"${label}": só há ${portionsLeft(food.stock, portion)} disponível(is).`);
          const stockAfter = round3(food.stock - need);
          low = lowStockCrossings([{ name: food.name, unit: food.unit, minStock: food.minStock, before: food.stock, after: stockAfter }]);
          const ref = dishRef(food.id, portion.id);
          const items: TabItem[] = Array.isArray(tabSnap.data()?.items) ? tabSnap.data()!.items : [];
          const same = items.find((i) => i.productId === ref && i.unitPrice === portion.price);
          const item: TabItem = {
            id: `ti-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            productId: ref, productName: label, quantity, unitPrice: portion.price, totalPrice: round2(portion.price * quantity),
            unit: 'un', location: 'Cozinha', dishId: food.id, portionId: portion.id, kitchenDeduct: need,
            addedAt: now(), addedByName: name,
          };
          tx.set(foodRef, { ...(food.legacy ? foodFields(food) : {}), stock: stockAfter, v: 2, updatedAt: now() }, { merge: true });
          tx.set(db.collection(`companies/${companyId}/kitchenMoves`).doc(), {
            foodId: food.id, foodName: food.name, unit: food.unit, type: 'sale', qty: need, stockAfter,
            portionName: label, quantity, amount: round2(portion.price * quantity), where: 'conta', tabId, clientName: tabSnap.data()?.clientName || '',
            by: decoded.uid, byName: name, at: now(),
          });
          const nextItems = same
            ? items.map((i) => (i.id === same.id ? { ...i, quantity: i.quantity + quantity, totalPrice: round2((i.quantity + quantity) * i.unitPrice), kitchenDeduct: round3((Number(i.kitchenDeduct) || 0) + need) } : i))
            : [...items, item];
          tx.update(tabRef, { items: nextItems, updatedAt: now() });
          resultItems = nextItems;
        });
        await sendKitchenLowStockEmail(companyId, low);
        return NextResponse.json({ success: true, items: resultItems });
      }
      const prodRef = db.doc(`companies/${companyId}/products/${productId}`);
      await db.runTransaction(async (tx) => {
        const tabSnap = await tx.get(tabRef);
        const prodSnap = await tx.get(prodRef);
        if (!tabSnap.exists || tabSnap.data()?.status !== 'open') throw new Error('Esta conta já não está aberta.');
        if (!prodSnap.exists) throw new Error('Produto não encontrado.');
        const p = prodSnap.data() || {};
        if (p.deletedAt || (!KITCHEN_ENABLED && isKitchenProduct(p))) throw new Error('Este produto não está disponível.');
        const price = Number(p.price !== undefined ? p.price : p.salePrice);
        if (!Number.isFinite(price) || price <= 0) throw new Error(`"${p.name || 'Produto'}" não tem preço definido.`);
        const stock = Number(p.stock) || 0;
        if (stock < quantity) throw new Error(`Stock insuficiente de "${p.name}": só há ${stock}.`);
        const items: TabItem[] = Array.isArray(tabSnap.data()?.items) ? tabSnap.data()!.items : [];
        const item: TabItem = {
          id: `ti-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          productId,
          productName: String(p.name || 'Produto'),
          quantity,
          unitPrice: price,
          totalPrice: round2(price * quantity),
          ...(p.unit ? { unit: String(p.unit) } : {}),
          ...(p.location ? { location: String(p.location) } : {}),
          ...(Number.isFinite(Number(p.cost)) ? { unitCost: Number(p.cost) } : {}),
          addedAt: now(),
          addedByName: name,
        };
        const same = items.find((i) => i.productId === productId && i.unitPrice === price);
        tx.update(prodRef, { stock: stock - quantity, lastUpdated: now() });
        tx.set(db.collection(`companies/${companyId}/stockMovements`).doc(), {
          productId, productName: item.productName, type: 'OUT', quantity, fromLocationId: p.location || 'Principal',
          reason: `Conta aberta de ${tabSnap.data()?.clientName}`, userId: decoded.uid, userName: name, timestamp: admin.firestore.FieldValue.serverTimestamp(),
        });
        const nextItems = same
          ? items.map((i) => (i.id === same.id ? { ...i, quantity: i.quantity + quantity, totalPrice: round2((i.quantity + quantity) * i.unitPrice) } : i))
          : [...items, item];
        tx.update(tabRef, { items: nextItems, updatedAt: now() });
        resultItems = nextItems;
      });
      return NextResponse.json({ success: true, items: resultItems });
    }

    if (action === 'dec') {
      let resultItems: TabItem[] = [];
      await db.runTransaction(async (tx) => {
        const tabSnap = await tx.get(tabRef);
        if (!tabSnap.exists || tabSnap.data()?.status !== 'open') throw new Error('Esta conta já não está aberta.');
        const items: TabItem[] = tabSnap.data()?.items || [];
        const item = items.find((i) => i.id === body.itemId);
        if (!item) throw new Error('Item não encontrado.');
        if (item.quantity <= 1) throw new Error('Para retirar o último, use o lixo e indique o motivo.');
        if (item.dishId) {
          // Cozinha: devolve ao stock o que 1 porção tinha tirado
          const back = round3((Number(item.kitchenDeduct) || 0) / item.quantity);
          await kitchenReturn(tx, item, back, 1, `Menos 1 na conta de ${tabSnap.data()?.clientName}`);
          resultItems = items.map((i) => (i.id === item.id ? { ...i, quantity: i.quantity - 1, totalPrice: round2((i.quantity - 1) * i.unitPrice), kitchenDeduct: round3((Number(i.kitchenDeduct) || 0) - back) } : i));
          tx.update(tabRef, { items: resultItems, updatedAt: now() });
          return;
        }
        const prodRef = db.doc(`companies/${companyId}/products/${item.productId}`);
        const prodSnap = await tx.get(prodRef);
        if (prodSnap.exists) {
          tx.update(prodRef, { stock: (Number(prodSnap.data()?.stock) || 0) + 1, lastUpdated: now() });
          tx.set(db.collection(`companies/${companyId}/stockMovements`).doc(), {
            productId: item.productId, productName: item.productName, type: 'IN', quantity: 1, toLocationId: prodSnap.data()?.location || 'Principal',
            reason: `Menos 1 na conta de ${tabSnap.data()?.clientName}`, userId: decoded.uid, userName: name, timestamp: admin.firestore.FieldValue.serverTimestamp(),
          });
        }
        resultItems = items.map((i) => (i.id === item.id ? { ...i, quantity: i.quantity - 1, totalPrice: round2((i.quantity - 1) * i.unitPrice) } : i));
        tx.update(tabRef, { items: resultItems, updatedAt: now() });
      });
      return NextResponse.json({ success: true, items: resultItems });
    }

    if (action === 'remove') {
      const reason = String(body.reason ?? '').trim().slice(0, 200);
      if (reason.length < 3) return NextResponse.json({ error: 'Indique o motivo.' }, { status: 400 });
      await db.runTransaction(async (tx) => {
        const tabSnap = await tx.get(tabRef);
        if (!tabSnap.exists || tabSnap.data()?.status !== 'open') throw new Error('Esta conta já não está aberta.');
        const items: TabItem[] = tabSnap.data()?.items || [];
        const item = items.find((i) => i.id === body.itemId);
        if (!item) throw new Error('Item não encontrado.');
        if (item.dishId) {
          await kitchenReturn(tx, item, Number(item.kitchenDeduct) || 0, item.quantity, `Item retirado da conta de ${tabSnap.data()?.clientName}: ${reason}`);
          tx.update(tabRef, { items: items.filter((i) => i.id !== item.id), updatedAt: now() });
          return;
        }
        const prodRef = db.doc(`companies/${companyId}/products/${item.productId}`);
        const prodSnap = await tx.get(prodRef);
        if (prodSnap.exists) {
          tx.update(prodRef, { stock: (Number(prodSnap.data()?.stock) || 0) + item.quantity, lastUpdated: now() });
          tx.set(db.collection(`companies/${companyId}/stockMovements`).doc(), {
            productId: item.productId, productName: item.productName, type: 'IN', quantity: item.quantity, toLocationId: prodSnap.data()?.location || 'Principal',
            reason: `Item retirado da conta de ${tabSnap.data()?.clientName}: ${reason}`, userId: decoded.uid, userName: name, timestamp: admin.firestore.FieldValue.serverTimestamp(),
          });
        }
        tx.update(tabRef, { items: items.filter((i) => i.id !== item.id), updatedAt: now() });
      });
      return NextResponse.json({ success: true });
    }

    if (action === 'close') {
      const paymentMethod = String(body.paymentMethod || '');
      if (!PAYMENTS.includes(paymentMethod)) return NextResponse.json({ error: 'Escolha a forma de pagamento.' }, { status: 400 });
      const companyRef = db.doc(`companies/${companyId}`);
      const result = await db.runTransaction(async (tx) => {
        const tabSnap = await tx.get(tabRef);
        const companySnap = await tx.get(companyRef);
        if (!tabSnap.exists || tabSnap.data()?.status !== 'open') throw new Error('Esta conta já não está aberta.');
        const t = tabSnap.data() || {};
        const items: TabItem[] = t.items || [];
        if (items.length === 0) throw new Error('A conta está vazia. Apague-a em vez de fechar.');
        const { guideNumber, saleCounter, numberingUpdate } = nextGuideNumber(companySnap.exists ? companySnap.data() || {} : {}, 'Venda a Dinheiro');
        const closedAt = new Date();
        items.forEach((it, idx) => {
          tx.set(db.collection(`companies/${companyId}/sales`).doc(), {
            date: closedAt.toISOString(), // com hora, como as outras vendas (ordena bem e conta no dia certo de Maputo)
            productId: it.productId,
            productName: it.productName,
            quantity: it.quantity,
            unit: it.unit || 'un',
            unitPrice: it.unitPrice,
            ...(it.unitCost !== undefined ? { unitCost: it.unitCost } : {}),
            subtotal: it.totalPrice,
            totalValue: it.totalPrice,
            amountPaid: it.totalPrice,
            soldBy: name,
            guideNumber,
            location: it.location || 'Principal',
            status: 'Pago',
            documentType: 'Venda a Dinheiro',
            clientName: t.clientName || 'Consumidor Final (Balcão)',
            paymentMethod,
            notes: `Conta aberta (${t.clientName}) — lançado por ${it.addedByName}`,
            transactionId: `tab-${tabId}`,
            ...(it.dishId ? { kitchenFoodId: it.dishId, kitchenDeduct: Number(it.kitchenDeduct) || 0 } : {}),
            timestamp: admin.firestore.FieldValue.serverTimestamp(),
          });
          void idx;
        });
        tx.update(companyRef, { saleCounter, ...numberingUpdate });
        tx.update(tabRef, { status: 'closed', closedAt: closedAt.toISOString(), closedByName: name, paymentMethod, total: tabTotal(items), guideNumber });
        return { guideNumber, total: tabTotal(items) };
      });
      return NextResponse.json({ success: true, ...result });
    }

    if (action === 'toRoom') {
      const stayId = String(body.stayId || '');
      if (!stayId) return NextResponse.json({ error: 'Escolha o quarto.' }, { status: 400 });
      const stayRef = db.doc(`companies/${companyId}/stays/${stayId}`);
      const result = await db.runTransaction(async (tx) => {
        const tabSnap = await tx.get(tabRef);
        const staySnap = await tx.get(stayRef);
        if (!tabSnap.exists || tabSnap.data()?.status !== 'open') throw new Error('Esta conta já não está aberta.');
        if (!staySnap.exists || staySnap.data()?.status !== 'open') throw new Error('Esse quarto já não tem uma estadia aberta.');
        const t = tabSnap.data() || {};
        const s = staySnap.data() || {};
        const items: TabItem[] = t.items || [];
        if (items.length === 0) throw new Error('A conta está vazia.');
        const moved = items.map((it, i) => ({
          id: `cons-${Date.now()}-${i}-${Math.random().toString(36).slice(2, 6)}`,
          ...(it.dishId
            ? { dishId: it.dishId, ...(it.portionId ? { portionId: it.portionId } : {}), kitchenDeduct: Number(it.kitchenDeduct) || 0 }
            : { productId: it.productId }),
          productName: it.productName,
          quantity: it.quantity,
          unitPrice: it.unitPrice,
          totalPrice: it.totalPrice,
          addedAt: it.addedAt,
          addedBy: decoded.uid,
          addedByName: it.addedByName,
          notes: `Conta de ${t.clientName}`,
        }));
        const consumptions = [...(Array.isArray(s.consumptions) ? s.consumptions : []), ...moved];
        const consumptionsSum = consumptions.reduce((sum: number, c: any) => sum + (Number(c.totalPrice) || 0), 0);
        tx.update(stayRef, { consumptions, totalAmountDue: round2((Number(s.totalAmountDue) || 0) + tabTotal(items)), updatedAt: now() });
        tx.update(tabRef, { status: 'transferred', transferredAt: now(), transferredByName: name, stayId, roomName: s.roomName || '', total: tabTotal(items) });
        void consumptionsSum;
        return { roomName: String(s.roomName || ''), total: tabTotal(items) };
      });
      return NextResponse.json({ success: true, ...result });
    }

    return NextResponse.json({ error: 'Ação inválida.' }, { status: 400 });
  } catch (err: any) {
    console.error('Erro nas contas abertas:', err);
    if (isQuotaError(err)) return serverErrorResponse(err, '');
    return NextResponse.json({ error: err?.message || 'Não foi possível processar a conta.' }, { status: 400 });
  }
}
