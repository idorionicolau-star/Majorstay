'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { ArrowLeft, ShieldAlert, RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useInventory } from '@/context/inventory-context';
import { formatCurrency } from '@/lib/utils';
import { authedFetch } from '@/lib/api-client';
import { refreshShiftStatus } from '@/hooks/use-shift-status';
import { toast } from '@/hooks/use-toast';

type Rejected = { id: string; roomName: string; total: number; items: { name: string; quantity: number }[]; reason: string; by: string; at: string };
type ShiftRow = { id: string; employeeName: string; openedAt: string | null; closedAt: string | null; status: 'open' | 'closed'; openingCash: number; countedCash: number | null; expectedCash: number | null; difference: number | null; notes: string };
type RoomChange = { id: string; action: string; roomName: string; by: string; at: string; before: Record<string, any>; after: Record<string, any> };
type Removed = { id: string; roomName: string; value: number; reason: string; by: string; at: string };

const ROOM_FIELD_LABEL: Record<string, string> = {
  name: 'Nome', type: 'Tipo', ratePerHour: 'Preço', minimumHours: 'Mín. horas', overnightPrice: 'Pernoite', overnightEndHour: 'Saída pernoite (h)',
  dailyPrice: 'Diária', cleaningDurationMinutes: 'Limpeza (min)', notes: 'Notas', imagesCount: 'Fotos', active: 'Ativo',
};

function when(iso: string) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? ''
    : d.toLocaleString('pt-MZ', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}

