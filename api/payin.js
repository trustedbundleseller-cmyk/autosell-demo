
const admin = require("firebase-admin");
const crypto = require("crypto");

const ALLOWED_ORIGINS = [
  "https://trustedbundleseller-cmyk.github.io",
  "https://autosell-demo.vercel.app"
];

const MIN_DEPOSIT = 100;
const MAX_DEPOSIT = 50000;

function getDatabase() {
  if (!admin.apps.length) {
    const serviceAccountText = process.env.FIREBASE_SERVICE_ACCOUNT;

    if (!serviceAccountText) {
      throw new Error("FIREBASE_SERVICE_ACCOUNT is missing");
    }

    admin.initializeApp({
      credential: admin.credential.cert(JSON.parse(serviceAccountText))
    });
  }

  return admin.firestore();
}

function setCors(req, res) {
  const origin = req.headers.origin;

  if (ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
  }

  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
}

async function markOrderFailedUnlessPaid(db, orderRef) {
  await db.runTransaction(async tx => {
    const snap = await tx.get(orderRef);

    if (!snap.exists) return;

    if (snap.data().status !== "paid") {
      tx.update(orderRef, {
        status: "failed",
        updatedAt: admin.firestore.FieldValue.serverTimestamp()
      });
    }
  });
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

  let db;
  let orderRef;

  try {
    db = getDatabase();

    const authorization = req.headers.authorization || "";

    if (!authorization.startsWith("Bearer ")) {
      return res.status(401).json({
        success: false,
        message: "Authentication required"
      });
    }

    const idToken = authorization.substring(7);
    const decoded = await admin.auth().verifyIdToken(idToken);
    const uid = decoded.uid;

    const {
      amount,
      packageId,
      payinName,
      payinPhone
    } = req.body || {};

    const name = String(payinName || "").trim();
    const phone = String(payinPhone || "").trim();

    if (name.length < 2 || name.length > 80) {
      return res.status(400).json({
        success: false,
        message: "Enter a valid name"
      });
    }

    if (!/^[6-9]\d{9}$/.test(phone)) {
      return res.status(400).json({
        success: false,
        message: "Enter a valid 10 digit phone number"
      });
    }

    let depositAmount;

    if (amount !== undefined) {
      depositAmount = Number(amount);
    } else {
      // Legacy package support
      const packageSnap = await db
        .collection("creditPackages")
        .doc(String(packageId || ""))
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

    if (
      !Number.isSafeInteger(depositAmount) ||
      depositAmount < MIN_DEPOSIT ||
      depositAmount > MAX_DEPOSIT
    ) {
      return res.status(400).json({
        success: false,
        message: "Deposit must be ₹100 to ₹50,000 in whole rupees"
      });
    }

    const credits = depositAmount;

    const apiToken = process.env.SILKPAY_API_TOKEN;
    const baseUrl = process.env.APP_BASE_URL;

    if (!apiToken || !baseUrl) {
      throw new Error("Payment environment variables missing");
    }

    if (!/^https:\/\//i.test(baseUrl)) {
      throw new Error("APP_BASE_URL must use HTTPS");
    }

    const merchantOrderNo =
      "SL" + Date.now() + crypto.randomBytes(4).toString("hex");

    orderRef = db.collection("paymentOrders").doc(merchantOrderNo);

    await orderRef.set({
      uid,
      merchantOrderNo,
      amount: depositAmount,
      credits,
      payinName: name,
      payinPhone: phone,
      status: "creating",
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    });

    const response = await fetch(
      "https://api.silkpay.live/merchant/api/payin/create",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiToken}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          merchantOrderNo,
          amount: depositAmount.toFixed(2),
          notifyUrl: `${baseUrl}/api/payin-webhook`,
          returnUrl: `${baseUrl}/payment-success`,
          payinName: name,
          payinPhone: phone
        })
      }
    );

    const data = await response.json();

    if (!response.ok || !data || !data.data || !data.data.cashierUrl) {
      console.error("SilkPay create response:", data);
      await markOrderFailedUnlessPaid(db, orderRef);

      return res.status(502).json({
        success: false,
        message: "Payment gateway could not create payment"
      });
    }

    const cashierUrl = String(data.data.cashierUrl);
    const gatewayOrderNo = data.data.gatewayOrderNo
      ? String(data.data.gatewayOrderNo)
      : null;

    if (!/^https:\/\//i.test(cashierUrl)) {
      await markOrderFailedUnlessPaid(db, orderRef);

      return res.status(502).json({
        success: false,
        message: "Invalid cashier URL"
      });
    }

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
        cashierUrl,
        gatewayOrderNo,
        updatedAt: admin.firestore.FieldValue.serverTimestamp()
      });
    });

    return res.status(200).json({
      success: true,
      cashierUrl,
      merchantOrderNo,
      amount: depositAmount,
      credits
    });

  } catch (error) {
    console.error("PAYIN ERROR:", error.message);

    if (db && orderRef) {
      try {
        await markOrderFailedUnlessPaid(db, orderRef);
      } catch (updateError) {
        console.error("Order update error:", updateError.message);
      }
    }

    return res.status(500).json({
      success: false,
      message: "Unable to create payment"
    });
  }
};
