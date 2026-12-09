'use client';

import React, { useState } from 'react';
import { ChefHat, Plus, Pencil, Trash2, PackagePlus, PackageMinus, History, AlertTriangle } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter, DialogDescription } from '@/components/ui/dialog';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { useDishes } from '@/hooks/use-dishes';
import { useInventory } from '@/context/inventory-context';
import { KitchenSell } from '@/components/kitchen/kitchen-sell';
import { KitchenOrders, useKitchenOrdersCount } from '@/components/kitchen/kitchen-orders';
import { formatCurrency } from '@/lib/utils';
import { toast } from '@/hooks/use-toast';
import {
  KITCHEN_UNITS, formatStock, isLowStock, portionsLeft, round3,
  type KitchenFood, type KitchenUnit,
} from '@/lib/dishes';

type PortionDraft = { id?: string; name: string; price: string; deduct: string };
type Move = { type: string; qty: number; at: string; byName: string; reason?: string; portionName?: string; quantity?: number; cost?: number; stockAfter?: number };

const PRESETS: Record<KitchenUnit, PortionDraft[]> = {
  un: [{ name: 'Inteiro', price: '', deduct: '1' }, { name: 'Meio', price: '', deduct: '0.5' }, { name: 'Dose', price: '', deduct: '0.25' }],
  prato: [{ name: 'Prato', price: '', deduct: '1' }],
  kg: [{ name: 'Dose', price: '', deduct: '0.25' }],
};
const MOVE_LABEL: Record<string, string> = { in: 'Entrada', loss: 'Quebra', sale: 'Venda', return: 'Devolvido' };
const num = (v: string) => Number(String(v).replace(',', '.'));
const unitWord = (u: KitchenUnit) => (u === 'un' ? 'unidades' : u === 'kg' ? 'kg' : 'pratos');
const when = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString('pt-PT', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
};

/**
 * Cozinha: o mapa dos alimentos (Frango, Arroz, Porco...), as porções em que saem e o stock.
 * Entradas e quebras: quem trabalha na receção/cozinha. Alimentos, porções e preços: só o administrador.
 */
