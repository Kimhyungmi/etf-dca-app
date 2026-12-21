import { initializeApp } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js";
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  signInWithRedirect,
  getRedirectResult,
  signOut as firebaseSignOut,
  onAuthStateChanged
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import {
  getFirestore,
  doc,
  getDoc,
  setDoc,
  collection,
  getDocs,
  addDoc,
  updateDoc,
  deleteDoc,
  writeBatch,
  query,
  orderBy,
  serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";

export const firebaseConfig = {
  apiKey: "AIzaSyC9Mmdz8GCvJB42up7pcSW4nyELcgmHOWY",
  authDomain: "etf-dca-pwa.firebaseapp.com",
  projectId: "etf-dca-pwa",
  storageBucket: "etf-dca-pwa.firebasestorage.app",
  messagingSenderId: "191177068031",
  appId: "1:191177068031:web:5b166a3fb16165fa05abca"
};

const GUEST_STORAGE_KEY = "etf_dca_pwa_guest_v1";

const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);
export const db = getFirestore(app);

const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: "select_account" });

export async function handleRedirectStartup() {
  try {
    return await getRedirectResult(auth);
  } catch (err) {
    console.warn("[Auth] Redirect result check warning:", err);
    return null;
  }
}

export async function signInWithGoogle() {
  const isStandalone =
    window.matchMedia?.("(display-mode: standalone)").matches ||
    window.navigator.standalone === true;

  try {
    return await signInWithPopup(auth, googleProvider);
  } catch (err) {
    const fallbackCodes = new Set([
      "auth/popup-blocked",
      "auth/operation-not-supported-in-this-environment",
      "auth/web-storage-unsupported"
    ]);
    if (isStandalone || fallbackCodes.has(err?.code)) {
      await signInWithRedirect(auth, googleProvider);
      return null;
    }
    throw err;
  }
}

export async function signOutUser() {
  await firebaseSignOut(auth);
}

export function subscribeAuth(callback) {
  return onAuthStateChanged(auth, callback);
}

// ---------------------------------------------------------------------------
// Guest LocalStorage Helpers
// ---------------------------------------------------------------------------
function readGuestStore() {
  try {
    const raw = localStorage.getItem(GUEST_STORAGE_KEY);
    if (!raw) return { profile: null, transactions: [], cash: {} };
    const parsed = JSON.parse(raw);
    return {
      profile: parsed.profile || null,
      transactions: Array.isArray(parsed.transactions) ? parsed.transactions : [],
      cash: parsed.cash && typeof parsed.cash === "object" ? parsed.cash : {}
    };
  } catch {
    return { profile: null, transactions: [], cash: {} };
  }
}

function writeGuestStore(data) {
  localStorage.setItem(GUEST_STORAGE_KEY, JSON.stringify(data));
}

export function hasGuestLocalData() {
  const guest = readGuestStore();
  return guest.transactions.length > 0 || guest.profile !== null;
}

