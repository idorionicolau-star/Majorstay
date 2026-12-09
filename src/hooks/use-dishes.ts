'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useInventory } from '@/context/inventory-context';
import { authedFetch } from '@/lib/api-client';
import type { KitchenFood } from '@/lib/dishes';

/** Uma porção à venda (consumos do quarto): id = "<alimento>:<porção>", disponível = quantas ainda saem. */
export type DayDish = { id: string; name: string; price: number; available: number };

/**
 * Cozinha: alimentos (com porções e stock) e as porções à venda.
 * Lê ao abrir, depois de cada alteração e ao voltar à janela (no máximo de 30 em 30 s).
 * Antes perguntava de 20 em 20 s, e cada pergunta lia todos os pratos: gastava a cota diária do Firestore.
 */
export function useDishes(enabled = true) {
  const { companyId, isGuest } = useInventory();
  const [foods, setFoods] = useState<KitchenFood[]>([]);
  const [dishes, setDishes] = useState<DayDish[]>([]);
  const [canManage, setCanManage] = useState(false);
  const [canStock, setCanStock] = useState(false);
  const [loading, setLoading] = useState(false);
  const lastLoad = useRef(0);

  const reload = useCallback(async () => {
    if (!companyId || isGuest || !enabled) return;
    lastLoad.current = Date.now();
    try {
      const r = await authedFetch('/api/dishes', 'POST', { companyId, action: 'list' });
      setFoods(Array.isArray(r.foods) ? r.foods : []);
      setDishes(Array.isArray(r.dishes) ? r.dishes : []);
      setCanManage(r.canManage === true);
      setCanStock(r.canStock === true);
    } catch {
      /* mantém a lista anterior */
    }
  }, [companyId, isGuest, enabled]);

  useEffect(() => {
    if (!enabled) return;
    setLoading(true);
    reload().finally(() => setLoading(false));
    const wake = () => {
      if (document.visibilityState === 'visible' && Date.now() - lastLoad.current > 30_000) reload();
    };
    document.addEventListener('visibilitychange', wake);
    window.addEventListener('focus', wake);
    return () => {
      document.removeEventListener('visibilitychange', wake);
      window.removeEventListener('focus', wake);
    };
  }, [reload, enabled]);

  const act = useCallback(
    async (body: Record<string, unknown>) => {
      if (!companyId) return;
      const r = await authedFetch('/api/dishes', 'POST', { companyId, ...body });
      await reload();
      return r;
    },
    [companyId, reload]
  );

  return { foods, dishes, canManage, canStock, loading, reload, act };
}
