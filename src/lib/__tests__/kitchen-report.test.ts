import { describe, it, expect } from 'vitest';
import { criticalStockEmails, kitchenDayHtml, kitchenDaySummary, kitchenLowStockEmail, lowStockCrossings } from '@/lib/kitchen-report';
import type { KitchenFood } from '@/lib/dishes';

const frango: KitchenFood = { id: 'f', name: 'Frango', unit: 'un', stock: 1, minStock: 2, portions: [] };
const arroz: KitchenFood = { id: 'a', name: 'Arroz', unit: 'prato', stock: 10, minStock: 3, portions: [] };

describe('resumo da cozinha no fim do dia', () => {
  const moves = [
    { foodId: 'f', foodName: 'Frango', unit: 'un' as const, type: 'sale', qty: 0.5, portionName: 'Frango (Meio)', quantity: 1, amount: 650 },
    { foodId: 'f', foodName: 'Frango', unit: 'un' as const, type: 'sale', qty: 1, portionName: 'Frango (Meio)', quantity: 2, amount: 1300 },
    { foodId: 'f', foodName: 'Frango', unit: 'un' as const, type: 'return', qty: 0.5, portionName: 'Frango (Meio)', quantity: 1 },
    { foodId: 'a', foodName: 'Arroz', unit: 'prato' as const, type: 'sale', qty: 2, portionName: 'Arroz', quantity: 2, amount: 300 },
    { foodId: 'f', foodName: 'Frango', unit: 'un' as const, type: 'in', qty: 10, cost: 5000 },
    { foodId: 'f', foodName: 'Frango', unit: 'un' as const, type: 'loss', qty: 0.5, reason: 'estragado' },
  ];

  it('vendas por porção (menos as devolvidas), entradas, quebras e stock com os que estão a acabar primeiro', () => {
    const s = kitchenDaySummary(moves, [arroz, frango])!;
    expect(s.sold).toEqual([
      { name: 'Frango (Meio)', quantity: 2, amount: 1300 },
      { name: 'Arroz', quantity: 2, amount: 300 },
    ]);
    expect(s.soldTotal).toBe(1600);
    expect(s.entries).toEqual([{ name: 'Frango', qty: 10, unit: 'un', cost: 5000 }]);
    expect(s.losses).toEqual([{ name: 'Frango', qty: 0.5, unit: 'un', reasons: ['estragado'] }]);
    expect(s.stock[0]).toMatchObject({ name: 'Frango', low: true });
    expect(s.stock[1]).toMatchObject({ name: 'Arroz', low: false });
  });

  it('empresa sem cozinha: sem secção', () => {
    expect(kitchenDaySummary([], [])).toBeNull();
    expect(kitchenDayHtml(null)).toBe('');
  });

  it('HTML com o essencial e nomes protegidos', () => {
    const html = kitchenDayHtml(kitchenDaySummary(moves, [frango, { ...arroz, name: 'Arroz <b>' }]));
    expect(html).toContain('Cozinha');
    expect(html).toContain('2× Frango (Meio)');
    expect(html).toContain('Entradas:');
    expect(html).toContain('Quebras:');
    expect(html).toContain('a acabar');
    expect(html).toContain('Arroz &lt;b&gt;');
    expect(html).not.toContain('Arroz <b>');
  });

  it('dia sem vendas da cozinha diz isso', () => {
    expect(kitchenDayHtml(kitchenDaySummary([], [arroz]))).toContain('Sem vendas da cozinha');
  });
});

describe('aviso de stock mínimo', () => {
  it('avisa só quando passa de acima do mínimo para o mínimo ou abaixo', () => {
    const base = { name: 'Frango', unit: 'un' as const, minStock: 2 };
    expect(lowStockCrossings([{ ...base, before: 3, after: 2 }])).toEqual([{ name: 'Frango', stock: 2, minStock: 2, unit: 'un' }]);
    expect(lowStockCrossings([{ ...base, before: 3, after: 2.5 }])).toEqual([]); // ainda acima
    expect(lowStockCrossings([{ ...base, before: 2, after: 1 }])).toEqual([]); // já tinha avisado
    expect(lowStockCrossings([{ ...base, minStock: 0, before: 3, after: 0 }])).toEqual([]); // sem mínimo definido
  });

  it('assunto com o alimento e a quantidade', () => {
    const one = kitchenLowStockEmail({ company: 'Guest', brand: 'MajorStay', appUrl: 'https://x', items: [{ name: 'Frango', stock: 2, minStock: 2, unit: 'un' }] });
    expect(one.subject).toBe('⚠️ Cozinha: Frango a acabar (2 unidades)');
    expect(one.html).toContain('https://x/pratos');
    const two = kitchenLowStockEmail({ company: 'Guest', brand: 'MajorStay', appUrl: 'https://x', items: [{ name: 'Frango', stock: 2, minStock: 2, unit: 'un' }, { name: 'Arroz', stock: 1, minStock: 3, unit: 'prato' }] });
    expect(two.subject).toBe('⚠️ Cozinha: 2 alimentos a acabar');
  });

  it('destinatários: os e-mails marcados para stock crítico nas definições', () => {
    expect(criticalStockEmails({ emails: [{ email: 'A@x.com', onCriticalStock: true }, { email: 'b@x.com', onCriticalStock: false }] })).toEqual(['a@x.com']);
    expect(criticalStockEmails({ email: 'old@x.com', onCriticalStock: true })).toEqual(['old@x.com']);
    expect(criticalStockEmails(undefined)).toEqual([]);
  });
});
