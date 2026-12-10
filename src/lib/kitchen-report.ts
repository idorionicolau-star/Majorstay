// Cozinha nos e-mails: resumo do dia (para o relatório de fim do dia) e aviso de stock mínimo.
// Sem Firebase: só contas e texto, testável.
import { escapeHtml } from '@/lib/daily-report';
import { formatCurrency } from '@/lib/utils';
import { formatStock, isLowStock, round3, type KitchenFood, type KitchenUnit } from '@/lib/dishes';

export type KitchenMove = {
  foodId?: string; foodName?: string; unit?: KitchenUnit; type?: string; qty?: number;
  portionName?: string; quantity?: number; amount?: number; cost?: number; reason?: string;
};

export type KitchenDaySummary = {
  sold: { name: string; quantity: number; amount: number }[];
  soldTotal: number;
  entries: { name: string; qty: number; unit: KitchenUnit; cost: number }[];
  losses: { name: string; qty: number; unit: KitchenUnit; reasons: string[] }[];
  stock: { name: string; stock: number; unit: KitchenUnit; minStock: number; low: boolean }[];
};

/** O que a cozinha vendeu, recebeu e perdeu no dia, e o stock de agora. null = a empresa não usa a cozinha. */
export function kitchenDaySummary(moves: KitchenMove[], foods: KitchenFood[]): KitchenDaySummary | null {
  if (foods.length === 0 && moves.length === 0) return null;
  const sold = new Map<string, { quantity: number; amount: number }>();
  const entries = new Map<string, { name: string; qty: number; unit: KitchenUnit; cost: number }>();
  const losses = new Map<string, { name: string; qty: number; unit: KitchenUnit; reasons: string[] }>();
  // as devoluções (item retirado da conta) tiram à venda, ao preço médio dessa porção no dia
  for (const m of moves.filter((x) => x.type === 'sale')) {
    const key = String(m.portionName || m.foodName || 'Prato');
    const s = sold.get(key) || { quantity: 0, amount: 0 };
    s.quantity += Number(m.quantity) || 0;
    s.amount += Number(m.amount) || 0;
    sold.set(key, s);
  }
  for (const m of moves.filter((x) => x.type === 'return')) {
    const s = sold.get(String(m.portionName || m.foodName || 'Prato'));
    if (!s || s.quantity <= 0) continue;
    const q = Math.min(Number(m.quantity) || 0, s.quantity);
    s.amount -= (s.amount / s.quantity) * q;
    s.quantity -= q;
  }
  for (const m of moves) {
    const unit = (m.unit || 'prato') as KitchenUnit;
    const key = String(m.foodId || m.foodName);
    if (m.type === 'in') {
      const e = entries.get(key) || { name: String(m.foodName || 'Alimento'), qty: 0, unit, cost: 0 };
      e.qty = round3(e.qty + (Number(m.qty) || 0));
      e.cost += Number(m.cost) || 0;
      entries.set(key, e);
    } else if (m.type === 'loss') {
      const l = losses.get(key) || { name: String(m.foodName || 'Alimento'), qty: 0, unit, reasons: [] };
      l.qty = round3(l.qty + (Number(m.qty) || 0));
      if (m.reason && !l.reasons.includes(m.reason)) l.reasons.push(m.reason);
      losses.set(key, l);
    }
  }
  const soldList = [...sold.entries()]
    .map(([name, s]) => ({ name, quantity: s.quantity, amount: Math.round(s.amount * 100) / 100 }))
    .filter((s) => s.quantity > 0)
    .sort((a, b) => b.amount - a.amount);
  return {
    sold: soldList,
    soldTotal: Math.round(soldList.reduce((t, s) => t + s.amount, 0) * 100) / 100,
    entries: [...entries.values()],
    losses: [...losses.values()],
    stock: foods
      .map((f) => ({ name: f.name, stock: f.stock, unit: f.unit, minStock: f.minStock, low: isLowStock(f) || f.stock <= 0 }))
      .sort((a, b) => Number(b.low) - Number(a.low) || a.name.localeCompare(b.name, 'pt')),
  };
}

const cell = 'padding: 6px 8px; border-bottom: 1px solid #e2e8f0; font-size: 14px;';
const head = (t: string) => `<h3 style="font-size: 16px; margin: 24px 0 8px;">${t}</h3>`;

