'use strict';

const { getFirestore, FieldValue } = require('firebase-admin/firestore');
const { onCall, HttpsError } = require('firebase-functions/v2/https');

const db = getFirestore();
const DEFAULT_MINIMUM_BALANCE_MAD = 50;
const MANUAL_METHODS = ['cashplus', 'wafacash', 'bank'];

async function requireAdmin(uid, token = {}) {
  if (token.admin === true) return;
  const admin = await db.collection('admins').doc(uid).get();
  if (!admin.exists) throw new HttpsError('permission-denied', 'Accès administrateur requis.');
}

async function walletSettings() {
  const snap = await db.collection('wallet_settings').doc('default').get();
  const data = snap.exists ? snap.data() : {};
  return {
    minimumBalanceMAD: Number(data.minimumBalanceMAD ?? DEFAULT_MINIMUM_BALANCE_MAD),
    // Keep commission unset until Brikool chooses a percentage.
    commissionPercent: Number.isFinite(data.commissionPercent) ? Number(data.commissionPercent) : null,
    acceptedMethods: Array.isArray(data.acceptedMethods) ? data.acceptedMethods : ['card', ...MANUAL_METHODS],
  };
}

exports.setTechnicianAvailability = onCall({ region: 'europe-west1' }, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Connexion requise.');
  const uid = request.auth.uid;
  const isOnline = request.data?.isOnline === true;
  const techRef = db.collection('technicians').doc(uid);

  // Turning OFF must always remain possible, even with an empty wallet.
  // Keep this path simple so an insufficient balance can never block logout.
  if (!isOnline) {
    const techSnap = await techRef.get();
    if (!techSnap.exists) throw new HttpsError('not-found', 'Profil technicien introuvable.');
    await techRef.update({ isOnline: false });
    return { success: true, isOnline: false };
  }

  const settingsRef = db.collection('wallet_settings').doc('default');
  await db.runTransaction(async (tx) => {
    const techSnap = await tx.get(techRef);
    const settingsSnap = await tx.get(settingsRef);
    if (!techSnap.exists) throw new HttpsError('not-found', 'Profil technicien introuvable.');
    const tech = techSnap.data();
    if (tech.isBanned === true || tech.isSuspended === true || tech.isBlocked === true) {
      throw new HttpsError('permission-denied', 'Votre compte ne peut pas passer en ligne.');
    }
    const settings = settingsSnap.exists ? settingsSnap.data() : {};
    const minimumBalanceMAD = Number(settings.minimumBalanceMAD ?? DEFAULT_MINIMUM_BALANCE_MAD);
    const balance = Number(tech.walletBalance || 0);
    if (balance < minimumBalanceMAD) {
      throw new HttpsError('failed-precondition',
        'Solde insuffisant. Un minimum de ' + minimumBalanceMAD + ' MAD est requis.');
    }
    tx.update(techRef, { isOnline: true });
  });
  return { success: true, isOnline: true };
});

exports.acceptTechnicianRequest = onCall({ region: 'europe-west1' }, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Connexion requise.');
  const uid = request.auth.uid;
  const requestId = String(request.data?.requestId || '');
  const transportFeeMAD = Number(request.data?.transportFeeMAD || 0);
  if (!requestId || !Number.isFinite(transportFeeMAD) || transportFeeMAD < 0 || transportFeeMAD > 1000) {
    throw new HttpsError('invalid-argument', 'Demande ou frais de transport invalides.');
  }

  const techRef = db.collection('technicians').doc(uid);
  const jobRef = db.collection('requests').doc(requestId);
  const settings = await walletSettings();

  const activeJobs = await db.collection('requests')
    .where('techId', '==', uid)
    .where('status', 'in', ['accepted', 'en_route', 'in_progress'])
    .limit(1).get();
  if (!activeJobs.empty) {
    throw new HttpsError('failed-precondition', 'Vous avez déjà une commande en cours.');
  }

  let insufficientBalance = false;
  await db.runTransaction(async (tx) => {
    const techSnap = await tx.get(techRef);
    const jobSnap = await tx.get(jobRef);
    if (!techSnap.exists) throw new HttpsError('not-found', 'Profil technicien introuvable.');
    const tech = techSnap.data();
    const balance = Number(tech.walletBalance || 0);
    if (tech.isOnline !== true) {
      throw new HttpsError('failed-precondition', 'Vous devez être en ligne pour accepter une demande.');
    }
    if (tech.isBanned === true || tech.isSuspended === true || tech.isBlocked === true) {
      throw new HttpsError('permission-denied', 'Votre compte ne peut pas accepter de demande.');
    }
    if (balance < settings.minimumBalanceMAD) {
      tx.update(techRef, { isOnline: false });
      insufficientBalance = true;
      return;
    }
    if (!jobSnap.exists || !['pending', 'open'].includes(jobSnap.data().status)) {
      throw new HttpsError('failed-precondition', 'Cette demande n’est plus disponible.');
    }
    const job = jobSnap.data();
    const requestedSkill = String(job.serviceType || '').toLowerCase().replace(/^sos_/, '');
    const skills = Array.isArray(tech.skills) ? tech.skills : [];
    const services = Array.isArray(tech.servicesProvided) ? tech.servicesProvided : [];
    if (!skills.includes(requestedSkill) && !services.includes(requestedSkill) &&
        job.preferredTechId !== uid) {
      throw new HttpsError('permission-denied', 'Cette demande ne correspond pas à vos services.');
    }
    const budget = Number(job.budgetMAD || 0);
    if (!Number.isFinite(budget) || budget <= 0) {
      throw new HttpsError('failed-precondition', 'Budget de la demande invalide.');
    }
    tx.update(jobRef, {
      techId: uid,
      priceQuoteMAD: budget,
      transportFeeMAD,
      commissionMAD: 0,
      status: 'accepted',
      acceptedAt: FieldValue.serverTimestamp(),
    });
  });
  if (insufficientBalance) {
    throw new HttpsError('failed-precondition',
      'Solde insuffisant : ' + settings.minimumBalanceMAD + ' MAD minimum pour accepter une demande.');
  }
  return { success: true };
});

