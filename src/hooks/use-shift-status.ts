'use client';

import { useEffect, useReducer } from 'react';
import { useInventory } from '@/context/inventory-context';
import { SharedPoll } from '@/lib/shared-poll';

export type ShiftTotals = { cash: number; mobile: number; card: number; other: number; total: number; count: number };
export type ShiftView = {
  id: string; employeeName?: string; openedAt: string | null; closedAt: string | null; openingCash: number;
  difference: number | null; expectedCash: number | null; countedCash: number | null;
  live?: { totals: ShiftTotals; expectedCash: number };
};
export type ShiftStatus = {
  current: ShiftView | null;
  lastClosed: { closedAt: string } | null;
  otherOpen: { employeeName: string; openedAt: string | null } | null;
  window: { from: string; to: string | null; status: 'open' | 'closed' } | null;
};

/** Pergunta ao servidor pelo turno (pedido leve). undefined = sem permissão ou sem ligação. */
export async function fetchShiftStatus(companyId: string, full = false): Promise<(ShiftStatus & { recent?: unknown[] }) | undefined> {
  const { getAuth } = await import('firebase/auth');
  const token = await getAuth().currentUser?.getIdToken();
  if (!token) return undefined;
  const res = await fetch(`/api/shifts?companyId=${encodeURIComponent(companyId)}${full ? '&full=1' : ''}`, {
    headers: { Authorization: `Bearer ${token}` },
    cache: 'no-store',
  });
  if (!res.ok) return undefined;
  const j = await res.json();
  return { current: j.current || null, lastClosed: j.lastClosed || null, otherOpen: j.otherOpen || null, window: j.window || null, ...(j.recent ? { recent: j.recent } : {}) };
}

// De 2 em 2 minutos com o ecrã visível, logo ao voltar à janela e logo depois de abrir ou fechar o turno.
const shiftPoll = new SharedPoll<ShiftStatus>((companyId) => fetchShiftStatus(companyId), { intervalMs: 120_000, minGapMs: 15_000 });

/** Depois de abrir/fechar um turno: todos os ecrãs desta janela ficam logo com o estado novo. */
export function refreshShiftStatus(companyId: string | null | undefined) {
  return companyId ? shiftPoll.refresh(companyId, true) : Promise.resolve();
}

/** Estado do turno, partilhado pela barra do turno, pelos totais e pelo lembrete. undefined = ainda não carregou. */
export function useShiftStatus(enabled = true): ShiftStatus | undefined {
  const { companyId, isGuest } = useInventory();
  const key = enabled && !isGuest && companyId ? companyId : null;
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  useEffect(() => (key ? shiftPoll.subscribe(key, rerender) : undefined), [key]);
  return key ? shiftPoll.get(key) : undefined;
}
