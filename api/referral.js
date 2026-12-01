
const admin = require("firebase-admin");
const crypto = require("crypto");

const REFERRAL_HOURS = 48;
const REFERRAL_MS = REFERRAL_HOURS * 60 * 60 * 1000;

const ALLOWED_ORIGINS = [
  "https://trustedbundleseller-cmyk.github.io",
  "https://autosell-demo.vercel.app"
];

function getDatabase() {
  if (!admin.apps.length) {
    const serviceAccountText = process.env.FIREBASE_SERVICE_ACCOUNT;

    if (!serviceAccountText) {
      throw new Error("FIREBASE_SERVICE_ACCOUNT is missing");
    }

    admin.initializeApp({
      credential: admin.credential.cert(
        JSON.parse(serviceAccountText)
      )
    });
  }

  return admin.firestore();
}

function setCors(req, res) {
  const origin = req.headers.origin;

  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
  }

  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization"
  );
  res.setHeader("Access-Control-Max-Age", "86400");
}

function makeReferralCode() {
  return "SL" + crypto.randomBytes(5).toString("hex").toUpperCase();
}

function getSiteUrl(req) {
  const configured = String(
    process.env.CUSTOMER_SITE_URL || ""
  ).trim().replace(/\/+$/, "");

  if (configured) {
    if (!/^https:\/\//i.test(configured)) {
      throw new Error("CUSTOMER_SITE_URL must use HTTPS");
    }
    return configured;
  }

  const origin = req.headers.origin || "";

  if (ALLOWED_ORIGINS.includes(origin)) {
    return origin;
  }

  throw new Error("CUSTOMER_SITE_URL is not configured");
}

function parseBody(req) {
  let body = req.body || {};

  if (Buffer.isBuffer(body)) {
    body = body.toString("utf8");
  }

  if (typeof body === "string") {
    body = JSON.parse(body);
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error("INVALID_REQUEST");
  }

  return body;
}

async function authenticate(req) {
  const authorization = req.headers.authorization || "";

  if (!authorization.startsWith("Bearer ")) {
    throw new Error("AUTH_REQUIRED");
  }

  const token = authorization.substring(7);
  return admin.auth().verifyIdToken(token);
}

/* CREATE OR GET CUSTOMER REFERRAL CODE */

async function initializeReferral(db, uid, req) {
  const profileRef = db.collection("referralUsers").doc(uid);

  const existing = await profileRef.get();

  if (existing.exists && existing.data().code) {
    const code = String(existing.data().code);

    return {
      code,
      referralLink: getSiteUrl(req) + "/?ref=" + encodeURIComponent(code)
    };
  }

  for (let attempt = 0; attempt < 8; attempt++) {
    const code = makeReferralCode();
    const codeRef = db.collection("referralCodes").doc(code);

    const result = await db.runTransaction(async tx => {
      const profileSnap = await tx.get(profileRef);
      const codeSnap = await tx.get(codeRef);

      if (profileSnap.exists && profileSnap.data().code) {
        return {
          code: String(profileSnap.data().code),
          created: false
        };
      }

      if (codeSnap.exists) {
        return { collision: true };
      }

      tx.create(codeRef, {
        uid,
        createdAt: admin.firestore.FieldValue.serverTimestamp()
      });

      tx.set(profileRef, {
        uid,
        code,
        createdAt: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });

      return { code, created: true };
    });

    if (result.collision) continue;

    return {
      code: result.code,
      referralLink:
        getSiteUrl(req) + "/?ref=" + encodeURIComponent(result.code)
    };
  }

  throw new Error("REFERRAL_CODE_CREATION_FAILED");
}

/* APPLY REFERRAL TO A NEW CUSTOMER */

