export const dynamic = 'force-dynamic';

import { NextResponse } from 'next/server';
import { initializeAdmin, verifyIdToken } from '@/lib/firebase-admin';
import { getEmployeeCached } from '@/lib/server-cache';
import { authFailedResponse, serverErrorResponse } from '@/lib/auth-failure';
import { cashDifference, summarizeShiftSales } from '@/lib/shifts';
import { sendShiftCloseEmail } from '@/lib/shift-email-server';

/**
 * Turnos de caixa. A mesma pessoa pode abrir vários (um a seguir ao outro); só há uma caixa aberta de cada vez.
 * GET  ?companyId=…            → { current, lastClosed, otherOpen, window }  (leve: os ecrãs perguntam de tempos a tempos)
 * GET  ?companyId=…&full=1     → + recent e current.live (só Admin/Dono: página Controlo e fecho do turno)
 * POST { companyId, action:'open',  openingCash }
 * POST { companyId, action:'close', countedCash, notes }
 * O servidor calcula o esperado a partir das vendas (nunca confia nos valores do cliente) e guarda tudo em companies/{c}/shifts.
 */
type Ctx = { uid: string; name: string; isManager: boolean; db: FirebaseFirestore.Firestore; companyId: string };

async function authorize(req: Request, companyId: string): Promise<{ error: NextResponse } | Ctx> {
  const decoded = (await verifyIdToken(req)) as { uid: string; email?: string; name?: string; superAdmin?: boolean; companyId?: string } | null;
  if (!decoded) return { error: authFailedResponse(req) };
  if (!companyId) return { error: NextResponse.json({ error: 'Identificador de empresa em falta.' }, { status: 400 }) };
  if (!decoded.superAdmin && companyId !== decoded.companyId) {
    return { error: NextResponse.json({ error: 'Acesso negado a esta empresa.' }, { status: 403 }) };
  }
  const db = initializeAdmin().firestore();
  let name = decoded.name || decoded.email || 'Funcionário';
  let isManager = decoded.superAdmin === true;
  let allowed = isManager;
  if (!allowed) {
    const emp = await getEmployeeCached(db, companyId, decoded.uid);
    if (emp.exists) {
      const d = emp.data() || {};
      name = (d.username as string) || name;
      const role = d.role as string;
      isManager = role === 'Admin' || role === 'Dono';
      allowed = isManager || d.permissions?.rooms === 'write' || d.permissions?.rooms === 'read';
    }
  }
  if (!allowed) return { error: NextResponse.json({ error: 'Sem permissão para turnos.' }, { status: 403 }) };
  return { uid: decoded.uid, name, isManager, db, companyId };
}

const busyMessage = (name: string) => `O turno de ${name} ainda está aberto. Há uma só caixa: ele fecha o turno primeiro (ou o gerente fecha-o) e só depois abre o seu.`;