export default function CozinhaPage() {
  const { foods, dishes, canManage, canStock, loading, act, reload } = useDishes();
  const { canEdit } = useInventory();
  const canSellHere = canEdit('sales') || canEdit('rooms');
  // Vender (porções, cobrar, quarto, contas abertas), Pedidos (dos quartos, com comida) ou Stock (alimentos, entradas, quebras)
  const [view, setView] = useState<'vender' | 'pedidos' | 'stock'>('vender');
  const showSell = view === 'vender' && canSellHere;
  const showOrders = view === 'pedidos' && canSellHere;
  const ordersCount = useKitchenOrdersCount();
  const [busy, setBusy] = useState(false);

  // editor do alimento (administrador)
  const [editing, setEditing] = useState<KitchenFood | 'new' | null>(null);
  const [fName, setFName] = useState('');
  const [fUnit, setFUnit] = useState<KitchenUnit>('un');
  const [fMin, setFMin] = useState('');
  const [fPortions, setFPortions] = useState<PortionDraft[]>([]);

  // entrada / quebra
  const [stockOp, setStockOp] = useState<{ food: KitchenFood; kind: 'in' | 'loss' } | null>(null);
  const [sQty, setSQty] = useState('');
  const [sCost, setSCost] = useState('');
  const [sReason, setSReason] = useState('');

  // histórico
  const [historyOf, setHistoryOf] = useState<KitchenFood | null>(null);
  const [moves, setMoves] = useState<Move[] | null>(null);

  const run = async (body: Record<string, unknown>, ok: string) => {
    setBusy(true);
    try {
      await act(body);
      toast({ title: ok });
      return true;
    } catch (e) {
      toast({ variant: 'destructive', title: 'Não foi possível guardar', description: e instanceof Error ? e.message : undefined });
      return false;
    } finally {
      setBusy(false);
    }
  };

  const openEditor = (f: KitchenFood | 'new') => {
    setEditing(f);
    if (f === 'new') {
      setFName(''); setFUnit('un'); setFMin(''); setFPortions(PRESETS.un.map((p) => ({ ...p })));
    } else {
      setFName(f.name); setFUnit(f.unit); setFMin(f.minStock ? String(f.minStock) : '');
      setFPortions(f.portions.map((p) => ({ id: p.id, name: p.name, price: String(p.price), deduct: String(p.deduct) })));
    }
  };

  const changeUnit = (u: KitchenUnit) => {
    setFUnit(u);
    // alimento novo, ainda sem preços: propõe as porções típicas desta forma de contar
    if (editing === 'new' && fPortions.every((p) => p.price === '')) setFPortions(PRESETS[u].map((p) => ({ ...p })));
  };

  const saveFood = async () => {
    const ok = await run({
      action: 'saveFood',
      ...(editing && editing !== 'new' ? { id: editing.id } : {}),
      name: fName, unit: fUnit, minStock: fMin.trim() === '' ? 0 : num(fMin),
      portions: fPortions.map((p) => ({ ...(p.id ? { id: p.id } : {}), name: p.name, price: num(p.price), deduct: num(p.deduct) })),
    }, editing === 'new' ? 'Alimento criado' : 'Alimento atualizado');
    if (ok) setEditing(null);
  };

  const openStock = (food: KitchenFood, kind: 'in' | 'loss') => {
    setStockOp({ food, kind }); setSQty(''); setSCost(''); setSReason('');
  };

  const saveStock = async () => {
    if (!stockOp) return;
    const isIn = stockOp.kind === 'in';
    const ok = await run({
      action: isIn ? 'stockIn' : 'stockLoss', id: stockOp.food.id, qty: num(sQty),
      ...(isIn && sCost.trim() !== '' ? { cost: num(sCost) } : {}),
      ...(sReason.trim() ? { reason: sReason.trim() } : {}),
    }, isIn ? 'Entrada registada' : 'Quebra registada');
    if (ok) setStockOp(null);
  };

  const openHistory = async (food: KitchenFood) => {
    setHistoryOf(food); setMoves(null);
    try {
      const r = await act({ action: 'moves', id: food.id });
      setMoves(Array.isArray(r?.moves) ? r.moves : []);
    } catch {
      setMoves([]);
    }
  };

  const low = foods.filter(isLowStock);
  const qtyAfter = stockOp && Number.isFinite(num(sQty)) && num(sQty) > 0
    ? round3(stockOp.kind === 'in' ? stockOp.food.stock + num(sQty) : stockOp.food.stock - num(sQty))
    : null;

  return (
    <div className="mx-auto max-w-2xl p-4 space-y-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-xl font-extrabold flex items-center gap-2"><ChefHat className="h-5 w-5" /> Cozinha</h1>
          <p className="text-xs text-muted-foreground">Os alimentos, as porções em que saem e o que há em stock. Cada venda desconta sozinha (ex.: meio frango tira 0,5).</p>
        </div>
        {canManage && view === 'stock' && (
          <Button onClick={() => openEditor('new')} className="rounded-full shrink-0"><Plus className="h-4 w-4 mr-1" /> Novo alimento</Button>
        )}
      </div>

      {canSellHere && (
        <div role="tablist" className="grid grid-cols-3 gap-1 rounded-full bg-muted p-1">
          {(['vender', 'pedidos', 'stock'] as const).map((v) => (
            <button key={v} role="tab" aria-selected={view === v} onClick={() => setView(v)}
              className={`h-10 rounded-full text-sm font-bold ${view === v ? 'bg-background shadow-sm' : 'text-muted-foreground'}`}>
              {v === 'vender' ? 'Vender' : v === 'pedidos' ? `Pedidos${ordersCount ? ` (${ordersCount})` : ''}` : 'Stock'}
            </button>
          ))}
        </div>
      )}

      {low.length > 0 && (
        <div role="status" className="flex items-start gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-sm">
          <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5 text-amber-600" />
          <p><b>A acabar:</b> {low.map((f) => `${f.name} (${formatStock(f.stock, f.unit)})`).join(' · ')}</p>
        </div>
      )}

      {showSell && <KitchenSell dishes={dishes} onChanged={reload} />}
      {showOrders && <KitchenOrders onChanged={reload} />}

      {!showSell && !showOrders && <>
      {loading && foods.length === 0 ? <p className="text-sm text-muted-foreground">A carregar...</p> : null}
      {!loading && foods.length === 0 && (
        <p className="text-sm text-muted-foreground">Ainda não há alimentos. {canManage ? 'Crie o primeiro em "Novo alimento" (ex.: Frango, com Inteiro, Meio e Dose).' : 'O administrador cria os alimentos e os preços.'}</p>
      )}

      <div className="space-y-2">
        {foods.map((f) => {
          const out = f.stock <= 0;
          return (
            <div key={f.id} className="rounded-2xl border p-3 space-y-2">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="font-bold truncate">{f.name}</p>
                  {out ? <p className="text-[11px] font-bold text-rose-600">Esgotado</p>
                    : isLowStock(f) ? <p className="text-[11px] font-bold text-amber-600">A acabar</p> : null}
                </div>
                <div className="text-right shrink-0">
                  <p className="text-xl font-black tabular-nums leading-none">{f.stock.toLocaleString('pt-PT', { maximumFractionDigits: 3 })}</p>
                  <p className="text-[11px] text-muted-foreground">{unitWord(f.unit)} em stock</p>
                </div>
              </div>

              <div className="flex flex-wrap gap-1.5">
                {f.portions.map((p) => (
                  <span key={p.id} className="rounded-lg bg-muted px-2 py-1 text-xs">
                    <b>{p.name}</b> · {formatCurrency(p.price)} · <span className="text-muted-foreground">saem {portionsLeft(f.stock, p)}</span>
                  </span>
                ))}
              </div>

              <div className="flex flex-wrap gap-1.5">
                {canStock && (
                  <>
                    <Button size="sm" className="h-9 rounded-full" disabled={busy} onClick={() => openStock(f, 'in')}><PackagePlus className="h-4 w-4 mr-1" /> Entrada</Button>
                    <Button size="sm" variant="outline" className="h-9 rounded-full" disabled={busy || out} onClick={() => openStock(f, 'loss')}><PackageMinus className="h-4 w-4 mr-1" /> Quebra</Button>
                  </>
                )}
                <Button size="sm" variant="ghost" className="h-9 rounded-full" onClick={() => openHistory(f)}><History className="h-4 w-4 mr-1" /> Histórico</Button>
                {canManage && (
                  <Button size="sm" variant="ghost" className="h-9 rounded-full" onClick={() => openEditor(f)}><Pencil className="h-4 w-4 mr-1" /> Editar</Button>
                )}
              </div>
            </div>
          );
        })}
      </div>

      </>}

      {/* Alimento: nome, como se conta, mínimo e porções (só o administrador) */}
      <Dialog open={editing !== null} onOpenChange={(o) => !o && setEditing(null)}>
        <DialogContent className="max-w-md rounded-3xl max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{editing === 'new' ? 'Novo alimento' : 'Editar alimento'}</DialogTitle>
            <DialogDescription>O stock muda só com entradas, quebras e vendas.</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="foodName">Nome</Label>
              <Input id="foodName" value={fName} onChange={(e) => setFName(e.target.value)} placeholder="Ex: Frango" />
            </div>
            <div className="space-y-1.5">
              <Label>Como se conta o stock</Label>
              <Select value={fUnit} onValueChange={(v) => changeUnit(v as KitchenUnit)}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  {KITCHEN_UNITS.map((u) => <SelectItem key={u.value} value={u.value}>{u.label}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="foodMin">Avisar quando ficar com ({unitWord(fUnit)})</Label>
              <Input id="foodMin" inputMode="decimal" value={fMin} onChange={(e) => setFMin(e.target.value)} placeholder="Ex: 3 (vazio = sem aviso)" />
            </div>

            <div className="space-y-2">
              <Label>Porções (como sai para o cliente)</Label>
              {fPortions.map((p, i) => (
                <div key={i} className="grid grid-cols-[1fr_5.5rem_5rem_auto] gap-1.5 items-end">
                  <div>
                    {i === 0 && <span className="text-[10px] text-muted-foreground">Nome</span>}
                    <Input aria-label={`Nome da porção ${i + 1}`} value={p.name} onChange={(e) => setFPortions((l) => l.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))} placeholder="Ex: Meio" />
                  </div>
                  <div>
                    {i === 0 && <span className="text-[10px] text-muted-foreground">Preço (MT)</span>}
                    <Input aria-label={`Preço da porção ${i + 1}`} inputMode="decimal" value={p.price} onChange={(e) => setFPortions((l) => l.map((x, j) => (j === i ? { ...x, price: e.target.value } : x)))} placeholder="650" />
                  </div>
                  <div>
                    {i === 0 && <span className="text-[10px] text-muted-foreground">Tira ({fUnit === 'un' ? 'un' : fUnit === 'kg' ? 'kg' : 'pratos'})</span>}
                    <Input aria-label={`Quanto a porção ${i + 1} tira do stock`} inputMode="decimal" value={p.deduct} onChange={(e) => setFPortions((l) => l.map((x, j) => (j === i ? { ...x, deduct: e.target.value } : x)))} placeholder="0.5" />
                  </div>
                  <Button size="icon" variant="ghost" className="h-10 w-10 text-rose-600" aria-label={`Tirar a porção ${i + 1}`} disabled={fPortions.length <= 1} onClick={() => setFPortions((l) => l.filter((_, j) => j !== i))}><Trash2 className="h-4 w-4" /></Button>
                </div>
              ))}
              <Button size="sm" variant="outline" className="rounded-full" disabled={fPortions.length >= 12} onClick={() => setFPortions((l) => [...l, { name: '', price: '', deduct: '1' }])}><Plus className="h-4 w-4 mr-1" /> Porção</Button>
              <p className="text-[11px] text-muted-foreground">Ex.: Frango em unidades — Inteiro tira 1, Meio 0,5, Dose 0,25.</p>
            </div>
          </div>
          <DialogFooter className="gap-2 sm:justify-between">
            {editing && editing !== 'new' ? (
              <Button variant="ghost" className="text-rose-600" disabled={busy} onClick={async () => {
                if (!window.confirm(`Apagar "${editing.name}"? Deixa de aparecer para venda.`)) return;
                if (await run({ action: 'delete', id: editing.id }, 'Alimento apagado')) setEditing(null);
              }}><Trash2 className="h-4 w-4 mr-1" /> Apagar</Button>
            ) : <span />}
            <Button onClick={saveFood} disabled={busy} className="rounded-full">Guardar</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Entrada / quebra */}
      <Dialog open={stockOp !== null} onOpenChange={(o) => !o && setStockOp(null)}>
        <DialogContent className="max-w-sm rounded-3xl">
          <DialogHeader>
            <DialogTitle>{stockOp?.kind === 'in' ? 'Entrada' : 'Quebra'}: {stockOp?.food.name}</DialogTitle>
            <DialogDescription>
              {stockOp ? `Há ${formatStock(stockOp.food.stock, stockOp.food.unit)}.` : ''}
              {stockOp?.kind === 'loss' ? ' A quebra tira do stock o que se estragou, sobrou ou foi contado a mais.' : ''}
            </DialogDescription>
          </DialogHeader>
          {stockOp && (
            <div className="space-y-3">
              <div className="space-y-1.5">
                <Label htmlFor="stockQty">Quantidade ({unitWord(stockOp.food.unit)})</Label>
                <Input id="stockQty" inputMode="decimal" autoFocus value={sQty} onChange={(e) => setSQty(e.target.value)} placeholder={stockOp.food.unit === 'kg' ? 'Ex: 5' : 'Ex: 20'} />
                {qtyAfter !== null && <p className="text-xs text-muted-foreground">Fica com {formatStock(Math.max(0, qtyAfter), stockOp.food.unit)}.</p>}
              </div>
              {stockOp.kind === 'in' && (
                <div className="space-y-1.5">
                  <Label htmlFor="stockCost">Custo total (MT, opcional)</Label>
                  <Input id="stockCost" inputMode="decimal" value={sCost} onChange={(e) => setSCost(e.target.value)} placeholder="Ex: 5000" />
                </div>
              )}
              <div className="space-y-1.5">
                <Label htmlFor="stockReason">{stockOp.kind === 'in' ? 'Nota (opcional)' : 'Motivo'}</Label>
                <Input id="stockReason" value={sReason} onChange={(e) => setSReason(e.target.value)} placeholder={stockOp.kind === 'in' ? 'Ex: compra no mercado' : 'Ex: estragado'} />
              </div>
            </div>
          )}
          <DialogFooter><Button onClick={saveStock} disabled={busy || sQty.trim() === ''} className="rounded-full">Registar</Button></DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Histórico */}
      <Dialog open={historyOf !== null} onOpenChange={(o) => !o && setHistoryOf(null)}>
        <DialogContent className="max-w-md rounded-3xl max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Histórico: {historyOf?.name}</DialogTitle>
            <DialogDescription>Entradas, quebras e vendas mais recentes.</DialogDescription>
          </DialogHeader>
          {moves === null ? <p className="text-sm text-muted-foreground">A carregar...</p>
            : moves.length === 0 ? <p className="text-sm text-muted-foreground">Ainda sem movimentos.</p> : (
              <ul className="space-y-1.5">
                {moves.map((m, i) => (
                  <li key={i} className="rounded-xl border p-2.5 text-sm">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-bold">{MOVE_LABEL[m.type] || m.type}{m.portionName ? `: ${m.quantity ?? ''}× ${m.portionName}` : ''}</span>
                      <span className={`tabular-nums font-bold ${m.type === 'in' || m.type === 'return' ? 'text-emerald-600' : 'text-rose-600'}`}>
                        {m.type === 'in' || m.type === 'return' ? '+' : '−'}{historyOf ? formatStock(m.qty, historyOf.unit) : m.qty}
                      </span>
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {when(m.at)} · {m.byName || '—'}
                      {m.reason ? ` · ${m.reason}` : ''}
                      {typeof m.cost === 'number' ? ` · custo ${formatCurrency(m.cost)}` : ''}
                      {typeof m.stockAfter === 'number' && historyOf ? ` · ficou ${formatStock(m.stockAfter, historyOf.unit)}` : ''}
                    </p>
                  </li>
                ))}
              </ul>
            )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
