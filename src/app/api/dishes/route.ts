export const dynamic = 'force-dynamic';

import { NextResponse } from 'next/server';
import { initializeAdmin, verifyIdToken } from '@/lib/firebase-admin';
import { authFailedResponse, serverErrorResponse } from '@/lib/auth-failure';
import { getEmployeeCached } from '@/lib/server-cache';
import { sendKitchenLowStockEmail } from '@/lib/kitchen-alert-server';
import { lowStockCrossings, type LowStockItem } from '@/lib/kitchen-report';
import {
  foodFields, normalizeFood, parseStockQty, portionLabel, portionsLeft, round3, sanitizeFoodInput,
  type KitchenFood,
} from '@/lib/dishes';

/**
 * Cozinha (companies/{c}/dishes): alimentos, as porções em que saem e o stock.
 * POST { companyId, action: 'list' }                              → { foods, dishes (porções à venda), canManage, canStock }
 * POST { companyId, action: 'saveFood', id?, name, unit, minStock, portions }   (só o administrador: preços e porções)
 * POST { companyId, action: 'stockIn', id, qty, cost?, notes? }   (entrada: ex. "entraram 20 frangos")
 * POST { companyId, action: 'stockLoss', id, qty, reason }        (quebra: estragado, sobras, correção)
 * POST { companyId, action: 'moves', id }                         → últimos movimentos do alimento
 * POST { companyId, action: 'delete', id }                        (só o administrador)
 * Ver = quem tem Quartos; entradas e quebras = Admin ou Quartos (escrita); alimentos, porções e preços = só Admin.
 * Cada movimento fica em companies/{c}/kitchenMoves (para o histórico e o resumo diário).
 */
