
const admin = require("firebase-admin");
const crypto = require("crypto");

// Allowed website origins
const ALLOWED_ORIGINS = [
  "https://trustedbundleseller-cmyk.github.io",
  "https://autosell-demo.vercel.app"
];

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

module.exports = async (req, res) => {
  setCors(req, res);
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");

  // Handle browser CORS preflight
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

  try {
    const db = getDatabase();

    // Verify customer login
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

    const {
      packageId,
      payinName,
      payinPhone
    } = req.body || {};

    if (!packageId || !payinName || !payinPhone) {
      return res.status(400).json({
        success: false,
        message: "Package, name and phone required"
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

    // Read package from Firestore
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

    const numericAmount = Number(creditPackage.amount);
    const credits = Number(creditPackage.credits);

    if (
      creditPackage.active !== true ||
      !Number.isFinite(numericAmount) ||
      !Number.isFinite(credits) ||
      numericAmount <= 0 ||
      credits <= 0 ||
      !Number.isInteger(numericAmount) ||
      !Number.isInteger(credits) ||
      numericAmount !== credits
    ) {
      return res.status(400).json({
        success: false,
        message: "Invalid or inactive credit package"
      });
    }

    const amount = numericAmount.toFixed(2);

    // Environment variables
    const baseUrl = (process.env.APP_BASE_URL || "")
      .replace(/\/+$/, "");

    const apiToken = process.env.SILKPAY_API_TOKEN;

    if (!baseUrl || !apiToken) {
      throw new Error("PAYMENT_ENV_NOT_CONFIGURED");
    }

    // Unique merchant order number
    const merchantOrderNo =
      "SL" +
      Date.now() +
      crypto.randomBytes(4).toString("hex");

    // Save order before contacting gateway
    orderRef = db
      .collection("paymentOrders")
      .doc(merchantOrderNo);

    await orderRef.set({
      uid,
      packageId: String(packageId),
      packageName: creditPackage.name || "Credits",
      amount,
      credits,
      currency: "INR",
      merchantOrderNo,
      status: "creating",
      createdAt: admin.firestore.FieldValue.serverTimestamp()
    });

    // Create SilkPay payment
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

    const responseText = await gatewayResponse.text();

    let gatewayData;

    try {
      gatewayData = JSON.parse(responseText);
    } catch {
      console.error(
        "SilkPay returned a non-JSON response. HTTP status:",
        gatewayResponse.status
      );

      throw new Error("Invalid response from SilkPay");
    }

    const paymentData = gatewayData?.data || {};

    const cashierUrl = paymentData.cashierUrl;
    const gatewayOrderNo = paymentData.gatewayOrderNo;

    if (
      !gatewayResponse.ok ||
      !cashierUrl ||
      typeof cashierUrl !== "string" ||
      !/^https:\/\//i.test(cashierUrl)
    ) {
      console.error("SilkPay HTTP status:", gatewayResponse.status);
      console.error("SilkPay response:", gatewayData);

      await orderRef.update({
        status: "failed",
        updatedAt: admin.firestore.FieldValue.serverTimestamp()
      });

      return res.status(502).json({
        success: false,
        message: gatewayData?.message ||
          "Payment creation failed"
      });
    }

    // Save gateway order details
    await orderRef.update({
      gatewayOrderNo: gatewayOrderNo || "",
      cashierUrl,
      status: "pending",
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    });

    return res.status(200).json({
      success: true,
      cashierUrl,
      merchantOrderNo,
      gatewayOrderNo: gatewayOrderNo || ""
    });

  } catch (error) {
    console.error("PAYIN ERROR:", error);

    if (orderRef) {
      try {
        await orderRef.update({
          status: "failed",
          updatedAt: admin.firestore.FieldValue.serverTimestamp()
        });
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