async function applyReferral(db, uid, referralCode) {
  const code = String(referralCode || "").trim().toUpperCase();

  if (!/^SL[A-F0-9]{10}$/.test(code)) {
    throw new Error("INVALID_REFERRAL_CODE");
  }

  const codeRef = db.collection("referralCodes").doc(code);
  const codeSnap = await codeRef.get();

  if (!codeSnap.exists) {
    throw new Error("REFERRAL_CODE_NOT_FOUND");
  }

  const referrerUid = String(codeSnap.data().uid || "");

  if (!referrerUid || referrerUid === uid) {
    throw new Error("SELF_REFERRAL_NOT_ALLOWED");
  }

  // Firebase Authentication creation time is the trusted
  // registration timestamp for the 48-hour referral period.
  const customer = await admin.auth().getUser(uid);
  const registeredAtMs = Date.parse(customer.metadata.creationTime);

  if (!Number.isFinite(registeredAtMs)) {
    throw new Error("REGISTRATION_TIME_UNAVAILABLE");
  }

  const now = Date.now();
  const expiresAtMs = registeredAtMs + REFERRAL_MS;

  if (registeredAtMs > now || now > expiresAtMs) {
    throw new Error("REFERRAL_REGISTRATION_WINDOW_EXPIRED");
  }

  // Confirm that the referrer account exists.
  await admin.auth().getUser(referrerUid);

  const referralRef = db.collection("referrals").doc(uid);

  await db.runTransaction(async tx => {
    const existingReferral = await tx.get(referralRef);

    if (existingReferral.exists) {
      throw new Error("REFERRAL_ALREADY_APPLIED");
    }

    tx.create(referralRef, {
      referredUid: uid,
      referrerUid,
      referralCode: code,
      status: "tracking",
      qualifyingAmount: 0,
      qualifyingOrderCount: 0,
      rewarded: false,
      registeredAt: admin.firestore.Timestamp.fromMillis(
        registeredAtMs
      ),
      expiresAt: admin.firestore.Timestamp.fromMillis(
        expiresAtMs
      ),
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    });
  });

  return {
    success: true,
    status: "tracking",
    registeredAt: new Date(registeredAtMs).toISOString(),
    expiresAt: new Date(expiresAtMs).toISOString()
  };
}

/* GET REFERRAL STATUS AND HISTORY */

async function getReferralStatus(db, uid, req) {
  const profileSnap = await db
    .collection("referralUsers")
    .doc(uid)
    .get();

  let profile = null;

  if (profileSnap.exists) {
    profile = profileSnap.data();
  } else {
    profile = await initializeReferral(db, uid, req);
  }

  const code = profile.code;
  const referralLink = profile.referralLink ||
    (getSiteUrl(req) + "/?ref=" + encodeURIComponent(code));

  const referralsSnap = await db
    .collection("referrals")
    .where("referrerUid", "==", uid)
    .get();

  const referrals = referralsSnap.docs.map(docSnap => {
    const d = docSnap.data();

    return {
      status: d.status || "tracking",
      qualifyingAmount: Number(d.qualifyingAmount || 0),
      qualifyingOrderCount: Number(d.qualifyingOrderCount || 0),
      rewarded: d.rewarded === true,
      registeredAt: d.registeredAt?.toDate?.().toISOString() || null,
      expiresAt: d.expiresAt?.toDate?.().toISOString() || null
    };
  });

  return {
    code,
    referralLink,
    totalReferrals: referrals.length,
    rewardedReferrals: referrals.filter(x => x.rewarded).length,
    referrals
  };
}

module.exports = async (req, res) => {
  setCors(req, res);

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  if (req.method !== "POST") {
    return res.status(405).json({
      success: false,
      message: "POST method only"
    });
  }

  try {
    const db = getDatabase();
    const decoded = await authenticate(req);
    const uid = decoded.uid;
    const body = parseBody(req);

    const action = String(body.action || "").trim();

    if (action === "initialize") {
      const result = await initializeReferral(db, uid, req);

      return res.status(200).json({
        success: true,
        ...result
      });
    }

    if (action === "apply") {
      const result = await applyReferral(
        db,
        uid,
        body.referralCode
      );

      return res.status(200).json(result);
    }

    if (action === "status") {
      const result = await getReferralStatus(db, uid, req);

      return res.status(200).json({
        success: true,
        ...result
      });
    }

    return res.status(400).json({
      success: false,
      message: "Invalid action"
    });

  } catch (error) {
    console.error("REFERRAL API ERROR:", error.message);

    const knownErrors = [
      "AUTH_REQUIRED",
      "INVALID_REQUEST",
      "INVALID_REFERRAL_CODE",
      "REFERRAL_CODE_NOT_FOUND",
      "SELF_REFERRAL_NOT_ALLOWED",
      "REGISTRATION_TIME_UNAVAILABLE",
      "REFERRAL_REGISTRATION_WINDOW_EXPIRED",
      "REFERRAL_ALREADY_APPLIED",
      "REFERRAL_CODE_CREATION_FAILED"
    ];

    const statusCode =
      error.code === "auth/id-token-expired" ||
      error.code === "auth/invalid-id-token" ? 401 :
      knownErrors.includes(error.message) ? 400 :
      error.message === "AUTH_REQUIRED" ? 401 : 500;

    return res.status(statusCode).json({
      success: false,
      message: knownErrors.includes(error.message)
        ? error.message
        : "Referral service temporarily unavailable"
    });
  }
};

