
const admin = require("firebase-admin");
const crypto = require("crypto");

const ALLOWED_ORIGINS = [
  "https://trustedbundleseller-cmyk.github.io",
  "https://autosell-demo.vercel.app"
];

const MIN_DEPOSIT = 100;
const MAX_DEPOSIT = 50000;

function setCors(req, res) {
  const origin = req.headers.origin;

  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Authorization, Content-Type"
  );
  res.setHeader("Access-Control-Max-Age", "86400");

  if (ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
  }
}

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

/*
  IMPORTANT:
  Never change a successfully paid order to failed.
  This protects against a webhook/payment race condition.
*/
async function markOrderFailedUnlessPaid(db, orderRef) {
  if (!orderRef) return;

  await db.runTransaction(async (tx) => {
    const snap = await tx.get(orderRef);

    if (!snap.exists) return;

    const existing = snap.data();

    if (existing.status !== "paid") {
      tx.update(orderRef, {
        status: "failed",
        updatedAt: admin.firestore.FieldValue.serverTimestamp()
      });
    }
  });
}

module.exports = async (req, res) => {
  setCors(req, res);

  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");

  if (req.method === "OPTIONS") {
    return res.status(204).end();
  }

  if (!ALLOWED_ORIGINS.includes(req.headers.origin)) {
    return res.status(403).json({
      success: false,
      message: "Origin not allowed"
    });
  }

  if (req.method !== "POST") {
    return res.status(405).json({
      success: false,
      message: "POST method only"
    });
  }

  let orderRef = null;
  let db = null;

  try {
    db = getDatabase();

    // 1. Verify customer login

    const authHeader = req.headers.authorization || "";

    const idToken = authHeader.startsWith("Bearer ")
      ? authHeader.substring(7)
      : "";

    if (!idToken) {
      return res.status(401).json({
        success: false,
        message: "Please login first"
      });
    }

    const decoded = await admin.auth().verifyIdToken(idToken);
    const uid = decoded.uid;

    // 2. Read request

    const {
      packageId,
      amount: requestedAmount,
      payinName,
      payinPhone
    } = req.body || {};

    if (!payinName || !payinPhone) {
      return res.status(400).json({
        success: false,
        message: "Name and phone required"
      });
    }

    const name = String(payinName).trim();
    const phone = String(payinPhone).replace(/\D/g, "");

    if (!name || name.length > 100) {
      return res.status(400).json({
        success: false,
        message: "Enter a valid name"
      });
    }

    if (!/^[0-9]{10}$/.test(phone)) {
      return res.status(400).json({
        success: false,
        message: "Enter valid 10 digit phone number"
      });
    }

    // 3. Calculate amount and credits

    let numericAmount;
    let credits;
    let packageName = "Custom Deposit";
    let selectedPackageId = null;

    // CUSTOM DEPOSIT

    if (
      requestedAmount !== undefined &&
      requestedAmount !== null &&
      requestedAmount !== ""
    ) {
      numericAmount = Number(requestedAmount);

      if (
        !Number.isSafeInteger(numericAmount) ||
        numericAmount < MIN_DEPOSIT ||
        numericAmount > MAX_DEPOSIT
      ) {
        return res.status(400).json({
          success: false,
          message:
            `Deposit must be between ₹${MIN_DEPOSIT} and ₹${MAX_DEPOSIT}`
        });
      }

      // ₹1 = 1 Credit
      credits = numericAmount;
    }

    // EXISTING CREDIT PACKAGE SUPPORT

    else if (packageId) {
      const packageRef = db
        .collection("creditPackages")
        .doc(String(packageId));

      const packageSnap = await packageRef.get();

      if (!packageSnap.exists) {
        return res.status(404).json({
          success: false,
          message: "Credit package not found"
        });
      }

      const creditPackage = packageSnap.data();

      numericAmount = Number(creditPackage.amount);
      credits = Number(creditPackage.credits);

      if (
        creditPackage.active !== true ||
        !Number.isSafeInteger(numericAmount) ||
        !Number.isSafeInteger(credits) ||
        numericAmount <= 0 ||
        credits <= 0 ||
        numericAmount !== credits
      ) {
        return res.status(400).json({
          success: false,
          message: "Invalid or inactive credit package"
        });
      }

      packageName = creditPackage.name || "Credits";
      selectedPackageId = String(packageId);
    }

    else {
      return res.status(400).json({
        success: false,
        message: "Enter deposit amount"
      });
    }

    const amount = numericAmount.toFixed(2);

    // 4. Payment environment

    const baseUrl = (process.env.APP_BASE_URL || "")
      .replace(/\/+$/, "");

    const apiToken = process.env.SILKPAY_API_TOKEN;

    if (!baseUrl || !apiToken) {
      throw new Error("PAYMENT_ENV_NOT_CONFIGURED");
    }

    // 5. Generate unique merchant order number

    const merchantOrderNo =
      "SL" +
      Date.now() +
      crypto.randomBytes(4).toString("hex");

    orderRef = db
      .collection("paymentOrders")
      .doc(merchantOrderNo);

    // 6. Save payment order before gateway request

    await orderRef.set({
      uid,
      packageId: selectedPackageId,
      packageName,
      depositType: selectedPackageId ? "package" : "custom",
      amount,
      credits,
      currency: "INR",
      merchantOrderNo,
      status: "creating",
      createdAt: admin.firestore.FieldValue.serverTimestamp()
    });

    // 7. Create SilkPay payment

    const gatewayResponse = await fetch(
      "https://api.silkpay.live/merchant/api/payin/create",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiToken}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          merchantOrderNo,
          amount,
          currency: "INR",
          payinName: name,
          payinPhone: phone,
          payinEmail: decoded.email || "",
          notifyUrl: `${baseUrl}/api/payin-webhook`,
          returnUrl: `${baseUrl}/`
        })
      }
    );

    // 8. Read gateway response

    const responseText = await gatewayResponse.text();

    let gatewayData;

    try {
      gatewayData = JSON.parse(responseText);
    } catch {
      console.error(
        "SilkPay non-JSON response:",
        gatewayResponse.status
      );

      throw new Error("Invalid response from SilkPay");
    }

    const paymentData = gatewayData?.data || {};

    const cashierUrl = paymentData.cashierUrl;
    const gatewayOrderNo = paymentData.gatewayOrderNo;

    // 9. Validate gateway response

    if (
      !gatewayResponse.ok ||
      !cashierUrl ||
      typeof cashierUrl !== "string" ||
      !/^https:\/\//i.test(cashierUrl)
    ) {
      console.error("SilkPay status:", gatewayResponse.status);
      console.error("SilkPay response:", gatewayData);

      // Do not overwrite a paid order
      await markOrderFailedUnlessPaid(db, orderRef);

      return res.status(502).json({
        success: false,
        message:
          gatewayData?.message || "Payment creation failed"
      });
    }

    // 10. Update order safely

    await db.runTransaction(async (tx) => {
      const snap = await tx.get(orderRef);

      if (!snap.exists) {
        throw new Error("ORDER_NOT_FOUND");
      }

      const existing = snap.data();

      // Check gateway order number consistency

      if (
        existing.gatewayOrderNo &&
        gatewayOrderNo &&
        String(existing.gatewayOrderNo) !== String(gatewayOrderNo)
      ) {
        throw new Error("GATEWAY_ORDER_MISMATCH");
      }

      // Preserve paid status if webhook arrived first

      tx.update(orderRef, {
        gatewayOrderNo:
          existing.gatewayOrderNo || gatewayOrderNo || "",

        cashierUrl,

        ...(existing.status === "paid"
          ? {}
          : { status: "pending" }),

        updatedAt: admin.firestore.FieldValue.serverTimestamp()
      });
    });

    // 11. Return payment URL to customer

    return res.status(200).json({
      success: true,
      cashierUrl,
      merchantOrderNo,
      gatewayOrderNo: gatewayOrderNo || "",
      amount: numericAmount,
      credits
    });

  } catch (error) {
    console.error("PAYIN ERROR:", error);

    // 12. Safely mark failed without overwriting paid

    if (orderRef && db) {
      try {
        await markOrderFailedUnlessPaid(db, orderRef);
      } catch (updateError) {
        console.error("Order update error:", updateError);
      }
    }

    return res.status(500).json({
      success: false,
      message:
        error.message === "PAYMENT_ENV_NOT_CONFIGURED"
          ? "Payment environment not configured"
          : "Payment creation failed"
    });
  }
};
