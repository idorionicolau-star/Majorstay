/**
 * Cozinha (antes "Pratos do dia"): cada alimento (Frango, Arroz, Porco...) tem um stock e as porções em que sai.
 * Ex.: Frango em unidades — Inteiro desconta 1, Meio 0,5, Dose 0,25. Arroz em pratos feitos — Prato desconta 1.
 * O stock só muda com entradas, quebras e vendas (já não volta a zero de manhã).
 * Os pratos antigos (nome, preço, doses do dia) passam sozinhos a alimentos "em pratos" com uma porção.
 *
 * Referências de venda: "dish:<alimento>:<porção>". A antiga "dish:<alimento>" vale como a 1.ª porção.
 */
export const DISH_PREFIX = 'dish:';

export const isDishRef = (id: unknown): boolean => typeof id === 'string' && id.startsWith(DISH_PREFIX);
/** Id do alimento numa referência de venda ("dish:<alimento>" ou "dish:<alimento>:<porção>"). */
export const dishIdOf = (ref: string): string => ref.slice(DISH_PREFIX.length).split(':')[0];
/** Id da porção (null nas referências antigas, que valem como a 1.ª porção). */
export const portionIdOf = (ref: string): string | null => ref.slice(DISH_PREFIX.length).split(':')[1] || null;
export const dishRef = (foodId: string, portionId: string): string => `${DISH_PREFIX}${foodId}:${portionId}`;

/** Dia da cozinha: vira às 05:00 (hora de Maputo), para não zerar à meia-noite com hóspedes a pedir. */
export function dishDayKey(now: Date = new Date()): string {
  return new Date(now.getTime() + 2 * 3600 * 1000 - 5 * 3600 * 1000).toISOString().slice(0, 10);
}

