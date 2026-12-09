import { isDishRef } from '@/lib/dishes';
import { formatHotelTime } from '@/lib/server-time';
import type { ReceiptDoc } from '@/lib/thermal-receipt';

type TicketLine = { productId?: string; productName: string; quantity: number; notes?: string; weightKg?: number };
type TicketOrder = { id: string; roomName?: string; createdAt?: string; etaAt?: string; notes?: string; items: TicketLine[] };

/** Linhas de comida de um pedido (as bebidas são do bar). */
export const kitchenLines = <T extends { productId?: string }>(items: T[]): T[] => items.filter((i) => isDishRef(i.productId));

/** O pedido tem comida para a cozinha preparar. */
export const hasKitchenLines = (o: { items?: { productId?: string }[] }): boolean => kitchenLines(o.items || []).length > 0;

const time = (iso?: string) => {
  const d = iso ? new Date(iso) : null;
  return d && !Number.isNaN(d.getTime()) ? formatHotelTime(d) : '';
};

/** Senha da cozinha: quarto, horas e o que preparar (sem preços). */
export function kitchenTicketDoc(order: TicketOrder, hotel: string): ReceiptDoc {
  const food = kitchenLines(order.items);
  const others = order.items.length - food.length;
  const meta = [`Quarto: ${order.roomName || '—'}`];
  if (order.createdAt) meta.push(`Pedido às ${time(order.createdAt)}`);
  if (order.etaAt) meta.push(`Pronto às ${time(order.etaAt)}`);
  if (others > 0) meta.push(`+ ${others} item(ns) do bar (não é da cozinha)`);
  return {
    hotel: hotel || 'Cozinha',
    title: 'SENHA DA COZINHA',
    meta,
    lines: food.map((l) => ({
      left: `${l.weightKg ? `${String(l.weightKg).replace('.', ',')} kg` : `${l.quantity}x`} ${l.productName}`,
      bold: true,
      ...(l.notes ? { sub: `Obs: ${l.notes}` } : {}),
    })),
    totals: order.notes ? [{ left: `Nota do quarto: ${order.notes}` }] : [],
    footer: `Pedido ${order.id.slice(-6).toUpperCase()}`,
  };
}