// ---------------------------------------------------------------------------
// Unified DataStore (Firestore when authenticated, LocalStorage in Guest Mode)
// ---------------------------------------------------------------------------
export function createDataStore(user) {
  const uid = user?.uid || null;

  async function loadAll() {
    if (!uid) {
      return readGuestStore();
    }

    const profileRef = doc(db, "users", uid, "settings", "profile");
    const txCol = collection(db, "users", uid, "transactions");
    const cashCol = collection(db, "users", uid, "cash");

    const [profileSnap, txSnap, cashSnap] = await Promise.all([
      getDoc(profileRef),
      getDocs(query(txCol, orderBy("date", "asc"))),
      getDocs(cashCol)
    ]);

    const profile = profileSnap.exists() ? profileSnap.data() : null;
    const transactions = txSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
    const cash = {};
    cashSnap.docs.forEach((d) => {
      cash[d.id] = d.data();
    });

    return { profile, transactions, cash };
  }

  async function saveProfile(profile) {
    if (!uid) {
      const guest = readGuestStore();
      guest.profile = profile;
      writeGuestStore(guest);
      return profile;
    }
    const profileRef = doc(db, "users", uid, "settings", "profile");
    await setDoc(
      profileRef,
      { ...profile, updatedAt: serverTimestamp() },
      { merge: true }
    );
    return profile;
  }

  async function addTransaction(tx) {
    const cleanTx = {
      date: String(tx.date),
      account: String(tx.account || "ISA"),
      type: String(tx.type || "BUY"),
      ticker: String(tx.ticker),
      qty: Number(tx.qty),
      price: Number(tx.price),
      note: String(tx.note || "")
    };

    if (!uid) {
      const guest = readGuestStore();
      const id = `local_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const created = { id, ...cleanTx };
      guest.transactions.push(created);
      guest.transactions.sort((a, b) => a.date.localeCompare(b.date));
      writeGuestStore(guest);
      return created;
    }

    const txCol = collection(db, "users", uid, "transactions");
    const docRef = await addDoc(txCol, {
      ...cleanTx,
      createdAt: serverTimestamp()
    });
    return { id: docRef.id, ...cleanTx };
  }

  async function addTransactionsBatch(txList) {
    if (!txList || txList.length === 0) return [];
    if (!uid) {
      const guest = readGuestStore();
      const added = txList.map((tx, idx) => ({
        id: `local_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 6)}`,
        date: String(tx.date),
        account: String(tx.account || "ISA"),
        type: String(tx.type || "BUY"),
        ticker: String(tx.ticker),
        qty: Number(tx.qty),
        price: Number(tx.price),
        note: String(tx.note || "")
      }));
      guest.transactions.push(...added);
      guest.transactions.sort((a, b) => a.date.localeCompare(b.date));
      writeGuestStore(guest);
      return added;
    }

    const batch = writeBatch(db);
    const txCol = collection(db, "users", uid, "transactions");
    const added = [];
    for (const tx of txList) {
      const ref = doc(txCol);
      const cleanTx = {
        date: String(tx.date),
        account: String(tx.account || "ISA"),
        type: String(tx.type || "BUY"),
        ticker: String(tx.ticker),
        qty: Number(tx.qty),
        price: Number(tx.price),
        note: String(tx.note || "")
      };
      batch.set(ref, { ...cleanTx, createdAt: serverTimestamp() });
      added.push({ id: ref.id, ...cleanTx });
    }
    await batch.commit();
    return added;
  }

  async function updateTransaction(txId, tx) {
    const cleanTx = {
      date: String(tx.date),
      account: String(tx.account || "ISA"),
      type: String(tx.type || "BUY"),
      ticker: String(tx.ticker),
      qty: Number(tx.qty),
      price: Number(tx.price),
      note: String(tx.note || "")
    };

    if (!uid) {
      const guest = readGuestStore();
      const idx = guest.transactions.findIndex((t) => t.id === txId);
      if (idx >= 0) {
        guest.transactions[idx] = { id: txId, ...cleanTx };
        guest.transactions.sort((a, b) => a.date.localeCompare(b.date));
        writeGuestStore(guest);
      }
      return { id: txId, ...cleanTx };
    }

    const txRef = doc(db, "users", uid, "transactions", txId);
    await updateDoc(txRef, { ...cleanTx, updatedAt: serverTimestamp() });
    return { id: txId, ...cleanTx };
  }

  async function deleteTransaction(txId) {
    if (!uid) {
      const guest = readGuestStore();
      guest.transactions = guest.transactions.filter((t) => t.id !== txId);
      writeGuestStore(guest);
      return;
    }
    await deleteDoc(doc(db, "users", uid, "transactions", txId));
  }

  async function replaceAllTransactions(txList) {
    const normalized = (Array.isArray(txList) ? txList : [])
      .filter((tx) => tx && tx.date && tx.ticker)
      .map((tx, idx) => ({
        id:
          tx.id && typeof tx.id === "string"
            ? tx.id
            : `restored_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 6)}`,
        date: String(tx.date),
        account: String(tx.account || "ISA"),
        type: String(tx.type || "BUY"),
        ticker: String(tx.ticker),
        qty: Number(tx.qty || 0),
        price: Number(tx.price || 0),
        note: String(tx.note || "")
      }));

    if (!uid) {
      const guest = readGuestStore();
      guest.transactions = normalized.sort((a, b) => a.date.localeCompare(b.date));
      writeGuestStore(guest);
      return guest.transactions;
    }

    const txCol = collection(db, "users", uid, "transactions");
    const existingSnap = await getDocs(txCol);
    const CHUNK = 400;

    // Delete existing transactions in chunks
    const docsToDelete = existingSnap.docs;
    for (let i = 0; i < docsToDelete.length; i += CHUNK) {
      const batch = writeBatch(db);
      for (const d of docsToDelete.slice(i, i + CHUNK)) {
        batch.delete(d.ref);
      }
      await batch.commit();
    }

    // Write restored transactions in chunks
    const added = [];
    for (let i = 0; i < normalized.length; i += CHUNK) {
      const batch = writeBatch(db);
      for (const tx of normalized.slice(i, i + CHUNK)) {
        const ref = doc(txCol);
        const cleanTx = {
          date: tx.date,
          account: tx.account,
          type: tx.type,
          ticker: tx.ticker,
          qty: tx.qty,
          price: tx.price,
          note: tx.note
        };
        batch.set(ref, { ...cleanTx, createdAt: serverTimestamp() });
        added.push({ id: ref.id, ...cleanTx });
      }
      await batch.commit();
    }
    return added;
  }

  async function importGuestToCloud() {
    if (!uid) return false;
    const guest = readGuestStore();
    if (!guest.profile && guest.transactions.length === 0) return false;

    if (guest.profile) {
      await saveProfile(guest.profile);
    }
    if (guest.transactions.length > 0) {
      await addTransactionsBatch(guest.transactions);
    }
    localStorage.removeItem(GUEST_STORAGE_KEY);
    return true;
  }

  return {
    isCloud: Boolean(uid),
    uid,
    loadAll,
    saveProfile,
    addTransaction,
    addTransactionsBatch,
    updateTransaction,
    deleteTransaction,
    replaceAllTransactions,
    importGuestToCloud
  };
}
