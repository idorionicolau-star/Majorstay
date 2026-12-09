'use client';

import React, { useEffect, useState } from 'react';
import { Check, Clock, PackageCheck, Printer } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useInventory } from '@/context/inventory-context';
import { authedFetch } from '@/lib/api-client';
import { toast } from '@/hooks/use-toast';
import { cn } from '@/lib/utils';
import { ETA_CHOICES, minutesLeft, orderUrgency } from '@/lib/order-alert';
import { stopOrderAlert } from '@/lib/beep';
import { printReceipt } from '@/lib/thermal-receipt';
import { hasKitchenLines, kitchenLines, kitchenTicketDoc } from '@/lib/kitchen-ticket';
import { refreshRoomOrders, useActiveRoomOrders, type RoomOrder } from '@/hooks/use-room-orders';

const hhmm = (iso?: string) => {
  const d = iso ? new Date(iso) : null;
  return d && !Number.isNaN(d.getTime()) ? d.toLocaleTimeString('pt-MZ', { hour: '2-digit', minute: '2-digit' }) : '';
};

/** Quantos pedidos com comida estão por aceitar ou por entregar (para o separador "Pedidos"). */
export function useKitchenOrdersCount(): number {
  const orders = useActiveRoomOrders() ?? [];
  return orders.filter(hasKitchenLines).length;
}

/**
 * Pedidos dos quartos com comida: aceitar (lança na conta e desce o stock), imprimir a senha, marcar entregue.
 * Usa a mesma pergunta partilhada que a receção (não pergunta ao servidor por conta própria).
 */
