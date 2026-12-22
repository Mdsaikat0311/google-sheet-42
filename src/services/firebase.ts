import { initializeApp, getApps, FirebaseApp } from 'firebase/app';
import { getAuth, Auth } from 'firebase/auth';
import {
  getFirestore,
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
  memoryLocalCache,
  Firestore,
  doc,
  getDocFromServer,
} from 'firebase/firestore';
import { getAnalytics, isSupported as isAnalyticsSupported, Analytics } from 'firebase/analytics';
import { getFirebaseConfig } from './firebaseConfig';

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export class FirestoreOfflineError extends Error {
  readonly isOffline = true;
  readonly operationType: OperationType;
  readonly path: string | null;

  constructor(message: string, operationType: OperationType, path: string | null) {
    super(message);
    this.name = 'FirestoreOfflineError';
    this.operationType = operationType;
    this.path = path;
  }
}

export function isFirestoreOfflineError(error: unknown): boolean {
  if (!error) return false;
  if (error instanceof FirestoreOfflineError || (error as any)?.isOffline === true) {
    return true;
  }
  const code = String((error as any)?.code || '').toLowerCase();
  if (code === 'unavailable' || code === 'deadline-exceeded') {
    return true;
  }
  const msg = String((error as any)?.message || error || '').toLowerCase();
  return (
    msg.includes('client is offline') ||
    msg.includes('could not reach cloud firestore backend') ||
    msg.includes("backend didn't respond") ||
    msg.includes('unavailable') ||
    msg.includes('network error')
  );
}

const config = getFirebaseConfig();

export const firebaseApp: FirebaseApp = !getApps().length
  ? initializeApp(config)
  : getApps()[0];

export const auth: Auth = getAuth(firebaseApp);

function createFirestoreInstance(): Firestore {
  const databaseId = config.firestoreDatabaseId;
  const getExisting = () =>
    databaseId ? getFirestore(firebaseApp, databaseId) : getFirestore(firebaseApp);

  const isBrowser = typeof window !== 'undefined';
  const transportSettings = isBrowser
    ? {
        experimentalForceLongPolling: true,
        experimentalLongPollingOptions: { timeoutSeconds: 20 },
        ignoreUndefinedProperties: true,
      }
    : { ignoreUndefinedProperties: true };

  try {
    return initializeFirestore(
      firebaseApp,
      isBrowser
        ? {
            ...transportSettings,
            localCache: persistentLocalCache({
              tabManager: persistentMultipleTabManager(),
            }),
          }
        : transportSettings,
      databaseId
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('already been called') || msg.includes('already exists')) {
      return getExisting();
    }
    try {
      return initializeFirestore(
        firebaseApp,
        isBrowser
          ? { ...transportSettings, localCache: memoryLocalCache() }
          : transportSettings,
        databaseId
      );
    } catch {
      return getExisting();
    }
  }
}

export const db: Firestore = createFirestoreInstance();

export let analytics: Analytics | null = null;
if (typeof window !== 'undefined' && config.measurementId) {
  void isAnalyticsSupported()
    .then((supported) => {
      if (supported) {
        analytics = getAnalytics(firebaseApp);
      }
    })
    .catch(() => {
      analytics = null;
    });
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

let connectionTested = false;
export async function testConnection(): Promise<void> {
  if (connectionTested) return;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return;
  }
  connectionTested = true;
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (isFirestoreOfflineError(error)) {
      console.warn(
        'Firestore backend temporarily unreachable; operating with local cache until connected.'
      );
    }
  }
}

if (typeof window !== 'undefined') {
  window.setTimeout(() => {
    void testConnection();
  }, 1500);
}