exports.createManualWalletDeposit = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Connexion requise.');
  const uid = request.auth.uid;
  const amountMAD = Number(request.data?.amountMAD);
  const method = String(request.data?.method || '').toLowerCase();
  const reference = String(request.data?.reference || '').trim().slice(0, 100);
  if (!Number.isFinite(amountMAD) || amountMAD < 50 || amountMAD > 50000) {
    throw new HttpsError('invalid-argument', 'Le montant doit être compris entre 50 et 50 000 MAD.');
  }
  if (!MANUAL_METHODS.includes(method)) {
    throw new HttpsError('invalid-argument', 'Méthode de recharge non prise en charge.');
  }
  const techSnap = await db.collection('technicians').doc(uid).get();
  if (!techSnap.exists) throw new HttpsError('not-found', 'Profil technicien introuvable.');
  const txnRef = db.collection('wallet_transactions').doc();
  await txnRef.create({
    txnId: txnRef.id, techId: uid, amountMAD: Number(amountMAD.toFixed(2)),
    type: 'deposit_request', status: 'pending', method, reference,
    description: 'Demande de recharge via ' + method,
    timestamp: FieldValue.serverTimestamp(),
  });
  return { success: true, transactionId: txnRef.id, status: 'pending' };
});

exports.adminAdjustTechnicianWallet = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Connexion requise.');
  await requireAdmin(request.auth.uid, request.auth.token);
  const techId = String(request.data?.techId || '');
  const direction = String(request.data?.direction || '');
  const amountMAD = Number(request.data?.amountMAD);
  const note = String(request.data?.note || '').trim().slice(0, 300);
  if (!techId || !['credit', 'debit'].includes(direction) ||
      !Number.isFinite(amountMAD) || amountMAD <= 0 || amountMAD > 100000 || !note) {
    throw new HttpsError('invalid-argument', 'Technicien, montant, sens et motif sont obligatoires.');
  }
  const techRef = db.collection('technicians').doc(techId);
  const txnRef = db.collection('wallet_transactions').doc();
  let newBalance = 0;
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(techRef);
    if (!snap.exists) throw new HttpsError('not-found', 'Technicien introuvable.');
    const before = Number(snap.data().walletBalance || 0);
    const delta = direction === 'credit' ? amountMAD : -amountMAD;
    newBalance = Number((before + delta).toFixed(2));
    if (newBalance < 0) throw new HttpsError('failed-precondition', 'Le solde ne peut pas devenir négatif.');
    const settings = await walletSettings();
    tx.update(techRef, {
      walletBalance: newBalance,
      ...(newBalance < settings.minimumBalanceMAD ? { isOnline: false } : {}),
    });
    tx.create(txnRef, {
      txnId: txnRef.id, techId, amountMAD: Number(delta.toFixed(2)),
      type: 'admin_adjustment', status: 'completed', method: 'admin',
      description: note, adjustedBy: request.auth.uid,
      balanceBeforeMAD: before, balanceAfterMAD: newBalance,
      timestamp: FieldValue.serverTimestamp(),
    });
    tx.create(db.collection('admin_logs').doc(), {
      action: 'wallet_adjustment', targetUid: techId,
      amountMAD: Number(delta.toFixed(2)), note, adminUid: request.auth.uid,
      timestamp: FieldValue.serverTimestamp(),
    });
  });
  return { success: true, balanceMAD: newBalance };
});

