// Uma só pergunta ao servidor, partilhada por todos os componentes do ecrã que precisam da mesma informação.
// Antes, a barra do turno, os totais e o lembrete perguntavam cada um por sua conta (de 10 em 10 s, 20 s e 60 s),
// e cada pergunta custava leituras na cota diária do Firestore.

const isVisible = () => typeof document === 'undefined' || document.visibilityState === 'visible';

export type SharedPollOptions<T> = {
  /** De quanto em quanto tempo volta a perguntar (só com o ecrã visível). Pode depender do último valor. */
  intervalMs: number | ((value: T | undefined) => number);
  /** Pedidos normais (ao voltar à janela, ao abrir outro componente) não repetem se a última resposta é mais recente que isto. */
  minGapMs: number;
};

export class SharedPoll<T> {
  private key: string | null = null;
  private value: T | undefined;
  private at = 0;
  private inflight: Promise<void> | null = null;
  private subs = new Set<() => void>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private seq = 0;

  constructor(
    private fetcher: (key: string) => Promise<T | undefined>,
    private opts: SharedPollOptions<T>,
    private now: () => number = Date.now,
  ) {}

  private onWake = () => { if (this.key && isVisible()) void this.refresh(this.key); };

  /** Último valor conhecido para esta chave (undefined = ainda não carregou). */
  get(key: string): T | undefined { return this.key === key ? this.value : undefined; }

  /** Pergunta ao servidor. `force` ignora o intervalo mínimo (ex.: logo a seguir a abrir ou fechar o turno). */
  refresh(key: string, force = false): Promise<void> {
    if (key !== this.key) { this.key = key; this.value = undefined; this.at = 0; this.inflight = null; }
    if (this.inflight) return force ? this.inflight.then(() => this.refresh(key, true)) : this.inflight;
    if (!force && this.at && this.now() - this.at < this.opts.minGapMs) return Promise.resolve();
    const p: Promise<void> = this.run(key, ++this.seq);
    this.inflight = p;
    return p;
  }

  private async run(key: string, id: number): Promise<void> {
    try {
      const v = await this.fetcher(key);
      if (this.key === key && v !== undefined) { this.value = v; this.at = this.now(); this.emit(); }
    } catch { /* sem ligação: tenta na próxima vez */ }
    finally {
      if (this.seq === id) this.inflight = null; // outra pergunta mais recente já está a decorrer: não a apaga
      this.schedule();
    }
  }

  subscribe(key: string, fn: () => void): () => void {
    this.subs.add(fn);
    if (this.subs.size === 1 && typeof window !== 'undefined') {
      document.addEventListener('visibilitychange', this.onWake);
      window.addEventListener('focus', this.onWake);
    }
    void this.refresh(key);
    if (!this.timer && !this.inflight) this.schedule();
    return () => {
      this.subs.delete(fn);
      if (this.subs.size === 0) {
        if (typeof window !== 'undefined') {
          document.removeEventListener('visibilitychange', this.onWake);
          window.removeEventListener('focus', this.onWake);
        }
        if (this.timer) { clearTimeout(this.timer); this.timer = null; }
      }
    };
  }

  private schedule() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    if (this.subs.size === 0 || !this.key) return;
    const ms = typeof this.opts.intervalMs === 'function' ? this.opts.intervalMs(this.value) : this.opts.intervalMs;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.key && isVisible()) void this.refresh(this.key);
      else this.schedule();
    }, ms);
  }

  private emit() { for (const fn of Array.from(this.subs)) fn(); }
}
