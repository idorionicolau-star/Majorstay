import { describe, it, expect } from 'vitest';
import { hasKitchenLines, kitchenLines, kitchenTicketDoc } from '@/lib/kitchen-ticket';

const order = {
  id: 'abcdef123456',
  roomName: 'Quarto 4',
  createdAt: '2026-12-09T12:30:00Z',
  etaAt: '2026-12-09T12:50:00Z',
  notes: 'Sem picante',
  items: [
    { productId: 'dish:frango:meio', productName: 'Frango (Meio)', quantity: 1, notes: 'bem passado' },
    { productId: 'dish:arroz:prato', productName: 'Arroz', quantity: 2 },
    { productId: 'cerveja', productName: 'Cerveja', quantity: 2 },
  ],
};

describe('senha da cozinha', () => {
  it('só as linhas de comida contam para a cozinha', () => {
    expect(kitchenLines(order.items).map((l) => l.productName)).toEqual(['Frango (Meio)', 'Arroz']);
    expect(hasKitchenLines(order)).toBe(true);
    expect(hasKitchenLines({ items: [{ productId: 'cerveja' }] })).toBe(false);
    expect(hasKitchenLines({})).toBe(false);
  });

  it('a senha tem o quarto, as horas, o que preparar e as observações, sem preços', () => {
    const d = kitchenTicketDoc(order, 'Guest Agostinho');
    expect(d.title).toBe('SENHA DA COZINHA');
    expect(d.hotel).toBe('Guest Agostinho');
    expect(d.meta[0]).toBe('Quarto: Quarto 4');
    expect(d.meta.some((m) => m.startsWith('Pedido às'))).toBe(true);
    expect(d.meta.some((m) => m.startsWith('Pronto às'))).toBe(true);
    expect(d.meta.some((m) => m.includes('1 item(ns) do bar'))).toBe(true);
    expect(d.lines).toEqual([
      { left: '1x Frango (Meio)', bold: true, sub: 'Obs: bem passado' },
      { left: '2x Arroz', bold: true },
    ]);
    expect(d.lines.every((l) => l.right === undefined)).toBe(true);
    expect(d.totals[0].left).toBe('Nota do quarto: Sem picante');
    expect(d.footer).toBe('Pedido 123456');
  });
});
