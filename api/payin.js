
const admin = require("firebase-admin");
const crypto = require("crypto");

if (!admin.apps.length) {
  const serviceAccount = JSON.parse(
    process.env.FIREBASE_SERVICE_ACCOUNT
  );

  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount)
  });
}

const db = admin.firestore();

module.exports = async (req, res) => {
  res.setHeader("Content-Type", "application/json");

  if (req.method !== "POST") {
    return res.status(405).json({
      success: false,
      message: "POST method only"
    });
  }

  try {
    // Customer login verification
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

    if (!/^[0-9]{10}$/.test(String(payinPhone))) {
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

    if (
      creditPackage.active !== true ||
      !Number.isFinite(Number(creditPackage.amount)) ||
      !Number.isFinite(Number(creditPackage.credits)) ||
      Number(creditPackage.amount) <= 0 ||
      Number(creditPackage.credits) <= 0
    ) {
      return res.status(400).json({
        success: false,
        message: "Invalid or inactive credit package"
      });
    }

    const amount = Number(creditPackage.amount).toFixed(2);
    const credits = Number(creditPackage.credits);

    // Create unique order number
    const merchantOrderNo =
      "SL" +
      Date.now() +
      crypto.randomBytes(4).toString("hex");

    const baseUrl = process.env.APP_BASE_URL;
    const apiToken = process.env.SILKPAY_API_TOKEN;

    if (!baseUrl || !apiToken) {
      throw new Error("PAYMENT_ENV_NOT_CONFIGURED");
    }

    // Save order before contacting gateway
    const orderRef = db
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
          payinName: String(payinName).trim(),
          payinPhone: String(payinPhone).trim(),
          payinEmail: decoded.email || "",
          notifyUrl: `${baseUrl}/api/payin-webhook`,
          returnUrl: `${baseUrl}/`
        })
      }
    );

    const gatewayData = await gatewayResponse.json();

    const paymentData = gatewayData?.data || {};
    const cashierUrl = paymentData.cashierUrl;
    const gatewayOrderNo = paymentData.gatewayOrderNo;

    if (
      !gatewayResponse.ok ||
      !cashierUrl ||
      !gatewayOrderNo
    ) {
      await orderRef.update({
        status: "failed",
        updatedAt: admin.firestore.FieldValue.serverTimestamp()
      });

      console.error("SilkPay response:", gatewayData);

      return res.status(502).json({
        success: false,
        message: gatewayData?.message || "Payment creation failed"
      });
    }

    // Save gateway order details
    await orderRef.update({
      gatewayOrderNo,
      status: "pending",
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    });

    return res.status(200).json({
      success: true,
      cashierUrl,
      merchantOrderNo
    });

  } catch (error) {
    console.error("PAYIN ERROR:", error);

    return res.status(500).json({
      success: false,
      message: error.message === "PAYMENT_ENV_NOT_CONFIGURED"
        ? "Payment environment not configured"
        : "Payment creation failed"
    });
  }
};