/** Doses disponíveis agora: a quantidade só vale no dia em que foi definida. */
export function dishAvailable(d: { available?: unknown; availableDay?: unknown; active?: unknown; deletedAt?: unknown } | null | undefined, now: Date = new Date()): number {
  if (!d || d.deletedAt || d.active === false) return 0;
  if (d.availableDay !== dishDayKey(now)) return 0;
  const n = Math.floor(Number(d.available));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

// ---------------------------------------------------------------- Cozinha: alimentos, porções e stock

export type KitchenUnit = 'un' | 'kg' | 'prato';
export const KITCHEN_UNITS: { value: KitchenUnit; label: string; short: (n: number) => string }[] = [
  { value: 'un', label: 'Unidades (ex.: frangos)', short: (n) => (n === 1 ? 'unidade' : 'unidades') },
  { value: 'kg', label: 'Quilos', short: () => 'kg' },
  { value: 'prato', label: 'Pratos já feitos', short: (n) => (n === 1 ? 'prato' : 'pratos') },
];

export type KitchenPortion = { id: string; name: string; price: number; deduct: number };
export type KitchenFood = {
  id: string;
  name: string;
  unit: KitchenUnit;
  stock: number;
  minStock: number;
  portions: KitchenPortion[];
  /** ainda no formato antigo ("Pratos do dia"): o servidor grava o novo na próxima vez */
  legacy?: boolean;
};

/** Arredonda a 3 casas (0,25 + 0,5 sem lixo de vírgula flutuante). */
export const round3 = (n: number): number => Math.round(n * 1000) / 1000;

const isUnit = (u: unknown): u is KitchenUnit => u === 'un' || u === 'kg' || u === 'prato';

/** Alimento a partir do documento, aceitando o formato antigo (prato do dia com preço e doses de hoje). */
export function normalizeFood(id: string, d: Record<string, any> | null | undefined, now: Date = new Date()): KitchenFood | null {
  if (!d || d.deletedAt || d.active === false) return null;
  const name = String(d.name || '').trim() || 'Alimento';
  if (!Array.isArray(d.portions)) {
    const price = Number(d.price) || 0;
    return {
      id, name, unit: 'prato', stock: dishAvailable(d, now), minStock: 0, legacy: true,
      portions: price > 0 ? [{ id: 'p1', name, price, deduct: 1 }] : [],
    };
  }
  const portions: KitchenPortion[] = d.portions
    .map((p: any) => ({ id: String(p?.id || ''), name: String(p?.name || '').trim(), price: Number(p?.price) || 0, deduct: Number(p?.deduct) || 0 }))
    .filter((p: KitchenPortion) => p.id && p.name && p.price > 0 && p.deduct > 0);
  const stock = Number(d.stock);
  const minStock = Number(d.minStock);
  return {
    id, name,
    unit: isUnit(d.unit) ? d.unit : 'prato',
    stock: Number.isFinite(stock) && stock > 0 ? round3(stock) : 0,
    minStock: Number.isFinite(minStock) && minStock > 0 ? round3(minStock) : 0,
    portions,
  };
}

/** Campos a gravar para passar um alimento do formato antigo para o novo. */
export function foodFields(f: KitchenFood): Record<string, unknown> {
  return { name: f.name, unit: f.unit, stock: round3(f.stock), minStock: round3(f.minStock), portions: f.portions, active: true, v: 2 };
}

/** A porção pedida; sem porção (referência antiga) é a primeira. */
export function findPortion(food: KitchenFood, portionId: string | null): KitchenPortion | null {
  if (!portionId) return food.portions[0] || null;
  return food.portions.find((p) => p.id === portionId) || null;
}

/** Nome para vender: "Frango (Meio)"; se a porção tem o nome do alimento, só o alimento. */
export function portionLabel(food: Pick<KitchenFood, 'name'>, portion: Pick<KitchenPortion, 'name'>): string {
  return portion.name.toLowerCase() === food.name.toLowerCase() ? food.name : `${food.name} (${portion.name})`;
}

/** Quantas porções destas ainda saem com o stock que há. */
export function portionsLeft(stock: number, portion: Pick<KitchenPortion, 'deduct'>): number {
  if (!(portion.deduct > 0) || !(stock > 0)) return 0;
  return Math.floor(round3(stock / portion.deduct) + 1e-9);
}

/** O stock está no mínimo ou abaixo (com mínimo definido). */
export const isLowStock = (f: Pick<KitchenFood, 'stock' | 'minStock'>): boolean => f.minStock > 0 && f.stock <= f.minStock;

/** "12 unidades", "3,5 kg", "8 pratos". */
export function formatStock(n: number, unit: KitchenUnit): string {
  const v = round3(n);
  const num = v.toLocaleString('pt-PT', { maximumFractionDigits: 3 });
  const u = KITCHEN_UNITS.find((x) => x.value === unit) || KITCHEN_UNITS[2];
  return `${num} ${u.short(v)}`;
}

/** Valida o que o administrador escreveu no alimento. Lança Error com a mensagem para o ecrã. */
export function sanitizeFoodInput(body: Record<string, any>): { name: string; unit: KitchenUnit; minStock: number; portions: KitchenPortion[] } {
  const name = String(body.name ?? '').trim().slice(0, 60);
  if (name.length < 2) throw new Error('Indique o nome do alimento.');
  if (!isUnit(body.unit)) throw new Error('Escolha como se conta o stock (unidades, quilos ou pratos).');
  const minStock = body.minStock === '' || body.minStock == null ? 0 : Number(body.minStock);
  if (!Number.isFinite(minStock) || minStock < 0 || minStock > 100000) throw new Error('Mínimo inválido.');
  const raw = Array.isArray(body.portions) ? body.portions : [];
  if (raw.length === 0) throw new Error('Crie pelo menos uma porção (ex.: Inteiro, Meio, Dose).');
  if (raw.length > 12) throw new Error('No máximo 12 porções por alimento.');
  const seen = new Set<string>();
  const portions: KitchenPortion[] = raw.map((p: any, i: number) => {
    const pname = String(p?.name ?? '').trim().slice(0, 40);
    const price = Math.round((Number(p?.price) || 0) * 100) / 100;
    const deduct = round3(Number(p?.deduct));
    if (pname.length < 1) throw new Error(`Dê um nome à porção ${i + 1}.`);
    if (!(price > 0) || price > 1e7) throw new Error(`Preço inválido em "${pname}".`);
    if (!Number.isFinite(deduct) || deduct <= 0 || deduct > 1000) throw new Error(`Em "${pname}", diga quanto desconta do stock (maior que 0).`);
    const key = pname.toLowerCase();
    if (seen.has(key)) throw new Error(`A porção "${pname}" está repetida.`);
    seen.add(key);
    const id = typeof p?.id === 'string' && /^[a-z0-9]{1,12}$/i.test(p.id) ? p.id : `p${i + 1}${Math.random().toString(36).slice(2, 6)}`;
    return { id, name: pname, price, deduct };
  });
  return { name, unit: body.unit, minStock: round3(minStock), portions };
}

/** Quantidade de uma entrada ou quebra (em unidades, kg ou pratos). */
export function parseStockQty(v: unknown): number {
  const n = round3(Number(typeof v === 'string' ? v.replace(',', '.') : v));
  if (!Number.isFinite(n) || n <= 0 || n > 100000) throw new Error('Quantidade inválida.');
  return n;
}

