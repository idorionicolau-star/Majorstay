'use client';

import React, { useMemo, useState } from 'react';
import { Minus, Plus, Trash2, BedDouble, Check } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { useInventory } from '@/context/inventory-context';
import { useRooms } from '@/context/rooms-context';
import { authedFetch } from '@/lib/api-client';
import { toast } from '@/hooks/use-toast';
import { formatCurrency } from '@/lib/utils';
import { itemsSummary, saleLines } from '@/lib/sale-summary';
import { OpenTabs } from '@/components/pos/open-tabs';
import type { DayDish } from '@/hooks/use-dishes';

const PAYMENTS = ['Numerário', 'M-Pesa', 'e-Mola', 'Transferência', 'POS / Cartão'];
type Line = { id: string; name: string; price: number; qty: number };

/**
 * Vender na Cozinha: escolher as porções, cobrar logo (quem come e paga) ou lançar num quarto;
 * e as contas abertas, que são as mesmas do Lounge (quem come e bebe paga uma vez).
 * Preço e stock são sempre os do servidor.
 */
export function KitchenSell({ dishes, onChanged }: { dishes: DayDish[]; onChanged: () => void }) {
  const { companyId, canEdit, triggerEmailAlert, user } = useInventory();
  const { openStays, addStayConsumptionsBulk } = useRooms();
  const canSell = canEdit('sales');
  const canRoom = canEdit('rooms');
  const [lines, setLines] = useState<Line[]>([]);
  const [payment, setPayment] = useState(PAYMENTS[0]);
  const [stayId, setStayId] = useState('');
  const [busy, setBusy] = useState(false);

  const total = useMemo(() => Math.round(lines.reduce((t, l) => t + l.qty * l.price, 0) * 100) / 100, [lines]);
  const availableOf = (id: string) => dishes.find((d) => d.id === id)?.available ?? 0;

  const add = (d: DayDish) => {
    setLines((prev) => {
      const ex = prev.find((l) => l.id === d.id);
      if (ex) {
        if (ex.qty >= d.available) { toast({ title: `Só há ${d.available} de "${d.name}"` }); return prev; }
        return prev.map((l) => (l.id === d.id ? { ...l, qty: l.qty + 1 } : l));
      }
      return [...prev, { id: d.id, name: d.name, price: d.price, qty: 1 }];
    });
  };
  const change = (id: string, delta: number) =>
    setLines((prev) => prev.flatMap((l) => {
      if (l.id !== id) return [l];
      const qty = l.qty + delta;
      if (qty <= 0) return [];
      if (qty > availableOf(id)) { toast({ title: `Só há ${availableOf(id)} de "${l.name}"` }); return [l]; }
      return [{ ...l, qty }];
    }));

  const charge = async () => {
    if (!companyId || lines.length === 0) return;
    setBusy(true);
    try {
      const r = await authedFetch('/api/tabs', 'POST', {
        companyId, action: 'quickSale', paymentMethod: payment,
        items: lines.map((l) => ({ productId: `dish:${l.id}`, quantity: l.qty })),
      });
      toast({ title: 'Venda registada', description: `${formatCurrency(r.total ?? total)} · ${payment}` });
      // o mesmo aviso (feed, push, email) que o caixa normal envia
      try {
        await triggerEmailAlert({
          type: 'SALE', clientName: 'Consumidor Final (Balcão)', soldBy: user?.username || '', paymentMethod: payment,
          productName: itemsSummary(lines.map((l) => l.name)),
          items: saleLines(lines.map((l) => ({ productName: l.name, quantity: l.qty, unit: 'un', totalValue: l.qty * l.price }))),
          totalValue: r.total ?? total, guideNumber: r.guideNumber, location: 'Cozinha',
        });
      } catch { /* o aviso nunca impede a venda */ }
      setLines([]);
      onChanged();
    } catch (e) {
      toast({ variant: 'destructive', title: 'A venda não foi registada', description: e instanceof Error ? e.message : undefined });
      onChanged();
    } finally {
      setBusy(false);
    }
  };

  const toRoom = async () => {
    if (!stayId || lines.length === 0) return;
    setBusy(true);
    try {
      await addStayConsumptionsBulk(stayId, lines.map((l) => ({ productId: `dish:${l.id}`, productName: l.name, quantity: l.qty, unitPrice: l.price })));
      setLines([]); setStayId('');
      onChanged();
    } catch (e) {
      toast({ variant: 'destructive', title: 'Não foi possível lançar no quarto', description: e instanceof Error ? e.message : undefined });
      onChanged();
    } finally {
      setBusy(false);
    }
  };

  if (!canSell && !canRoom) {
    return <p className="text-sm text-muted-foreground">Não tem permissão para vender. Peça ao administrador acesso a Vendas.</p>;
  }

  return (
    <div className="space-y-4">
      {dishes.length === 0 ? (
        <p className="text-sm text-muted-foreground">Ainda não há pratos à venda. O administrador cria os alimentos e as porções em &quot;Stock&quot;.</p>
      ) : (
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
          {dishes.map((d) => (
            <button key={d.id} type="button" disabled={d.available <= 0 || busy} onClick={() => add(d)}
              className="rounded-2xl border p-3 text-left active:scale-95 disabled:opacity-40">
              <p className="font-bold text-sm leading-tight">{d.name}</p>
              <p className="text-sm">{formatCurrency(d.price)}</p>
              <p className="text-[11px] text-muted-foreground">{d.available > 0 ? `saem ${d.available}` : 'Esgotado'}</p>
            </button>
          ))}
        </div>
      )}

      {lines.length > 0 && (
        <div className="rounded-2xl border p-3 space-y-2">
          {lines.map((l) => (
            <div key={l.id} className="flex items-center justify-between gap-2 text-sm">
              <span className="min-w-0 truncate">{l.name}</span>
              <span className="flex items-center gap-1.5 shrink-0">
                <button type="button" aria-label="Menos um" className="h-9 w-9 rounded-full border flex items-center justify-center" onClick={() => change(l.id, -1)}>{l.qty > 1 ? <Minus className="h-4 w-4" /> : <Trash2 className="h-4 w-4 text-rose-600" />}</button>
                <b className="w-6 text-center tabular-nums">{l.qty}</b>
                <button type="button" aria-label="Mais um" className="h-9 w-9 rounded-full border flex items-center justify-center" onClick={() => change(l.id, 1)}><Plus className="h-4 w-4" /></button>
                <span className="w-24 text-right tabular-nums">{formatCurrency(l.qty * l.price)}</span>
              </span>
            </div>
          ))}
          <div className="flex justify-between border-t pt-2 font-bold"><span>Total</span><span>{formatCurrency(total)}</span></div>

          {canSell && (
            <div className="grid grid-cols-2 gap-2">
              <Select value={payment} onValueChange={setPayment}>
                <SelectTrigger className="h-11 rounded-2xl"><SelectValue /></SelectTrigger>
                <SelectContent>{PAYMENTS.map((p) => <SelectItem key={p} value={p}>{p}</SelectItem>)}</SelectContent>
              </Select>
              <Button className="h-11 rounded-2xl bg-emerald-600 hover:bg-emerald-700 text-white" disabled={busy} onClick={charge}>
                <Check className="h-4 w-4 mr-1" /> Cobrar {formatCurrency(total)}
              </Button>
            </div>
          )}
          {canRoom && openStays.length > 0 && (
            <div className="grid grid-cols-2 gap-2">
              <Select value={stayId} onValueChange={setStayId}>
                <SelectTrigger className="h-11 rounded-2xl"><SelectValue placeholder="Quarto…" /></SelectTrigger>
                <SelectContent>{openStays.map((s) => <SelectItem key={s.id} value={s.id}>{s.roomName}</SelectItem>)}</SelectContent>
              </Select>
              <Button variant="outline" className="h-11 rounded-2xl gap-1" disabled={busy || !stayId} onClick={toRoom}>
                <BedDouble className="h-4 w-4" /> Lançar no quarto
              </Button>
            </div>
          )}
        </div>
      )}

      {canSell && <OpenTabs kitchenItems={dishes} onChanged={onChanged} />}
    </div>
  );
}