export function KitchenOrders({ onChanged }: { onChanged: () => void }) {
  const { companyId, canEdit, canView, companyData } = useInventory();
  const canAct = canEdit('rooms');
  const canSee = canView('rooms');
  const all = useActiveRoomOrders();
  const orders = (all ?? []).filter(hasKitchenLines);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [rejectingId, setRejectingId] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [etas, setEtas] = useState<Record<string, number>>({});
  const [, setTick] = useState(0);
  // os minutos que faltam mudam com o relógio (sem perguntar ao servidor)
  useEffect(() => { const t = setInterval(() => setTick((n) => n + 1), 30_000); return () => clearInterval(t); }, []);

  const hotel = String((companyData as { name?: string } | null | undefined)?.name || 'Cozinha');
  const print = (o: RoomOrder) => {
    if (!printReceipt(kitchenTicketDoc(o, hotel))) toast({ variant: 'destructive', title: 'Não foi possível imprimir' });
  };

  const act = async (o: RoomOrder, fn: () => Promise<unknown>, ok: string) => {
    stopOrderAlert();
    setBusyId(o.id);
    try {
      await fn();
      toast({ title: ok });
      return true;
    } catch (e) {
      toast({ variant: 'destructive', title: 'Não foi possível', description: e instanceof Error ? e.message : 'Tente de novo.' });
      return false;
    } finally {
      setBusyId(null);
      await refreshRoomOrders(companyId);
      onChanged();
    }
  };

  const accept = (o: RoomOrder) => {
    const eta = etas[o.id] ?? 20;
    return act(o, () => authedFetch('/api/stays/consumption', 'POST', { companyId, stayId: o.stayId, action: 'add', orderId: o.id, etaMinutes: eta }),
      `${o.roomName}: aceite e lançado na conta. Pronto em ${eta >= 60 ? '1 hora' : `${eta} min`}.`);
  };
  const reject = async (o: RoomOrder) => {
    const ok = await act(o, () => authedFetch('/api/room-orders', 'POST', { companyId, orderId: o.id, action: 'reject', reason }), `${o.roomName}: pedido recusado.`);
    if (ok) { setRejectingId(null); setReason(''); }
  };
  const deliver = (o: RoomOrder) =>
    act(o, () => authedFetch('/api/room-orders', 'POST', { companyId, orderId: o.id, action: 'delivered' }), `${o.roomName}: entregue.`);

  if (!canSee) return <p className="text-sm text-muted-foreground">Sem acesso aos pedidos dos quartos. Peça ao administrador acesso a Quartos.</p>;
  if (all === undefined) return <p className="text-sm text-muted-foreground">A carregar os pedidos...</p>;
  if (orders.length === 0) return <p className="text-sm text-muted-foreground">Sem pedidos de comida dos quartos. Os novos aparecem aqui sozinhos.</p>;

  return (
    <div className="space-y-2">
      {orders.map((o) => {
        const urg = orderUrgency(o);
        const left = minutesLeft(o.etaAt);
        const food = kitchenLines(o.items);
        const others = o.items.length - food.length;
        const busy = busyId === o.id;
        return (
          <div key={o.id} className={cn('rounded-2xl border p-3 space-y-2', urg !== 'ok' && 'border-rose-400')}>
            <div className="flex items-center justify-between gap-2">
              <p className="font-extrabold">{o.roomName}</p>
              <span className="text-xs text-muted-foreground">pedido às {hhmm(o.createdAt)}</span>
            </div>
            {o.status === 'pending' ? (
              <p className={cn('text-[11px] font-bold', urg === 'accept-late' ? 'text-rose-600' : 'text-amber-600')}>
                {urg === 'accept-late' ? 'À espera há mais de 3 minutos — aceite ou recuse.' : 'Por aceitar'}
              </p>
            ) : (
              <p className={cn('flex items-center gap-1 text-[11px] font-bold', urg === 'delivery-late' ? 'text-rose-600' : 'text-emerald-700 dark:text-emerald-400')}>
                <Clock className="h-3.5 w-3.5" />
                {left === null ? 'A preparar' : urg !== 'delivery-late' ? `A preparar — pronto em ${Math.max(left, 0)} min (${hhmm(o.etaAt)})` : `Atrasado há ${Math.max(1, -left)} min — era para as ${hhmm(o.etaAt)}`}
              </p>
            )}
            <ul className="space-y-1">
              {food.map((l, i) => (
                <li key={`${l.productId}-${i}`}>
                  <p className="text-base font-bold">{l.quantity}× {l.productName}</p>
                  {l.notes && <p className="text-xs italic text-amber-700 dark:text-amber-300">Obs: {l.notes}</p>}
                </li>
              ))}
            </ul>
            {others > 0 && <p className="text-[11px] text-muted-foreground">+ {others} item(ns) do bar (não é da cozinha)</p>}
            {o.notes && <p className="text-xs rounded-lg bg-muted p-1.5">Nota do quarto: {o.notes}</p>}

            {o.status === 'confirmed' ? (
              <div className="grid grid-cols-2 gap-2">
                <Button type="button" variant="outline" className="h-10 rounded-xl text-xs gap-1.5" onClick={() => print(o)}>
                  <Printer className="h-3.5 w-3.5" /> Imprimir senha
                </Button>
                <Button type="button" className="h-10 rounded-xl text-xs font-bold bg-sky-600 hover:bg-sky-700 text-white gap-1.5" disabled={busy || !canAct} onClick={() => deliver(o)}>
                  <PackageCheck className="h-3.5 w-3.5" /> {busy ? 'A guardar...' : 'Entregue'}
                </Button>
              </div>
            ) : !canAct ? (
              <p className="text-xs text-muted-foreground">À espera que a receção aceite.</p>
            ) : rejectingId === o.id ? (
              <div className="space-y-2">
                <Input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Motivo (ex.: acabou o frango)" className="h-10 text-base sm:text-sm" />
                <div className="grid grid-cols-2 gap-2">
                  <Button type="button" variant="outline" className="h-10 rounded-xl text-xs" disabled={busy} onClick={() => { setRejectingId(null); setReason(''); }}>Voltar</Button>
                  <Button type="button" className="h-10 rounded-xl text-xs bg-rose-600 hover:bg-rose-700 text-white" disabled={busy} onClick={() => reject(o)}>Recusar pedido</Button>
                </div>
              </div>
            ) : (
              <>
                <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                  <span className="font-semibold text-muted-foreground">Pronto em:</span>
                  {ETA_CHOICES.map((m) => (
                    <button key={m} type="button" onClick={() => setEtas((p) => ({ ...p, [o.id]: m }))}
                      className={cn('h-7 rounded-full px-2.5 font-bold border', (etas[o.id] ?? 20) === m ? 'bg-emerald-600 text-white border-emerald-600' : 'bg-background text-muted-foreground')}>
                      {m >= 60 ? '1 h' : `${m} min`}
                    </button>
                  ))}
                </div>
                <div className="grid grid-cols-[1fr_auto] gap-2">
                  <Button type="button" className="h-10 rounded-xl text-xs font-bold bg-emerald-600 hover:bg-emerald-700 text-white gap-1.5" disabled={busy} onClick={() => accept(o)}>
                    <Check className="h-3.5 w-3.5" /> {busy ? 'A lançar...' : 'Aceitar e lançar na conta'}
                  </Button>
                  <Button type="button" variant="outline" className="h-10 rounded-xl text-xs text-rose-600" disabled={busy} onClick={() => setRejectingId(o.id)}>Recusar</Button>
                </div>
              </>
            )}
          </div>
        );
      })}
    </div>
  );
}
