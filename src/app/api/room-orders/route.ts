export const dynamic = 'force-dynamic';

import { NextResponse } from 'next/server';
import { initializeAdmin, verifyIdToken } from '@/lib/firebase-admin';
import { getEmployeeCached } from '@/lib/server-cache';
import { authFailedResponse, serverErrorResponse } from '@/lib/auth-failure';

/**
 * Pedidos de bar feitos pelos hóspedes (roomOrders).
 * GET  ?companyId=…                       → pedidos pendentes (precisa de permissão de leitura em Quartos)
 * POST { companyId, orderId, action:'reject', reason } → recusa um pedido pendente (permissão de escrita em Quartos)
 * A confirmação (lançar na conta da estadia) faz-se em /api/stays/consumption com `orderId`, de forma atómica.
 */
type AuthOk = { decoded: { uid: string }; employeeName: string; db: FirebaseFirestore.Firestore };

async function authorize(req: Request, companyId: string, level: 'read' | 'write'): Promise<{ error: NextResponse } | AuthOk> {
  const decoded = (await verifyIdToken(req)) as { uid: string; email?: string; name?: string; superAdmin?: boolean; companyId?: string } | null;
  if (!decoded) return { error: authFailedResponse(req) };
  if (!companyId) return { error: NextResponse.json({ error: 'Identificador de empresa em falta.' }, { status: 400 }) };
  if (!decoded.superAdmin && companyId !== decoded.companyId) {
    return { error: NextResponse.json({ error: 'Acesso negado a esta empresa.' }, { status: 403 }) };
  }
  const db = initializeAdmin().firestore();
  let employeeName = decoded.name || decoded.email || 'Funcionário';
  let allowed = decoded.superAdmin === true;
  if (!allowed) {
    const emp = await getEmployeeCached(db, companyId, decoded.uid);
    if (emp.exists) {
      const d = emp.data() || {};
      employeeName = (d.username as string) || employeeName;
      const role = d.role as string;
      const perm = d.permissions?.rooms;
      allowed =
        role === 'Admin' ||
        (role === 'Dono' && level === 'read') ||
        perm === 'write' ||
        d.permissions?.['raw-materials'] === 'write' || // cozinha: assume e entrega os pedidos
        (level === 'read' && perm === 'read');
    }
  }
  if (!allowed) return { error: NextResponse.json({ error: 'Sem permissão para gerir pedidos dos quartos.' }, { status: 403 }) };
  return { decoded, employeeName, db };
}

export async function GET(req: Request) {
  try {
    const url = new URL(req.url);
    const companyId = url.searchParams.get('companyId') || '';
    const statusParam = url.searchParams.get('status') || 'pending';
    const auth = await authorize(req, companyId, 'read');
    if ('error' in auth) return auth.error;

    // 'active' = ainda não terminados: por aceitar (pending) e aceites mas por entregar (confirmed)
    const base = auth.db.collection(`companies/${companyId}/roomOrders`);
    const snap = await (statusParam === 'active'
      ? base.where('status', 'in', ['pending', 'confirmed'])
      : base.where('status', '==', statusParam)
    )
      .limit(50)
      .get();
    const orders = snap.docs
      .map((d) => ({ id: d.id, ...(d.data() as Record<string, unknown>) }))
      .sort((a: any, b: any) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
    return NextResponse.json({ orders });
  } catch (err) {
    console.error('Erro em GET /api/room-orders:', err);
    return serverErrorResponse(err, 'Erro ao carregar os pedidos.');
  }
}

export async function POST(req: Request) {
  try {
    const body = await req.json().catch(() => ({}));
    const companyId = typeof body.companyId === 'string' ? body.companyId : '';
    const orderId = typeof body.orderId === 'string' ? body.orderId : '';
    const action = body.action;
    const reason = typeof body.reason === 'string' ? body.reason.trim() : '';

    if (!orderId || (action !== 'reject' && action !== 'preparing' && action !== 'delivered')) {
      return NextResponse.json({ error: 'Pedido inválido.' }, { status: 400 });
    }
    const auth = await authorize(req, companyId, 'write');
    if ('error' in auth) return auth.error;

    const ref = auth.db.doc(`companies/${companyId}/roomOrders/${orderId}`);

    if (action === 'delivered') {
      const snap = await ref.get();
      if (!snap.exists) return NextResponse.json({ error: 'Pedido não encontrado.' }, { status: 404 });
      if (snap.data()?.status !== 'confirmed') return NextResponse.json({ error: 'Este pedido não está a aguardar entrega.' }, { status: 409 });
      await ref.update({
        status: 'delivered',
        deliveredAt: new Date().toISOString(),
        deliveredBy: auth.decoded.uid,
        deliveredByName: auth.employeeName,
      });
      return NextResponse.json({ success: true, status: 'delivered' });
    }

    if (action === 'preparing') {
      const snap = await ref.get();
      if (!snap.exists) return NextResponse.json({ error: 'Pedido não encontrado.' }, { status: 404 });
      if (snap.data()?.status !== 'pending') return NextResponse.json({ error: 'Este pedido já não está pendente.' }, { status: 409 });
      await ref.update({
        status: 'preparing',
        preparingAt: new Date().toISOString(),
        preparingBy: auth.decoded.uid,
        preparingByName: auth.employeeName,
      });
      return NextResponse.json({ success: true, status: 'preparing' });
    }

    const result = await auth.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return { status: 404, error: 'Pedido não encontrado.' };
      const currentStatus = snap.data()?.status;
      if (currentStatus !== 'pending' && currentStatus !== 'preparing') return { status: 409, error: 'Este pedido já foi tratado.' };
      tx.update(ref, {
        status: 'rejected',
        rejectReason: reason,
        resolvedAt: new Date().toISOString(),
        resolvedBy: auth.decoded.uid,
        resolvedByName: auth.employeeName,
      });
      return { status: 200 };
    });
    if (result.status !== 200) {
      return NextResponse.json({ error: (result as any).error }, { status: result.status });
    }
    return NextResponse.json({ success: true });
  } catch (err) {
    console.error('Erro em POST /api/room-orders:', err);
    return serverErrorResponse(err, 'Erro ao processar o pedido.');
  }
}
