import * as admin from 'firebase-admin';
import { isSuperAdminEmail } from '@/lib/super-admin';
import { TtlCache } from '@/lib/server-cache';
import { isQuotaError, markAuthFailure } from '@/lib/auth-failure';

function getCredential() {
    const serviceAccountKey = process.env.FIREBASE_SERVICE_ACCOUNT_KEY;
    if (serviceAccountKey) {
        try {
            let parsed = JSON.parse(serviceAccountKey);
            if (typeof parsed === 'string') parsed = JSON.parse(parsed);
            return admin.credential.cert(parsed);
        } catch (e) {
            console.error('Failed to parse FIREBASE_SERVICE_ACCOUNT_KEY:', e);
        }
    }
    // Fallback for environments with GOOGLE_APPLICATION_CREDENTIALS set
    return admin.credential.applicationDefault();
}

export function initializeAdmin() {
    if (admin.apps.length === 0) {
        admin.initializeApp({
            credential: getCredential(),
            projectId: process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID,
        });
    }
    return admin;
}

const userProfiles = new TtlCache<{ exists: boolean; data: Record<string, any> }>(60_000);

export async function verifyIdToken(req: Request) {
    const authHeader = req.headers.get('Authorization');
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
        return null;
    }

    const token = authHeader.split('Bearer ')[1];
    let adminApp: typeof admin;
    let decodedToken: admin.auth.DecodedIdToken;
    try {
        adminApp = initializeAdmin();
        decodedToken = await adminApp.auth().verifyIdToken(token);
    } catch (error) {
        console.error('Error verifying Firebase ID token:', error);
        // token errado ou expirado (auth/...): sessão expirada. O resto (credenciais, rede do Google): falha do servidor.
        const code = String((error as { code?: unknown })?.code || '');
        if (!code.startsWith('auth/') || code === 'auth/internal-error') markAuthFailure(req, 'server');
        return null;
    }

    // Perfil do utilizador (empresa e super-administrador): guardado 1 minuto, porque a app pergunta muitas vezes
    // e cada leitura conta para a cota diária do Firestore.
    try {
        let profile = userProfiles.get(decodedToken.uid);
        let fresh = false;
        if (!profile) {
            const userDoc = await adminApp.firestore().doc(`users/${decodedToken.uid}`).get();
            profile = { exists: userDoc.exists, data: userDoc.data() || {} };
            fresh = true;
        }
        if (profile.exists) {
            const userData = profile.data;
            let superAdmin = userData?.superAdmin === true;
            // Os emails de super-administrador (lib/super-admin.ts), com o email verificado (ex.: entrada com Google),
            // ganham a marca no Firestore sozinhos — as regras do Firestore também a exigem. Antes era preciso pô-la à mão.
            if (!superAdmin && decodedToken.email_verified && isSuperAdminEmail(decodedToken.email)) {
                superAdmin = true;
                await adminApp.firestore().doc(`users/${decodedToken.uid}`).set({ superAdmin: true }, { merge: true }).catch((e) => console.error('superAdmin flag', e));
                profile = { exists: true, data: { ...userData, superAdmin: true } };
                fresh = true;
            }
            if (fresh) userProfiles.set(decodedToken.uid, profile);
            return {
                ...decodedToken,
                companyId: userData?.companyId || null,
                superAdmin,
            };
        }
        if (fresh) userProfiles.set(decodedToken.uid, profile);
        return decodedToken;
    } catch (error) {
        // o token está certo, mas a base de dados não respondeu (cota esgotada, falha): não é "sessão expirada"
        console.error('Error loading user profile for token:', error);
        markAuthFailure(req, isQuotaError(error) ? 'quota' : 'server');
        return null;
    }
}
