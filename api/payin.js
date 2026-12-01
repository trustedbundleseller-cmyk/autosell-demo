
const admin = require("firebase-admin");
const crypto = require("crypto");

/* ALLOWED WEBSITE ORIGINS */

const ALLOWED_ORIGINS = [
  "https://trustedbundleseller-cmyk.github.io",
  "https://shurakshalife.in",
  "https://www.shurakshalife.in"
];

/* DEPOSIT LIMITS */

const MIN_DEPOSIT = 100;
const MAX_DEPOSIT = 50000;

/* SILKPAY API */

const SILKPAY_CREATE_URL =
  "https://api.silkpay.live/merchant/api/payin/create";

/* FIREBASE DATABASE */

function getDatabase() {
  if (!admin.apps.length) {
    const serviceAccountText =
      process.env.FIREBASE_SERVICE_ACCOUNT;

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

/* CORS */

function setCors(req, res) {
  const origin = req.headers.origin;

  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
  }

  res.setHeader("Vary", "Origin");

  res.setHeader(
    "Access-Control-Allow-Methods",
    "POST, OPTIONS"
  );

  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization"
  );

  res.setHeader("Access-Control-Max-Age", "86400");
}

/* SAFE ORDER FAILURE UPDATE */

async function markOrderFailedUnlessPaid(db, orderRef) {
  await db.runTransaction(async tx => {
    const snap = await tx.get(orderRef);

    if (!snap.exists) return;

    if (snap.data().status !== "paid") {
      tx.update(orderRef, {
        status: "failed",
        updatedAt:
          admin.firestore.FieldValue.serverTimestamp()
      });
    }
  });
}

/* MAIN API */

