// Memória curta do servidor (1 minuto) para dados que mudam pouco e que cada pedido da app voltava a ler:
// quem é o utilizador e o seu papel no alojamento. Cada leitura conta para a cota diária do Firestore.
// Só vive enquanto a instância do servidor estiver quente; se não houver, lê da base de dados como antes.

type Entry<T> = { at: number; value: T };
const MAX_ENTRIES = 1000;

let enabledOverride: boolean | null = null;
/** Só para testes: liga/desliga a memória (nos testes está desligada por omissão, para cada teste ler o que preparou). */
export function setServerCacheEnabled(v: boolean | null) { enabledOverride = v; }
const cacheEnabled = () => enabledOverride ?? process.env.NODE_ENV !== 'test';

export class TtlCache<T> {
  private m = new Map<string, Entry<T>>();
  constructor(private ttlMs: number, private now: () => number = Date.now) {}
  get(key: string): T | undefined {
    if (!cacheEnabled()) return undefined;
    const e = this.m.get(key);
    if (!e) return undefined;
    if (this.now() - e.at > this.ttlMs) { this.m.delete(key); return undefined; }
    return e.value;
  }
  set(key: string, value: T) {
    if (!cacheEnabled()) return;
    if (this.m.size >= MAX_ENTRIES) this.m.clear();
    this.m.set(key, { at: this.now(), value });
  }
  clear() { this.m.clear(); }
}

/** Igual a um DocumentSnapshot nas partes que as rotas usam (exists, data()). */
export type CachedDoc = { exists: boolean; data: () => Record<string, any> };

type DocReader = { doc: (path: string) => { get: () => Promise<{ exists: boolean; data: () => Record<string, any> | undefined }> } };

const employees = new TtlCache<{ exists: boolean; data: Record<string, any> }>(60_000);

/** Ficha do funcionário (papel e permissões), guardada 1 minuto. Mudanças de permissão valem no máximo 1 minuto depois. */
export async function getEmployeeCached(db: DocReader, companyId: string, uid: string): Promise<CachedDoc> {
  const key = `${companyId}/${uid}`;
  let v = employees.get(key);
  if (!v) {
    const snap = await db.doc(`companies/${companyId}/employees/${uid}`).get();
    v = { exists: snap.exists, data: snap.data() || {} };
    employees.set(key, v);
  }
  const data = v.data;
  return { exists: v.exists, data: () => data };
}

export function clearServerCaches() { employees.clear(); }