const iso = (v: any): string | null => {
  if (!v) return null;
  const d = typeof v.toDate === 'function' ? v.toDate() : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

function view(id: string, d: Record<string, any>, isManager: boolean) {
  return {
    id,
    employeeName: d.openedByName || '',
    openedAt: iso(d.openedAt),
    closedAt: iso(d.closedAt),
    status: d.status === 'closed' ? 'closed' : 'open',
    openingCash: Number(d.openingCash) || 0,
    countedCash: isManager ? d.countedCash ?? null : null,
    // contagem às cegas: quem não é gerente/dono nunca recebe o esperado nem a diferença
    expectedCash: isManager ? d.expectedCash ?? null : null,
    difference: isManager ? d.difference ?? null : null,
    totals: isManager ? d.totals || null : null,
    notes: d.notes || '',
  };
}

async function liveTotals(ctx: Ctx, shift: Record<string, any>) {
  const openedAt = (shift.openedAt?.toDate ? shift.openedAt.toDate() : new Date(shift.openedAt)) as Date;
  const admin = initializeAdmin();
  const snap = await ctx.db
    .collection(`companies/${ctx.companyId}/sales`)
    .where('timestamp', '>=', admin.firestore.Timestamp.fromDate(openedAt))
    .limit(2000)
    .get();
  const totals = summarizeShiftSales(snap.docs.map((d) => d.data()), String(shift.openedByName || ''), openedAt, new Date());
  return { totals, ...cashDifference(Number(shift.openingCash) || 0, totals.cash, 0) };
}

async function findOpen(ctx: Ctx) {
  const snap = await ctx.db
    .collection(`companies/${ctx.companyId}/shifts`)
    .where('openedByUid', '==', ctx.uid)
    .where('status', '==', 'open')
    .limit(1)
    .get();
  return snap.empty ? null : snap.docs[0];
}

export async function GET(req: Request) {
  try {
    const params = new URL(req.url).searchParams;
    const companyId = params.get('companyId') || '';
    // Pedido leve (o normal, que os ecrãs fazem de tempos a tempos): sem a lista de turnos nem as vendas do turno.
    // full=1 (página Controlo, janela de fecho do turno): inclui-as. Cada venda e cada turno lido conta para a cota diária.
    const full = params.get('full') === '1';
    const ctx = await authorize(req, companyId);
    if ('error' in ctx) return ctx.error;

    const openDoc = await findOpen(ctx);
    let current = null as null | (ReturnType<typeof view> & { live?: { totals: any; expectedCash: number } });
    if (openDoc) {
      const data = openDoc.data();
      current = view(openDoc.id, data, ctx.isManager);
      if (ctx.isManager && full) {
        const live = await liveTotals(ctx, data);
        current = { ...current, live: { totals: live.totals, expectedCash: live.expectedCash } };
      }
    }
    // há outro turno aberto (uma só caixa): quem não tem turno só vê o nome e a hora, para saber porque não pode abrir
    let otherOpen: { employeeName: string; openedAt: string | null } | null = null;
    let otherOpenData: Record<string, any> | null = null;
    if (!openDoc) {
      const anyOpen = await ctx.db.collection(`companies/${companyId}/shifts`).where('status', '==', 'open').limit(1).get();
      if (!anyOpen.empty) {
        const d = anyOpen.docs[0].data();
        otherOpenData = d;
        otherOpen = { employeeName: String(d.openedByName || ''), openedAt: iso(d.openedAt) };
      }
    }
    // quando esta pessoa fechou o último turno (para o aviso de "acabou de fechar" e para o lembrete não insistir)
    const lastDoc = await ctx.db.doc(`companies/${companyId}/shiftLast/${ctx.uid}`).get();
    const lastClosed = lastDoc.exists && lastDoc.data()?.closedAt ? { closedAt: String(lastDoc.data()!.closedAt) } : null;

    let recent: ReturnType<typeof view>[] | undefined;
    if (ctx.isManager && full) {
      const snap = await ctx.db.collection(`companies/${companyId}/shifts`).orderBy('openedAt', 'desc').limit(30).get();
      recent = snap.docs.map((d) => view(d.id, d.data(), true));
    }
    // a janela de tempo do turno que conta agora: o aberto (da caixa) ou, se não há, o último fechado — para os totais "do turno"
    let window: { from: string; to: string | null; status: 'open' | 'closed' } | null = null;
    const openForWindow = openDoc ? openDoc.data() : otherOpenData;
    if (openForWindow && iso(openForWindow.openedAt)) {
      window = { from: iso(openForWindow.openedAt)!, to: null, status: 'open' };
    } else {
      const lastShifts = await ctx.db.collection(`companies/${companyId}/shifts`).orderBy('openedAt', 'desc').limit(10).get();
      const lastShift = lastShifts.docs.map((d) => d.data()).find((d) => d.status === 'closed' && iso(d.openedAt) && iso(d.closedAt));
      if (lastShift) window = { from: iso(lastShift.openedAt)!, to: iso(lastShift.closedAt), status: 'closed' };
    }
    return NextResponse.json({ current, lastClosed, otherOpen, window, ...(recent ? { recent } : {}) });
  } catch (err) {
    console.error('Erro em GET /api/shifts:', err);
    return serverErrorResponse(err, 'Não foi possível carregar o turno.');
  }
}

export async function POST(req: Request) {
  try {
    const body = await req.json().catch(() => ({}));
    const companyId = String(body.companyId || '');
    const ctx = await authorize(req, companyId);
    if ('error' in ctx) return ctx.error;
    const admin = initializeAdmin();

    if (body.action === 'open') {
      const opening = Number(body.openingCash);
      if (!Number.isFinite(opening) || opening < 0 || opening > 1e9) {
        return NextResponse.json({ error: 'Fundo de caixa inválido.' }, { status: 400 });
      }
      if (await findOpen(ctx)) {
        return NextResponse.json({ error: 'Já tem um turno aberto.' }, { status: 409 });
      }
      // uma só caixa: turnos abertos antes desta regra (sem trinco) também contam
      const legacyOpen = await ctx.db.collection(`companies/${companyId}/shifts`).where('status', '==', 'open').limit(1).get();
      if (!legacyOpen.empty) {
        return NextResponse.json({ error: busyMessage(String(legacyOpen.docs[0].data().openedByName || 'outro colega')) }, { status: 409 });
      }
      const ref = ctx.db.collection(`companies/${companyId}/shifts`).doc();
      const lockRef = ctx.db.doc(`companies/${companyId}/shiftLock/current`);
      await ctx.db.runTransaction(async (tx) => {
        const lockSnap = await tx.get(lockRef);
        let lockedShift: FirebaseFirestore.DocumentSnapshot | null = null;
        if (lockSnap.exists) lockedShift = await tx.get(ctx.db.doc(`companies/${companyId}/shifts/${lockSnap.data()?.shiftId}`));
        if (lockSnap.exists && lockedShift?.exists && lockedShift.data()?.status === 'open') {
          throw Object.assign(new Error(busyMessage(String(lockSnap.data()?.name || 'outro colega'))), { status: 409 });
        }
        tx.set(lockRef, { shiftId: ref.id, uid: ctx.uid, name: ctx.name, openedAt: admin.firestore.FieldValue.serverTimestamp() });
        tx.set(ref, {
          openedByUid: ctx.uid,
          openedByName: ctx.name,
          openedAt: admin.firestore.FieldValue.serverTimestamp(),
          openingCash: opening,
          status: 'open',
          companyId,
        });
      });
      return NextResponse.json({ success: true });
    }

    if (body.action === 'close') {
      const counted = Number(body.countedCash);
      if (!Number.isFinite(counted) || counted < 0 || counted > 1e9) {
        return NextResponse.json({ error: 'Dinheiro contado inválido.' }, { status: 400 });
      }
      let openDoc: FirebaseFirestore.DocumentSnapshot | null;
      if (body.shiftId) {
        // fechar o turno de outra pessoa (esqueceu-se de o fechar): só o gerente ou o dono, a contar a caixa
        const snap = await ctx.db.doc(`companies/${companyId}/shifts/${String(body.shiftId)}`).get();
        openDoc = snap.exists && snap.data()?.status === 'open' ? snap : null;
        if (openDoc && openDoc.data()?.openedByUid !== ctx.uid && !ctx.isManager) {
          return NextResponse.json({ error: 'Só o gerente ou o dono pode fechar o turno de outra pessoa.' }, { status: 403 });
        }
      } else {
        openDoc = await findOpen(ctx);
      }
      if (!openDoc) return NextResponse.json({ error: 'Não tem nenhum turno aberto.' }, { status: 404 });
      const data = openDoc.data()!;
      const live = await liveTotals(ctx, data);
      const { expectedCash, difference } = cashDifference(Number(data.openingCash) || 0, live.totals.cash, counted);
      await openDoc.ref.update({
        status: 'closed',
        closedByUid: ctx.uid,
        closedByName: ctx.name,
        closedAt: admin.firestore.FieldValue.serverTimestamp(),
        countedCash: counted,
        expectedCash,
        difference,
        totals: live.totals,
        notes: String(body.notes || '').slice(0, 500),
      });
      // liberta a caixa para o próximo turno
      const lockRef = ctx.db.doc(`companies/${companyId}/shiftLock/current`);
      const lockSnap = await lockRef.get();
      if (lockSnap.exists && lockSnap.data()?.shiftId === openDoc.id) await lockRef.delete();
      const closedAt = new Date();
      if (data.openedByUid) {
        await ctx.db.doc(`companies/${companyId}/shiftLast/${data.openedByUid}`).set({ closedAt: closedAt.toISOString(), shiftId: openDoc.id });
      }
      await sendShiftCloseEmail(companyId, {
        employee: String(data.openedByName || 'Funcionário'),
        closedBy: ctx.name,
        openedAt: data.openedAt?.toDate ? data.openedAt.toDate() : null,
        closedAt,
        openingCash: Number(data.openingCash) || 0,
        countedCash: counted,
        expectedCash,
        difference,
        totals: live.totals,
        notes: String(body.notes || '').slice(0, 500),
      });
      return NextResponse.json(
        ctx.isManager
          ? { success: true, expectedCash, difference, totals: live.totals }
          : { success: true }
      );
    }

    return NextResponse.json({ error: 'Ação inválida.' }, { status: 400 });
  } catch (err: any) {
    if (err?.status === 409) return NextResponse.json({ error: err.message }, { status: 409 });
    console.error('Erro em POST /api/shifts:', err);
    return serverErrorResponse(err, 'Não foi possível guardar o turno.');
  }
}