exports.adminReviewWalletDeposit = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Connexion requise.');
  await requireAdmin(request.auth.uid, request.auth.token);
  const transactionId = String(request.data?.transactionId || '');
  const decision = String(request.data?.decision || '');
  if (!transactionId || !['approve', 'reject'].includes(decision)) {
    throw new HttpsError('invalid-argument', 'Décision ou transaction invalide.');
  }
  const txnRef = db.collection('wallet_transactions').doc(transactionId);
  await db.runTransaction(async (tx) => {
    const txnSnap = await tx.get(txnRef);
    if (!txnSnap.exists) throw new HttpsError('not-found', 'Demande introuvable.');
    const txn = txnSnap.data();
    if (txn.type !== 'deposit_request' || txn.status !== 'pending') {
      throw new HttpsError('failed-precondition', 'Cette demande a déjà été traitée.');
    }
    if (decision === 'approve') {
      const techRef = db.collection('technicians').doc(txn.techId);
      const techSnap = await tx.get(techRef);
      if (!techSnap.exists) throw new HttpsError('not-found', 'Technicien introuvable.');
      const before = Number(techSnap.data().walletBalance || 0);
      const after = Number((before + Number(txn.amountMAD)).toFixed(2));
      tx.update(techRef, { walletBalance: after });
      tx.update(txnRef, {
        type: 'topup', status: 'completed', reviewedBy: request.auth.uid,
        reviewedAt: FieldValue.serverTimestamp(), balanceBeforeMAD: before, balanceAfterMAD: after,
      });
    } else {
      tx.update(txnRef, { status: 'rejected', reviewedBy: request.auth.uid, reviewedAt: FieldValue.serverTimestamp() });
    }
    tx.create(db.collection('admin_logs').doc(), {
      action: 'wallet_deposit_' + decision, targetUid: txn.techId,
      transactionId, adminUid: request.auth.uid, timestamp: FieldValue.serverTimestamp(),
    });
  });
  return { success: true, status: decision === 'approve' ? 'completed' : 'rejected' };
});

exports.adminUpdateWalletSettings = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Connexion requise.');
  await requireAdmin(request.auth.uid, request.auth.token);
  const minimumBalanceMAD = Number(request.data?.minimumBalanceMAD);
  if (!Number.isFinite(minimumBalanceMAD) || minimumBalanceMAD < 0 || minimumBalanceMAD > 10000) {
    throw new HttpsError('invalid-argument', 'Seuil minimum invalide.');
  }
  await db.collection('wallet_settings').doc('default').set({
    minimumBalanceMAD,
    acceptedMethods: ['card', ...MANUAL_METHODS],
    updatedBy: request.auth.uid,
    updatedAt: FieldValue.serverTimestamp(),
  }, { merge: true });
  return { success: true, minimumBalanceMAD };
});

exports.completeTechnicianJobWithWallet = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Connexion requise.');
  const uid = request.auth.uid;
  const requestId = String(request.data?.requestId || '');
  if (!requestId) throw new HttpsError('invalid-argument', 'Commande manquante.');
  const jobRef = db.collection('requests').doc(requestId);
  const techRef = db.collection('technicians').doc(uid);
  const settings = await walletSettings();
  let commission = 0;
  await db.runTransaction(async (tx) => {
    const jobSnap = await tx.get(jobRef);
    const techSnap = await tx.get(techRef);
    if (!jobSnap.exists || jobSnap.data().techId !== uid) {
      throw new HttpsError('permission-denied', 'Cette commande ne vous est pas attribuée.');
    }
    const job = jobSnap.data();
    if (job.status !== 'in_progress') throw new HttpsError('failed-precondition', 'La commande doit être en cours.');
    if (!Array.isArray(job.afterPhotos) || job.afterPhotos.length === 0) {
      throw new HttpsError('failed-precondition', 'Ajoutez une photo après les travaux.');
    }
    if (!techSnap.exists) throw new HttpsError('not-found', 'Portefeuille technicien introuvable.');
    const before = Number(techSnap.data().walletBalance || 0);
    const price = Number(job.priceQuoteMAD ?? job.budgetMAD ?? 0);
    commission = settings.commissionPercent == null ? 0 :
      Number((price * settings.commissionPercent / 100).toFixed(2));
    const after = Number((before - commission).toFixed(2));
    if (after < 0) throw new HttpsError('failed-precondition', 'Solde insuffisant pour la commission.');
    tx.update(jobRef, {
      status: 'completed', completedAt: FieldValue.serverTimestamp(),
      technicianLocation: FieldValue.delete(), technicianLocationUpdatedAt: FieldValue.delete(),
      commissionMAD: commission, commissionPercentApplied: settings.commissionPercent,
    });
    tx.update(techRef, {
      walletBalance: after, jobsDone: FieldValue.increment(1),
      ...(after < settings.minimumBalanceMAD ? { isOnline: false } : {}),
    });
    if (commission > 0) {
      const ledgerRef = db.collection('wallet_transactions').doc('commission_' + requestId);
      tx.create(ledgerRef, {
        txnId: ledgerRef.id, techId: uid, requestId, amountMAD: -commission,
        type: 'commission', status: 'completed', method: 'order',
        description: 'Commission Brikool', balanceBeforeMAD: before,
        balanceAfterMAD: after, timestamp: FieldValue.serverTimestamp(),
      });
    }
  });
  return { success: true, commissionMAD: commission };
});
