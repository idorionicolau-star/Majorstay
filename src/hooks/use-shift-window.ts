'use client';

import { useMemo } from 'react';
import { useShiftStatus } from '@/hooks/use-shift-status';

export type ShiftWindow = { from: Date; to: Date | null; open: boolean };

/**
 * O turno que conta agora (o aberto, ou o último fechado): os totais "do turno" começam do zero a cada abertura.
 * null = ainda não carregou, ou a empresa nunca teve turnos (os totais voltam a ser os do dia).
 * Usa a mesma pergunta ao servidor que a barra do turno e o lembrete (não pergunta por conta própria).
 */
export function useShiftWindow(): ShiftWindow | null {
  const status = useShiftStatus();
  const w = status?.window;
  const from = w?.from ?? null;
  const to = w?.to ?? null;
  const open = w?.status === 'open';
  return useMemo(() => (from ? { from: new Date(from), to: to ? new Date(to) : null, open } : null), [from, to, open]);
}