/** Secção "Cozinha" do relatório de fim do dia. */
export function kitchenDayHtml(s: KitchenDaySummary | null): string {
  if (!s) return '';
  const sold = s.sold.length
    ? `<table style="width: 100%; border-collapse: collapse;">
         ${s.sold.map((x) => `<tr><td style="${cell}">${x.quantity}× ${escapeHtml(x.name)}</td><td style="${cell} text-align: right; white-space: nowrap; color: #15803d;">${formatCurrency(x.amount)}</td></tr>`).join('')}
         <tr><td style="${cell} font-weight: bold;">Total da cozinha</td><td style="${cell} text-align: right; font-weight: bold; color: #15803d;">${formatCurrency(s.soldTotal)}</td></tr>
       </table>`
    : '<p style="font-size: 14px; color: #64748b; margin: 0;">Sem vendas da cozinha neste dia.</p>';
  const entries = s.entries.length
    ? `<p style="font-size: 14px; margin: 8px 0 0;"><strong>Entradas:</strong> ${s.entries.map((e) => `${escapeHtml(e.name)} ${escapeHtml(formatStock(e.qty, e.unit))}${e.cost > 0 ? ` (${formatCurrency(e.cost)})` : ''}`).join(' · ')}</p>`
    : '';
  const losses = s.losses.length
    ? `<p style="font-size: 14px; margin: 8px 0 0; color: #b91c1c;"><strong>Quebras:</strong> ${s.losses.map((l) => `${escapeHtml(l.name)} ${escapeHtml(formatStock(l.qty, l.unit))}${l.reasons.length ? ` — ${escapeHtml(l.reasons.join(', '))}` : ''}`).join(' · ')}</p>`
    : '';
  const stock = s.stock.length
    ? `<table style="width: 100%; border-collapse: collapse; margin-top: 8px;">
         <tr><th style="${cell} text-align: left; color: #64748b; font-weight: normal;">Em stock agora</th><th style="${cell} text-align: right; color: #64748b; font-weight: normal;">Quantidade</th></tr>
         ${s.stock.map((x) => `<tr><td style="${cell}">${escapeHtml(x.name)}${x.low ? ' <span style="color: #b91c1c; font-weight: bold;">· a acabar</span>' : ''}</td><td style="${cell} text-align: right; white-space: nowrap; ${x.low ? 'color: #b91c1c; font-weight: bold;' : ''}">${escapeHtml(formatStock(x.stock, x.unit))}</td></tr>`).join('')}
       </table>`
    : '';
  return `${head('🍗 Cozinha')}${sold}${entries}${losses}${stock}`;
}

export type LowStockItem = { name: string; stock: number; minStock: number; unit: KitchenUnit };

/** Os alimentos que passaram agora para o mínimo ou abaixo (estavam acima antes). Avisa uma vez por descida. */
export function lowStockCrossings(changes: { name: string; unit: KitchenUnit; minStock: number; before: number; after: number }[]): LowStockItem[] {
  return changes
    .filter((c) => c.minStock > 0 && c.before > c.minStock && c.after <= c.minStock)
    .map((c) => ({ name: c.name, stock: round3(c.after), minStock: c.minStock, unit: c.unit }));
}

/** E-mail de aviso: um ou mais alimentos chegaram ao mínimo. */
export function kitchenLowStockEmail(i: { company: string; brand: string; appUrl: string; items: LowStockItem[] }): { subject: string; html: string } {
  const first = i.items[0];
  const subject = i.items.length === 1
    ? `⚠️ Cozinha: ${first.name} a acabar (${formatStock(first.stock, first.unit)})`
    : `⚠️ Cozinha: ${i.items.length} alimentos a acabar`;
  const rows = i.items.map((x) => `<tr>
      <td style="${cell}">${escapeHtml(x.name)}</td>
      <td style="${cell} text-align: right; white-space: nowrap; font-weight: bold; color: #b91c1c;">${escapeHtml(formatStock(x.stock, x.unit))}</td>
      <td style="${cell} text-align: right; white-space: nowrap; color: #64748b;">mín. ${escapeHtml(formatStock(x.minStock, x.unit))}</td>
    </tr>`).join('');
  const html = `
  <div style="font-family: Arial, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 20px auto; border: 1px solid #e2e8f0; border-radius: 12px; overflow: hidden;">
    <div style="background-color: #0f172a; padding: 20px; text-align: center;"><h1 style="color: white; margin: 0; font-size: 18px;">${escapeHtml(i.company)}</h1></div>
    <div style="padding: 24px;">
      <h2 style="color: #b91c1c; font-size: 20px; margin-top: 0;">⚠️ Cozinha: stock a acabar</h2>
      <p>Chegou ao mínimo que definiu:</p>
      <table style="width: 100%; border-collapse: collapse;">${rows}</table>
      <p style="font-size: 14px; color: #64748b;">Registe a entrada quando chegar mais (Cozinha → Stock → Entrada).</p>
      <div style="text-align: center; margin: 24px 0 8px;">
        <a href="${escapeHtml(i.appUrl)}/pratos" style="display: inline-block; background-color: #0f172a; color: #ffffff; text-decoration: none; font-weight: bold; padding: 12px 24px; border-radius: 8px;">Abrir a Cozinha</a>
      </div>
    </div>
    <div style="background-color: #f1f5f9; padding: 12px; text-align: center; font-size: 12px; color: #94a3b8;">${escapeHtml(i.brand)}</div>
  </div>`;
  return { subject, html };
}

/** Quem recebe o aviso: os e-mails marcados para "stock crítico" nas definições de notificação. */
export function criticalStockEmails(settings: { email?: string; onCriticalStock?: boolean; emails?: { email?: string; onCriticalStock?: boolean }[] } | null | undefined): string[] {
  const out = new Set<string>();
  for (const e of Array.isArray(settings?.emails) ? settings!.emails! : []) {
    const em = String(e?.email || '').trim().toLowerCase();
    if (e?.onCriticalStock && em.includes('@')) out.add(em);
  }
  const legacy = String(settings?.email || '').trim().toLowerCase();
  if (settings?.onCriticalStock && legacy.includes('@')) out.add(legacy);
  return [...out];
}