module.exports = async (req, res) => {

  setCors(req, res);

  /* PREFLIGHT */

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  /* POST ONLY */

  if (req.method !== "POST") {
    return res.status(405).json({
      success: false,
      message: "POST method only"
    });
  }

  let db;
  let orderRef;

  try {

    /* FIREBASE */

    db = getDatabase();

    /* AUTHENTICATION */

    const authorization =
      req.headers.authorization || "";

    if (!authorization.startsWith("Bearer ")) {
      return res.status(401).json({
        success: false,
        message: "Authentication required"
      });
    }

    const idToken = authorization.substring(7);

    const decoded =
      await admin.auth().verifyIdToken(idToken);

    const uid = decoded.uid;

    /* REQUEST BODY */

    let body = req.body || {};

    if (typeof body === "string") {
      try {
        body = JSON.parse(body);
      } catch {
        return res.status(400).json({
          success: false,
          message: "Invalid JSON request"
        });
      }
    }

    const {
      amount,
      packageId,
      payinName,
      payinPhone
    } = body;

    /* CUSTOMER DETAILS */

    const name = String(payinName || "").trim();
    const phone = String(payinPhone || "").trim();

    if (name.length < 2 || name.length > 80) {
      return res.status(400).json({
        success: false,
        message: "Enter a valid name"
      });
    }

    if (!/^[6-9][0-9]{9}$/.test(phone)) {
      return res.status(400).json({
        success: false,
        message: "Enter a valid 10 digit phone number"
      });
    }

    /* DEPOSIT AMOUNT */

    let depositAmount;

    if (amount !== undefined) {

      depositAmount = Number(amount);

    } else {

      /* LEGACY PACKAGE SUPPORT */

      if (!packageId) {
        return res.status(400).json({
          success: false,
          message: "Deposit amount is required"
        });
      }

      const packageSnap = await db
        .collection("creditPackages")
        .doc(String(packageId))
        .get();

      if (!packageSnap.exists) {
        return res.status(400).json({
          success: false,
          message: "Invalid credit package"
        });
      }

      const packageData = packageSnap.data();

      depositAmount = Number(packageData.amount);

      if (Number(packageData.credits) !== depositAmount) {
        return res.status(400).json({
          success: false,
          message: "Package must follow ₹1 = 1 Credit"
        });
      }
    }

    /* VALIDATE AMOUNT */

    if (
      !Number.isSafeInteger(depositAmount) ||
      depositAmount < MIN_DEPOSIT ||
      depositAmount > MAX_DEPOSIT
    ) {
      return res.status(400).json({
        success: false,
        message:
          "Deposit must be ₹100 to ₹50,000 in whole rupees"
      });
    }

    /* ₹1 = 1 CREDIT */

    const credits = depositAmount;

    /* ENVIRONMENT VARIABLES */

    const apiToken = process.env.SILKPAY_API_TOKEN;

    const baseUrl = String(
      process.env.APP_BASE_URL || ""
    ).trim().replace(/\/+$/, "");

    if (!apiToken) {
      throw new Error("SILKPAY_API_TOKEN is missing");
    }

    if (!baseUrl) {
      throw new Error("APP_BASE_URL is missing");
    }

    if (!/^https:\/\//i.test(baseUrl)) {
      throw new Error("APP_BASE_URL must use HTTPS");
    }

    /* UNIQUE MERCHANT ORDER NUMBER */

    const merchantOrderNo =
      "SL" +
      Date.now() +
      crypto.randomBytes(4).toString("hex").toUpperCase();

    /* FIRESTORE ORDER */

    orderRef = db
      .collection("paymentOrders")
      .doc(merchantOrderNo);

    await orderRef.set({
      uid: uid,
      merchantOrderNo: merchantOrderNo,
      amount: depositAmount,
      credits: credits,
      payinName: name,
      payinPhone: phone,
      status: "creating",
      createdAt:
        admin.firestore.FieldValue.serverTimestamp(),
      updatedAt:
        admin.firestore.FieldValue.serverTimestamp()
    });

    /* SILKPAY REQUEST */

    const gatewayPayload = {
      merchantOrderNo: merchantOrderNo,
      amount: depositAmount.toFixed(2),
      notifyUrl: baseUrl + "/api/payin-webhook",
      returnUrl: baseUrl + "/payment-success",
      payinName: name,
      payinPhone: phone
    };

    console.log(
      "Creating SilkPay payment:",
      merchantOrderNo,
      depositAmount
    );

    const controller = new AbortController();

    const timeout = setTimeout(() => {
      controller.abort();
    }, 25000);

    let response;

    try {

      response = await fetch(SILKPAY_CREATE_URL, {
        method: "POST",

        headers: {
          Authorization: "Bearer " + apiToken,
          "Content-Type": "application/json",
          Accept: "application/json"
        },

        body: JSON.stringify(gatewayPayload),

        signal: controller.signal
      });

    } finally {
      clearTimeout(timeout);
    }

    /* READ GATEWAY RESPONSE */

    const responseText = await response.text();

    let gatewayResponse;

    try {
      gatewayResponse = JSON.parse(responseText);
    } catch {
      console.error(
        "SilkPay returned non-JSON response:",
        response.status,
        responseText.substring(0, 1000)
      );

      await markOrderFailedUnlessPaid(db, orderRef);

      return res.status(502).json({
        success: false,
        message: "Invalid response from payment gateway"
      });
    }

    console.log(
      "SilkPay HTTP status:",
      response.status
    );

    /* SUPPORT NESTED OR DIRECT DATA RESPONSE */

    const gatewayData =
      gatewayResponse && gatewayResponse.data
        ? gatewayResponse.data
        : gatewayResponse;

    const cashierUrl =
      gatewayData && gatewayData.cashierUrl
        ? String(gatewayData.cashierUrl)
        : "";

    const gatewayOrderNo =
      gatewayData && gatewayData.gatewayOrderNo
        ? String(gatewayData.gatewayOrderNo)
        : null;

    /* CHECK PAYMENT CREATION */

    if (
      !response.ok ||
      !cashierUrl ||
      !/^https:\/\//i.test(cashierUrl)
    ) {

      console.error(
        "SilkPay payment creation failed:",
        response.status,
        JSON.stringify(gatewayResponse).substring(0, 1500)
      );

      await markOrderFailedUnlessPaid(db, orderRef);

      return res.status(502).json({
        success: false,
        message: "Payment gateway could not create payment"
      });
    }

    /* UPDATE PAYMENT ORDER */

    await db.runTransaction(async tx => {

      const snap = await tx.get(orderRef);

      if (!snap.exists) {
        throw new Error("ORDER_NOT_FOUND");
      }

      if (snap.data().status === "paid") {
        return;
      }

      tx.update(orderRef, {
        status: "pending",
        cashierUrl: cashierUrl,
        gatewayOrderNo: gatewayOrderNo,
        updatedAt:
          admin.firestore.FieldValue.serverTimestamp()
      });

    });

    /* SUCCESS RESPONSE */

    console.log(
      "Payment created successfully:",
      merchantOrderNo
    );

    return res.status(200).json({
      success: true,
      cashierUrl: cashierUrl,
      merchantOrderNo: merchantOrderNo,
      amount: depositAmount,
      credits: credits
    });

  } catch (error) {

    console.error(
      "PAYIN ERROR:",
      error && error.message
        ? error.message
        : error
    );

    if (db && orderRef) {
      try {
        await markOrderFailedUnlessPaid(db, orderRef);
      } catch (updateError) {
        console.error(
          "Order update error:",
          updateError.message
        );
      }
    }

    if (error && error.name === "AbortError") {
      return res.status(504).json({
        success: false,
        message:
          "Payment gateway timed out. Check payment status before retrying."
      });
    }

    return res.status(500).json({
      success: false,
      message: "Unable to create payment"
    });

  }

};
