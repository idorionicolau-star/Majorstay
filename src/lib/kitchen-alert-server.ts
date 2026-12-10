import 'server-only';
import { Resend } from 'resend';
import { BRAND } from '@/lib/brand';
import { initializeAdmin } from '@/lib/firebase-admin';
import { companyRecipients } from '@/lib/followups-server';
import { criticalStockEmails, kitchenLowStockEmail, type LowStockItem } from '@/lib/kitchen-report';

/**
 * Aviso por e-mail quando um alimento da cozinha chega ao mínimo.
 * Vai para os e-mails marcados para "stock crítico" nas Definições; se não houver nenhum, para o Admin/Dono.
 * Nunca lança erro: vender ou registar uma quebra não pode falhar por causa do e-mail.
 */
export async function sendKitchenLowStockEmail(companyId: string, items: LowStockItem[]): Promise<void> {
  if (!items.length) return;
  try {
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) return;
    const db = initializeAdmin().firestore();
    const c = await db.doc(`companies/${companyId}`).get();
    if (!c.exists) return;
    let emails = criticalStockEmails(c.get('notificationSettings'));
    if (!emails.length) emails = (await companyRecipients(db, c)).emails;
    if (!emails.length) return;
    const mail = kitchenLowStockEmail({ company: String(c.get('name') || 'a empresa'), brand: BRAND.name, appUrl: BRAND.appUrl, items });
    const res = await new Resend(apiKey).emails.send({ from: `${BRAND.name} <assistant@majorgroup.app>`, to: emails, subject: mail.subject, html: mail.html });
    if (res?.error) console.error('[kitchen-alert] recusado:', companyId, res.error);
  } catch (e) {
    console.error('[kitchen-alert]', companyId, e);
  }
}
