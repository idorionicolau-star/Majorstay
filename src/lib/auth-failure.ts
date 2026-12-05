import { NextResponse } from 'next/server';

// Porque é que o servidor não conseguiu confirmar quem é o utilizador.
// Antes, qualquer falha (até a base de dados sem cota) aparecia como "Sessão expirada", o que enganava toda a gente.

export type AuthFailure = 'quota' | 'server';

export const QUOTA_MESSAGE = 'O sistema atingiu o limite diário de utilização. Avise o administrador do sistema.';
export const SERVER_MESSAGE = 'Falha no servidor. Tente de novo daqui a pouco.';
export const SESSION_MESSAGE = 'Sessão expirada. Por favor autentique-se novamente.';

const failures = new WeakMap<Request, AuthFailure>();

export function markAuthFailure(req: Request, reason: AuthFailure) { failures.set(req, reason); }

/** Erro de cota do Firestore (plano gratuito esgotado ou limite atingido). */
export function isQuotaError(e: unknown): boolean {
  const err = e as { code?: unknown; message?: unknown } | null;
  const code = err?.code;
  const msg = String(err?.message || '');
  return code === 8 || code === 'resource-exhausted' || /RESOURCE_EXHAUSTED|quota exceeded/i.test(msg);
}

/** Resposta quando verifyIdToken devolveu null: sessão expirada (401) ou falha do servidor/cota (503). */
export function authFailedResponse(req: Request) {
  const reason = failures.get(req);
  if (reason === 'quota') return NextResponse.json({ error: QUOTA_MESSAGE, code: 'QUOTA' }, { status: 503 });
  if (reason === 'server') return NextResponse.json({ error: SERVER_MESSAGE, code: 'SERVER' }, { status: 503 });
  return NextResponse.json({ error: SESSION_MESSAGE }, { status: 401 });
}

/** Para o catch das rotas: cota esgotada tem mensagem própria; o resto fica com a mensagem da rota. */
export function serverErrorResponse(e: unknown, fallback: string) {
  if (isQuotaError(e)) return NextResponse.json({ error: QUOTA_MESSAGE, code: 'QUOTA' }, { status: 503 });
  return NextResponse.json({ error: fallback }, { status: 500 });
}
