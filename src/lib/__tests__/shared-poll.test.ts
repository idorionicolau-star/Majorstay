import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SharedPoll } from '@/lib/shared-poll';

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('SharedPoll: uma só pergunta partilhada', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('vários componentes ao mesmo tempo = uma pergunta', async () => {
    const fetcher = vi.fn(async () => 'ok');
    const poll = new SharedPoll<string>(fetcher, { intervalMs: 120_000, minGapMs: 15_000 });
    const a = vi.fn(); const b = vi.fn(); const c = vi.fn();
    poll.subscribe('h1', a); poll.subscribe('h1', b); poll.subscribe('h1', c);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(poll.get('h1')).toBe('ok');
    expect(a).toHaveBeenCalled(); expect(b).toHaveBeenCalled(); expect(c).toHaveBeenCalled();
  });

  it('pedido normal não repete antes do intervalo mínimo; forçado repete', async () => {
    const fetcher = vi.fn(async () => 'ok');
    const poll = new SharedPoll<string>(fetcher, { intervalMs: 120_000, minGapMs: 15_000 });
    await poll.refresh('h1');
    await poll.refresh('h1');
    expect(fetcher).toHaveBeenCalledTimes(1);
    await poll.refresh('h1', true);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('forçar enquanto há uma pergunta a decorrer faz outra a seguir (estado novo depois de abrir o turno)', async () => {
    let n = 0;
    const fetcher = vi.fn(async () => { await new Promise((r) => setTimeout(r, 100)); return `v${++n}`; });
    const poll = new SharedPoll<string>(fetcher, { intervalMs: 120_000, minGapMs: 15_000 });
    const first = poll.refresh('h1');
    const forced = poll.refresh('h1', true);
    await vi.advanceTimersByTimeAsync(250);
    await first; await forced;
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(poll.get('h1')).toBe('v2');
  });

  it('volta a perguntar só ao fim do intervalo e pára quando ninguém precisa', async () => {
    const fetcher = vi.fn(async () => 'ok');
    const poll = new SharedPoll<string>(fetcher, { intervalMs: 120_000, minGapMs: 15_000 });
    const stop = poll.subscribe('h1', () => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(119_000);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(fetcher).toHaveBeenCalledTimes(2);
    stop();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('intervalo pode depender do valor (mais rápido com pedidos ativos)', async () => {
    const fetcher = vi.fn(async () => 1);
    const poll = new SharedPoll<number>(fetcher, { intervalMs: (v) => (v ? 15_000 : 30_000), minGapMs: 5_000 });
    poll.subscribe('h1', () => {});
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(15_500);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('sem ligação: guarda o último valor e tenta mais tarde', async () => {
    const fetcher = vi.fn<(k: string) => Promise<string | undefined>>().mockResolvedValueOnce('ok').mockRejectedValueOnce(new Error('rede'));
    const poll = new SharedPoll<string>(fetcher, { intervalMs: 120_000, minGapMs: 0 });
    await poll.refresh('h1');
    await poll.refresh('h1', true);
    expect(poll.get('h1')).toBe('ok');
  });

  it('outra empresa: não mostra o valor da anterior', async () => {
    const fetcher = vi.fn(async (k: string) => `dados-${k}`);
    const poll = new SharedPoll<string>(fetcher, { intervalMs: 120_000, minGapMs: 15_000 });
    await poll.refresh('h1');
    expect(poll.get('h2')).toBeUndefined();
    await poll.refresh('h2');
    expect(poll.get('h2')).toBe('dados-h2');
    expect(poll.get('h1')).toBeUndefined();
    await flush;
  });
});