export default function ControloPage() {
  const { companyId, user, isGuest } = useInventory();
  const isManager = user?.role === 'Admin' || user?.role === 'Dono';
  const [rejected, setRejected] = useState<Rejected[]>([]);
  const [removed, setRemoved] = useState<Removed[]>([]);
  const [shifts, setShifts] = useState<ShiftRow[]>([]);
  const [roomChanges, setRoomChanges] = useState<RoomChange[]>([]);
  const [closingId, setClosingId] = useState<string | null>(null);
  const [closeAmount, setCloseAmount] = useState('');
  const [closeBusy, setCloseBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (silent = false) => {
    if (isGuest || !companyId || !isManager) {
      setLoading(false);
      return;
    }
    if (!silent) setLoading(true);
    setError(null);
    try {
      const { getAuth } = await import('firebase/auth');
      const token = await getAuth().currentUser?.getIdToken();
      if (!token) throw new Error('Sessão expirada. Entre de novo.');
      const res = await fetch(`/api/room-orders/review?companyId=${encodeURIComponent(companyId)}`, {
        headers: { Authorization: `Bearer ${token}` },
        cache: 'no-store',
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || `Erro ${res.status}`);
      setRejected(json.rejectedOrders || []);
      setRemoved(json.removedConsumptions || []);
      // turnos: se falhar, o resto do controlo continua a aparecer
      try {
        const sr = await fetch(`/api/shifts?companyId=${encodeURIComponent(companyId)}&full=1`, { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' });
        const sj = await sr.json().catch(() => ({}));
        setShifts(Array.isArray(sj.recent) ? sj.recent : []);
      } catch { setShifts([]); }
      // alterações a quartos e preços: se falhar, o resto do controlo continua a aparecer
      try {
        const cr = await fetch(`/api/rooms/config?companyId=${encodeURIComponent(companyId)}`, { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' });
        const cj = await cr.json().catch(() => ({}));
        setRoomChanges(Array.isArray(cj.changes) ? cj.changes : []);
      } catch { setRoomChanges([]); }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Não foi possível carregar.');
    } finally {
      setLoading(false);
    }
  }, [companyId, isGuest, isManager]);

  useEffect(() => {
    load();
  }, [load]);

  // Volta a ler quando a janela volta a ficar à frente, no máximo de 2 em 2 minutos. Antes lia tudo de 10 em 10 s
  // (centenas de registos de cada vez): com a página aberta, sozinha esgotava a cota diária do Firestore.
  const lastLoad = useRef(Date.now());
  useEffect(() => {
    if (isGuest || !companyId || !isManager) return;
    const wake = () => {
      if (document.visibilityState !== 'visible' || Date.now() - lastLoad.current < 120_000) return;
      lastLoad.current = Date.now();
      load(true);
    };
    document.addEventListener('visibilitychange', wake);
    window.addEventListener('focus', wake);
    return () => {
      document.removeEventListener('visibilitychange', wake);
      window.removeEventListener('focus', wake);
    };
  }, [load, isGuest, companyId, isManager]);

  // O gerente fecha o turno de quem se esqueceu: conta a caixa e o sistema regista a diferença
  const closeShiftAsManager = async (shiftId: string) => {
    try {
      setCloseBusy(true);
      const r = await authedFetch('/api/shifts', 'POST', { companyId, action: 'close', shiftId, countedCash: Number(closeAmount), notes: 'Fechado pelo gerente' });
      toast({ title: 'Turno fechado', description: typeof r.difference === 'number' ? (r.difference === 0 ? 'A caixa está certa.' : `Diferença: ${formatCurrency(r.difference)} (${r.difference < 0 ? 'falta' : 'sobra'}).`) : undefined });
      setClosingId(null);
      await Promise.all([load(), refreshShiftStatus(companyId)]);
    } catch (e) {
      toast({ variant: 'destructive', title: 'Não foi possível fechar o turno', description: e instanceof Error ? e.message : undefined });
    } finally {
      setCloseBusy(false);
    }
  };

  // Resumo por funcionário: quantas vezes recusou/removeu e o valor envolvido
  const byEmployee = useMemo(() => {
    const map = new Map<string, { name: string; count: number; value: number }>();
    const add = (name: string, value: number) => {
      const key = name || 'Desconhecido';
      const cur = map.get(key) || { name: key, count: 0, value: 0 };
      cur.count += 1;
      cur.value += value;
      map.set(key, cur);
    };
    rejected.forEach((r) => add(r.by, r.total));
    removed.forEach((r) => add(r.by, r.value));
    return Array.from(map.values()).sort((a, b) => b.count - a.count);
  }, [rejected, removed]);

  return (
    <div className="flex-1 space-y-6 p-4 md:p-8 pt-6 max-w-5xl mx-auto">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <Link href="/rooms" className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-500 hover:text-slate-800 dark:hover:text-slate-200 mb-2">
            <ArrowLeft className="h-3.5 w-3.5" /> Voltar aos quartos
          </Link>
          <h1 className="text-xl sm:text-2xl font-extrabold tracking-tight text-slate-900 dark:text-white flex items-center gap-2">
            <ShieldAlert className="h-5 w-5 text-amber-600 shrink-0" />
            Controlo de pedidos e consumos
          </h1>
          <p className="text-xs sm:text-sm text-slate-500 dark:text-slate-400 mt-1">
            Pedidos recusados e consumos removidos da conta, com quem fez e porquê. Veja se há padrões estranhos.
          </p>
        </div>
        <Button variant="outline" size="sm" onClick={() => load()} disabled={loading} className="h-10 rounded-full gap-1.5 text-xs shrink-0">
          <RefreshCw className="h-3.5 w-3.5" /> Atualizar
        </Button>
      </div>

      {!isManager ? (
        <p className="rounded-2xl border border-slate-200 dark:border-slate-800 p-5 text-sm text-slate-500">
          Só o administrador ou o dono pode ver este controlo.
        </p>
      ) : isGuest ? (
        <p className="rounded-2xl border border-slate-200 dark:border-slate-800 p-5 text-sm text-slate-500">
          Disponível numa empresa real. O modo convidado não guarda pedidos.
        </p>
      ) : (
        <>
          {error && <p className="rounded-2xl border border-rose-200 bg-rose-50 dark:bg-rose-950/30 p-4 text-sm font-semibold text-rose-700 dark:text-rose-300">{error}</p>}
          {loading && <p className="text-sm text-slate-400">A carregar...</p>}

          {!loading && !error && (
            <>
              <section className="space-y-2">
                <h2 className="text-sm font-extrabold text-slate-800 dark:text-slate-100">Turnos de caixa ({shifts.length})</h2>
                {shifts.length === 0 ? (
                  <p className="text-sm text-slate-400">Ainda não há turnos.</p>
                ) : (
                  <ul className="space-y-2">
                    {shifts.map((t) => (
                      <li key={t.id} className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#191E25] p-3.5 text-sm">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-bold truncate">{t.employeeName || '—'}</span>
                          <span className="text-xs text-slate-400 shrink-0">{when(t.openedAt || '')}{t.closedAt ? ` → ${when(t.closedAt)}` : ''}</span>
                        </div>
                        {t.status === 'open' ? (
                          <div className="mt-1 space-y-2">
                            <p className="text-xs text-amber-700 dark:text-amber-400">Turno aberto · fundo de caixa {formatCurrency(t.openingCash)}</p>
                            {closingId === t.id ? (
                              <div className="flex flex-wrap items-center gap-2">
                                <input
                                  type="number" inputMode="numeric" min="0" value={closeAmount} onChange={(e) => setCloseAmount(e.target.value)}
                                  placeholder="Dinheiro contado (MT)" aria-label="Dinheiro contado"
                                  className="h-10 w-44 rounded-xl border border-slate-300 dark:border-slate-700 bg-transparent px-3 text-base"
                                />
                                <Button size="sm" className="h-10 rounded-xl" disabled={closeBusy || closeAmount === ''} onClick={() => closeShiftAsManager(t.id)}>
                                  {closeBusy ? 'A fechar...' : 'Fechar turno'}
                                </Button>
                                <Button size="sm" variant="outline" className="h-10 rounded-xl" disabled={closeBusy} onClick={() => setClosingId(null)}>Cancelar</Button>
                              </div>
                            ) : (
                              <Button size="sm" variant="outline" className="h-9 rounded-full text-xs" onClick={() => { setClosingId(t.id); setCloseAmount(''); }}>
                                Fechar este turno (conte a caixa)
                              </Button>
                            )}
                          </div>
                        ) : (
                          <p className="text-xs text-slate-600 dark:text-slate-300 mt-1">
                            Esperado {formatCurrency(t.expectedCash || 0)} · Contado {formatCurrency(t.countedCash || 0)} ·{' '}
                            <b className={t.difference === 0 ? 'text-emerald-600' : 'text-rose-600'}>
                              {t.difference === 0 ? 'Certo' : `${(t.difference || 0) < 0 ? 'Falta' : 'Sobra'} ${formatCurrency(Math.abs(t.difference || 0))}`}
                            </b>
                          </p>
                        )}
                        {t.notes && <p className="text-xs text-slate-500 mt-1">Nota: {t.notes}</p>}
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              <section className="space-y-2">
                <h2 className="text-sm font-extrabold text-slate-800 dark:text-slate-100">Alterações a quartos e preços ({roomChanges.length})</h2>
                {roomChanges.length === 0 ? (
                  <p className="text-sm text-slate-400">Nenhuma alteração registada desde esta proteção.</p>
                ) : (
                  <ul className="space-y-2">
                    {roomChanges.map((c) => (
                      <li key={c.id} className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#191E25] p-3.5 text-sm">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-bold truncate">{c.roomName}{c.action === 'create_room' ? ' (novo)' : ''}</span>
                          <span className="text-xs text-slate-400 shrink-0">{when(c.at)}</span>
                        </div>
                        {c.action === 'update_room' && (
                          <p className="text-xs text-slate-600 dark:text-slate-300 mt-1">
                            {Object.keys(c.after).map((k) => `${ROOM_FIELD_LABEL[k] || k}: ${c.before[k] ?? '—'} → ${c.after[k]}`).join(' · ')}
                          </p>
                        )}
                        <p className="text-xs text-slate-500 mt-1">Por <b>{c.by || '—'}</b></p>
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              <section className="space-y-2">
                <h2 className="text-sm font-extrabold text-slate-800 dark:text-slate-100">Por funcionário</h2>
                {byEmployee.length === 0 ? (
                  <p className="text-sm text-slate-400">Ainda não há recusas nem remoções registadas.</p>
                ) : (
                  <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,220px),1fr))] gap-3">
                    {byEmployee.map((e) => (
                      <div key={e.name} className="min-w-0 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#191E25] p-3.5">
                        <p className="font-bold text-sm truncate">{e.name}</p>
                        <p className="text-xs text-slate-500 mt-0.5">{e.count} {e.count === 1 ? 'ação' : 'ações'} · {formatCurrency(e.value)}</p>
                      </div>
                    ))}
                  </div>
                )}
              </section>

              <section className="space-y-2">
                <h2 className="text-sm font-extrabold text-slate-800 dark:text-slate-100">Pedidos recusados ({rejected.length})</h2>
                {rejected.length === 0 ? (
                  <p className="text-sm text-slate-400">Nenhum.</p>
                ) : (
                  <ul className="space-y-2">
                    {rejected.map((r) => (
                      <li key={r.id} className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#191E25] p-3.5 text-sm">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-bold truncate">{r.roomName || 'Quarto'}</span>
                          <span className="text-xs text-slate-400 shrink-0">{when(r.at)}</span>
                        </div>
                        <p className="text-xs text-slate-600 dark:text-slate-300 mt-1">
                          {r.items.map((i) => `${i.quantity}× ${i.name}`).join(', ')} · {formatCurrency(r.total)}
                        </p>
                        <p className="text-xs text-slate-500 mt-1">Recusado por <b>{r.by || '—'}</b>{r.reason ? ` · Motivo: ${r.reason}` : ' · Sem motivo'}</p>
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              <section className="space-y-2">
                <h2 className="text-sm font-extrabold text-slate-800 dark:text-slate-100">Consumos removidos da conta ({removed.length})</h2>
                {removed.length === 0 ? (
                  <p className="text-sm text-slate-400">Nenhum.</p>
                ) : (
                  <ul className="space-y-2">
                    {removed.map((r) => (
                      <li key={r.id} className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#191E25] p-3.5 text-sm">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-bold truncate">{r.roomName || 'Quarto'}</span>
                          <span className="text-xs text-slate-400 shrink-0">{when(r.at)}</span>
                        </div>
                        <p className="text-xs text-slate-600 dark:text-slate-300 mt-1">Valor removido: {formatCurrency(r.value)}</p>
                        <p className="text-xs text-slate-500 mt-1">Removido por <b>{r.by || '—'}</b>{r.reason ? ` · Motivo: ${r.reason}` : ''}</p>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </>
          )}
        </>
      )}
    </div>
  );
}