export async function POST(req: Request) {
  try {
    const body = await req.json().catch(() => ({}));
    const { companyId, action } = body;
    const decoded = (await verifyIdToken(req)) as { uid: string; superAdmin?: boolean; companyId?: string; name?: string; email?: string } | null;
    if (!decoded) return authFailedResponse(req);
    if (!companyId || typeof companyId !== 'string') return NextResponse.json({ error: 'Identificador de empresa em falta.' }, { status: 400 });
    if (!decoded.superAdmin && companyId !== decoded.companyId) return NextResponse.json({ error: 'Acesso negado a esta empresa.' }, { status: 403 });

    const admin = initializeAdmin();
    const db = admin.firestore();
    let canManage = decoded.superAdmin === true;
    let canStock = canManage;
    let canView = canManage;
    let userName = decoded.name || decoded.email || 'Utilizador';
    if (!canView) {
      const emp = await getEmployeeCached(db, companyId, decoded.uid);
      const d = emp.exists ? emp.data() || {} : {};
      const perm = d.permissions?.rooms;
      userName = d.username || userName;
      canManage = d.role === 'Admin';
      canStock = canManage || perm === 'write';
      canView = canStock || d.role === 'Dono' || perm === 'read';
    }
    if (!canView) return NextResponse.json({ error: 'Sem permissão para ver a cozinha.' }, { status: 403 });

    const col = db.collection(`companies/${companyId}/dishes`);
    const moves = db.collection(`companies/${companyId}/kitchenMoves`);
    const nowIso = () => new Date().toISOString();

    if (action === 'list') {
      const snap = await col.limit(200).get();
      const now = new Date();
      const foods: KitchenFood[] = [];
      const toMigrate: KitchenFood[] = [];
      for (const s of snap.docs) {
        const f = normalizeFood(s.id, s.data(), now);
        if (!f) continue;
        foods.push(f);
        if (f.legacy) toMigrate.push(f);
      }
      // Pratos do dia antigos: passam sozinhos para o formato novo (uma porção, stock = doses de hoje)
      if (toMigrate.length) {
        const batch = db.batch();
        for (const f of toMigrate) batch.set(col.doc(f.id), { ...foodFields(f), migratedAt: nowIso() }, { merge: true });
        await batch.commit().catch((e) => console.error('[dishes] migração', e));
      }
      foods.sort((a, b) => a.name.localeCompare(b.name, 'pt'));
      // Porções à venda (consumos do quarto e ecrãs que vendem): uma linha por porção
      const dishes = foods.flatMap((f) => f.portions.map((p) => ({
        id: `${f.id}:${p.id}`, name: portionLabel(f, p), price: p.price, available: portionsLeft(f.stock, p),
      })));
      return NextResponse.json({
        foods: foods.map((f) => ({ id: f.id, name: f.name, unit: f.unit, stock: f.stock, minStock: f.minStock, portions: f.portions })),
        dishes, canManage, canStock,
      });
    }

    if (action === 'moves') {
      const id = String(body.id || '');
      if (!id) return NextResponse.json({ error: 'Alimento em falta.' }, { status: 400 });
      const snap = await moves.where('foodId', '==', id).limit(60).get();
      const list = snap.docs
        .map((d) => d.data() as Record<string, any>)
        .sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')))
        .slice(0, 30)
        .map((m) => ({
          type: String(m.type || ''), qty: Number(m.qty) || 0, at: String(m.at || ''), byName: String(m.byName || ''),
          ...(m.reason ? { reason: String(m.reason) } : {}),
          ...(m.portionName ? { portionName: String(m.portionName), quantity: Number(m.quantity) || 0 } : {}),
          ...(typeof m.cost === 'number' ? { cost: m.cost } : {}),
          ...(typeof m.stockAfter === 'number' ? { stockAfter: m.stockAfter } : {}),
        }));
      return NextResponse.json({ moves: list });
    }

    if (action === 'stockIn' || action === 'stockLoss') {
      if (!canStock) return NextResponse.json({ error: 'Sem permissão para mexer no stock da cozinha.' }, { status: 403 });
      const id = String(body.id || '');
      let qty: number;
      try { qty = parseStockQty(body.qty); } catch (e: any) { return NextResponse.json({ error: e.message }, { status: 400 }); }
      const isIn = action === 'stockIn';
      const reason = String(body.reason ?? body.notes ?? '').trim().slice(0, 200);
      if (!isIn && reason.length < 3) return NextResponse.json({ error: 'Diga o motivo da quebra (ex.: estragado, sobras de ontem).' }, { status: 400 });
      const cost = body.cost === '' || body.cost == null ? null : Math.round(Number(body.cost) * 100) / 100;
      if (cost !== null && (!Number.isFinite(cost) || cost < 0 || cost > 1e8)) return NextResponse.json({ error: 'Custo inválido.' }, { status: 400 });

      let low: LowStockItem[] = [];
      const result = await db.runTransaction(async (tx) => {
        const ref = col.doc(id);
        const snap = await tx.get(ref);
        const f = snap.exists ? normalizeFood(id, snap.data()) : null;
        if (!f) throw Object.assign(new Error('Alimento não encontrado.'), { http: 404 });
        if (!isIn && qty > f.stock + 1e-9) {
          throw Object.assign(new Error(`Só há ${round3(f.stock)} em stock: não pode tirar ${qty}.`), { http: 400 });
        }
        const stockAfter = round3(isIn ? f.stock + qty : Math.max(0, f.stock - qty));
        low = lowStockCrossings([{ name: f.name, unit: f.unit, minStock: f.minStock, before: f.stock, after: stockAfter }]);
        tx.set(ref, { ...(f.legacy ? foodFields(f) : {}), stock: stockAfter, v: 2, updatedAt: nowIso() }, { merge: true });
        tx.set(moves.doc(), {
          foodId: id, foodName: f.name, unit: f.unit, type: isIn ? 'in' : 'loss', qty, stockAfter,
          ...(reason ? { reason } : {}), ...(isIn && cost !== null ? { cost } : {}),
          by: decoded.uid, byName: userName, at: nowIso(),
        });
        return { stock: stockAfter };
      });
      await sendKitchenLowStockEmail(companyId, low);
      return NextResponse.json({ success: true, ...result });
    }

    if (!canManage) return NextResponse.json({ error: 'Só o administrador pode criar ou alterar alimentos, porções e preços.' }, { status: 403 });

    if (action === 'saveFood') {
      let input;
      try { input = sanitizeFoodInput(body); } catch (e: any) { return NextResponse.json({ error: e.message }, { status: 400 }); }
      if (body.id) {
        const ref = col.doc(String(body.id));
        const snap = await ref.get();
        const f = snap.exists ? normalizeFood(ref.id, snap.data()) : null;
        if (!f) return NextResponse.json({ error: 'Alimento não encontrado.' }, { status: 404 });
        // o stock não muda aqui: só com entradas, quebras e vendas
        await ref.set({ ...input, stock: f.stock, active: true, v: 2, updatedAt: nowIso(), updatedBy: userName }, { merge: true });
        return NextResponse.json({ success: true, id: ref.id });
      }
      const ref = col.doc();
      await ref.set({ ...input, stock: 0, active: true, v: 2, createdAt: nowIso(), updatedAt: nowIso(), updatedBy: userName });
      return NextResponse.json({ success: true, id: ref.id });
    }

    if (action === 'delete') {
      const ref = col.doc(String(body.id || ''));
      if (!(await ref.get()).exists) return NextResponse.json({ error: 'Alimento não encontrado.' }, { status: 404 });
      await ref.update({ deletedAt: nowIso(), active: false, updatedBy: userName });
      return NextResponse.json({ success: true });
    }

    return NextResponse.json({ error: 'Ação inválida. Atualize a página.' }, { status: 400 });
  } catch (err: any) {
    if (err?.http) return NextResponse.json({ error: err.message }, { status: err.http });
    console.error('Erro na cozinha:', err);
    return serverErrorResponse(err, 'Não foi possível processar a cozinha.');
  }
}
