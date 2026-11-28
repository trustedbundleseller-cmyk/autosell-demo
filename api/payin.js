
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
    const authHeader = req.headers.authorization || "";
    const idToken = authHeader.startsWith("Bearer ")
      ? authHeader.substring(7)
      : "";

    if (!idToken) {
      return res.status(401).json({
        success: false,
        message: "Login required"
      });
    }

    const decoded = await admin.auth().verifyIdToken(idToken);
    const uid = decoded.uid;

    const { packageId, payinName, payinPhone } = req.body || {};

    if (!packageId || !payinName || !payinPhone) {
      return res.status(400).json({
        success: false,
        message: "Package, name and phone are required"
      });
    }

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
        message: "Invalid or inactive package"
      });
    }

    const amount = Number(creditPackage.amount).toFixed(2);
    const credits = Number(creditPackage.credits);

    const merchantOrderNo =
      "SL" + Date.now() + crypto.randomBytes(4).toString("hex");

    const baseUrl = process.env.APP_BASE_URL;

    if (!baseUrl || !process.env.SILKPAY_API_TOKEN) {
      throw new Error("PAYMENT_ENV_NOT_CONFIGURED");
    }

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

    const gatewayResponse = await fetch(
      "https://api.silkpay.live/merchant/api/payin/create",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${process.env.SILKPAY_API_TOKEN}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          merchantOrderNo,
          amount,
          currency: "INR",
          payinName: String(payinName).trim(),
          payinPhone: String(payinPhone).trim(),
          payinEmail: decoded.email || "",
          notifyUrl: `${baseUrl}/payin-webhook`,
          returnUrl: `${baseUrl}/payment-success`
        })
      }
    );

    const data = await gatewayResponse.json();
    const paymentData = data?.data || {};
    const cashierUrl = paymentData.cashierUrl;
    const gatewayOrderNo = paymentData.gatewayOrderNo;

    if (!gatewayResponse.ok || !cashierUrl || !gatewayOrderNo) {
      await orderRef.update({
        status: "failed",
        gatewayResponse: {
          message: data?.message || "Gateway create failed"
        },
        updatedAt: admin.firestore.FieldValue.serverTimestamp()
      });

      return res.status(502).json({
        success: false,
        message: "Unable to create payment"
      });
    }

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
    console.error("PAYIN ERROR:", error.message);

    return res.status(500).json({
      success: false,
      message: error.message === "PAYMENT_ENV_NOT_CONFIGURED"
        ? "Payment environment is not configured"
        : "Payment creation failed"
    });
  }
};
