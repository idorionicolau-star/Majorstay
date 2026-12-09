import { describe, it, expect } from 'vitest';
import {
  dishIdOf, portionIdOf, dishRef, normalizeFood, findPortion, portionLabel, portionsLeft,
  formatStock, isLowStock, sanitizeFoodInput, parseStockQty, dishDayKey,
} from '@/lib/dishes';

const now = new Date('2026-12-09T10:00:00Z');

describe('referências de venda', () => {
  it('novas (alimento:porção) e antigas (só alimento)', () => {
    expect(dishIdOf('dish:frango:meio')).toBe('frango');
    expect(portionIdOf('dish:frango:meio')).toBe('meio');
    expect(dishIdOf('dish:d1')).toBe('d1');
    expect(portionIdOf('dish:d1')).toBeNull();
    expect(dishRef('frango', 'dose')).toBe('dish:frango:dose');
  });
});

describe('normalizeFood', () => {
  it('prato do dia antigo vira alimento "em pratos" com uma porção e o stock de hoje', () => {
    const f = normalizeFood('d1', { name: 'Frango com batata', price: 450, available: 5, availableDay: dishDayKey(now), active: true }, now)!;
    expect(f).toMatchObject({ unit: 'prato', stock: 5, legacy: true });
    expect(f.portions).toEqual([{ id: 'p1', name: 'Frango com batata', price: 450, deduct: 1 }]);
  });
  it('prato antigo de ontem: stock 0', () => {
    expect(normalizeFood('d1', { name: 'X', price: 450, available: 5, availableDay: '2000-01-01' }, now)!.stock).toBe(0);
  });
  it('apagado ou inativo: null', () => {
    expect(normalizeFood('d1', { name: 'X', deletedAt: 'x', portions: [] })).toBeNull();
    expect(normalizeFood('d1', { name: 'X', active: false, portions: [] })).toBeNull();
  });
  it('formato novo: ignora porções estragadas', () => {
    const f = normalizeFood('f', { name: 'Frango', unit: 'un', stock: 2.5, minStock: 1, portions: [{ id: 'a', name: 'Meio', price: 650, deduct: 0.5 }, { id: 'b', name: '', price: 1, deduct: 1 }, { id: 'c', name: 'Grátis', price: 0, deduct: 1 }] })!;
    expect(f.portions.map((p) => p.id)).toEqual(['a']);
    expect(f.stock).toBe(2.5);
    expect(f.legacy).toBeUndefined();
  });
});

describe('porções e stock', () => {
  const frango = normalizeFood('f', { name: 'Frango', unit: 'un', stock: 2, minStock: 3, portions: [
    { id: 'int', name: 'Inteiro', price: 1200, deduct: 1 }, { id: 'meio', name: 'Meio', price: 650, deduct: 0.5 }, { id: 'dose', name: 'Dose', price: 350, deduct: 0.25 },
  ] })!;
  it('quantas porções saem com o stock', () => {
    expect(portionsLeft(2, frango.portions[0])).toBe(2);
    expect(portionsLeft(2, frango.portions[1])).toBe(4);
    expect(portionsLeft(2, frango.portions[2])).toBe(8);
    expect(portionsLeft(0.75, { deduct: 0.25 })).toBe(3); // sem erro de vírgula flutuante
    expect(portionsLeft(0, { deduct: 1 })).toBe(0);
  });
  it('porção pedida; referência antiga = primeira', () => {
    expect(findPortion(frango, 'meio')?.name).toBe('Meio');
    expect(findPortion(frango, null)?.name).toBe('Inteiro');
    expect(findPortion(frango, 'nao')).toBeNull();
  });
  it('nome para vender', () => {
    expect(portionLabel(frango, frango.portions[1])).toBe('Frango (Meio)');
    expect(portionLabel({ name: 'Arroz' }, { name: 'arroz' })).toBe('Arroz');
  });
  it('a acabar e texto do stock', () => {
    expect(isLowStock(frango)).toBe(true);
    expect(isLowStock({ stock: 5, minStock: 0 })).toBe(false);
    expect(formatStock(2, 'un')).toBe('2 unidades');
    expect(formatStock(1, 'prato')).toBe('1 prato');
    expect(formatStock(3.5, 'kg')).toBe('3,5 kg');
  });
});

describe('validação do administrador', () => {
  it('aceita frango com Inteiro / Meio / Dose', () => {
    const r = sanitizeFoodInput({ name: ' Frango ', unit: 'un', minStock: '3', portions: [{ name: 'Inteiro', price: 1200, deduct: 1 }, { name: 'Meio', price: '650', deduct: '0.5' }] });
    expect(r.name).toBe('Frango');
    expect(r.minStock).toBe(3);
    expect(r.portions).toHaveLength(2);
    expect(r.portions[1]).toMatchObject({ name: 'Meio', price: 650, deduct: 0.5 });
  });
  it('mantém o id das porções existentes', () => {
    const r = sanitizeFoodInput({ name: 'Frango', unit: 'un', portions: [{ id: 'meio', name: 'Meio', price: 650, deduct: 0.5 }] });
    expect(r.portions[0].id).toBe('meio');
  });
  it('recusa o que não faz sentido', () => {
    expect(() => sanitizeFoodInput({ name: 'F', unit: 'un', portions: [{ name: 'A', price: 1, deduct: 1 }] })).toThrow(/nome/);
    expect(() => sanitizeFoodInput({ name: 'Frango', unit: 'caixa', portions: [{ name: 'A', price: 1, deduct: 1 }] })).toThrow(/stock/);
    expect(() => sanitizeFoodInput({ name: 'Frango', unit: 'un', portions: [] })).toThrow(/porção/);
    expect(() => sanitizeFoodInput({ name: 'Frango', unit: 'un', portions: [{ name: 'Meio', price: 0, deduct: 0.5 }] })).toThrow(/Preço/);
    expect(() => sanitizeFoodInput({ name: 'Frango', unit: 'un', portions: [{ name: 'Meio', price: 650, deduct: 0 }] })).toThrow(/desconta/);
    expect(() => sanitizeFoodInput({ name: 'Frango', unit: 'un', portions: [{ name: 'Meio', price: 650, deduct: 0.5 }, { name: 'meio', price: 600, deduct: 0.5 }] })).toThrow(/repetida/);
  });
  it('quantidade de entrada/quebra', () => {
    expect(parseStockQty('2,5')).toBe(2.5);
    expect(() => parseStockQty(0)).toThrow();
    expect(() => parseStockQty('abc')).toThrow();
  });
});
