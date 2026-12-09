'use client';

import { useContext, useEffect, useReducer } from 'react';
import { InventoryContext } from '@/context/inventory-context';
import { SharedPoll } from '@/lib/shared-poll';

export type RoomOrderLine = { productId: string; productName: string; quantity: number; unitPrice: number; totalPrice: number; notes?: string; weightKg?: number };
export type RoomOrder = {
  id: string;
  stayId: string;
  roomName: string;
  items: RoomOrderLine[];
  notes?: string;
  total: number;
  createdAt: string;
  status: string;
  etaAt?: string;
  confirmedAt?: string;
};

async function fetchActiveOrders(companyId: string): Promise<RoomOrder[] | undefined> {
  const { getAuth } = await import('firebase/auth');
  const token = await getAuth().currentUser?.getIdToken();
  if (!token) return undefined;
  const res = await fetch(`/api/room-orders?companyId=${encodeURIComponent(companyId)}&status=active`, {
    headers: { Authorization: `Bearer ${token}` },
    cache: 'no-store',
  });
  if (!res.ok) return undefined;
  const json = await res.json();
  return Array.isArray(json.orders) ? json.orders : [];
}

// Uma só pergunta partilhada pela faixa de aviso, pela lista da receção e pelo ecrã da cozinha:
// de 15 em 15 s com pedidos a decorrer, de 30 em 30 s sem pedidos (só com o ecrã visível).
const ordersPoll = new SharedPoll<RoomOrder[]>(fetchActiveOrders, {
  intervalMs: (v) => (v && v.length > 0 ? 15_000 : 30_000),
  minGapMs: 5_000,
});

/** Depois de aceitar, recusar ou entregar: todos os ecrãs desta janela ficam logo com o estado novo. */
export function refreshRoomOrders(companyId: string | null | undefined) {
  return companyId ? ordersPoll.refresh(companyId, true) : Promise.resolve();
}

/** Pedidos dos quartos por aceitar ou por entregar. undefined = ainda não carregou ou sem permissão. */
export function useActiveRoomOrders(enabled = true): RoomOrder[] | undefined {
  // tolerante a páginas sem dados da empresa (a faixa de aviso aparece em todas as páginas)
  const ctx = useContext(InventoryContext);
  const companyId = ctx?.companyId;
  const key = enabled && !ctx?.isGuest && companyId ? companyId : null;
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  useEffect(() => (key ? ordersPoll.subscribe(key, rerender) : undefined), [key]);
  return key ? ordersPoll.get(key) : undefined;
}
