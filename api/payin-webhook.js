
const crypto = require("crypto");
const admin = require("firebase-admin");

// Firebase Admin initialization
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

// SilkPay MD5 signature verification
function verifySignature(payload) {
  const token = process.env.SILKPAY_API_TOKEN;

  if (!token || !payload || !payload.sign) {
    return false;
  }

  const { sign, ...data } = payload;

  const pairs = Object.keys(data)
    .sort()
    .filter(key =>
      data[key] !== "" &&
      data[key] !== null &&
      data[key] !== undefined
    )
    .map(key => `${key}=${data[key]}`);

  const stringToSign =
    pairs.join("&") + `&key=${token}`;

  const expected = crypto
    .createHash("md5")
    .update(stringToSign, "utf8")
    .digest("hex")
    .toLowerCase();

  const received = String(sign).toLowerCase();

  if (!/^[a-f0-9]{32}$/.test(received)) {
    return false;
  }

  return crypto.timingSafeEqual(
    Buffer.from(expected, "hex"),
    Buffer.from(received, "hex")
  );
}

module.exports = async (req, res) => {

  if (req.method !== "POST") {
    return res.status(405).json({
      success: false,
      message: "POST method only"
    });
  }

  try {
    const db = getDatabase();

    // Read webhook payload
    let payload = req.body;

    if (typeof payload === "string") {
      payload = JSON.parse(payload);
    }

    if (Buffer.isBuffer(payload)) {
      payload = JSON.parse(payload.toString("utf8"));
    }

    if (
      !payload ||
      typeof payload !== "object" ||
      Array.isArray(payload)
    ) {
      return res.status(400).json({
        success: false,
        message: "Invalid webhook payload"
      });
    }

    // Verify SilkPay signature
    if (!verifySignature(payload)) {
      return res.status(401).json({
        success: false,
        message: "Invalid signature"
      });
    }

    const {
      merchantOrderNo,
      gatewayOrderNo,
      amount,
      payinState,
      utr
    } = payload;

    const state = Number(payinState);

    // Validate payment information
    if (
      !merchantOrderNo ||
      !gatewayOrderNo ||
      amount === undefined ||
      !Number.isFinite(Number(amount)) ||
      ![1, 2, 3, 4].includes(state)
    ) {
      return res.status(400).json({
        success: false,
        message: "Invalid payment data"
      });
    }

    const orderRef = db
      .collection("paymentOrders")
      .doc(String(merchantOrderNo));

    const result = await db.runTransaction(async tx => {

      const orderSnap = await tx.get(orderRef);

      if (!orderSnap.exists) {
        throw new Error("ORDER_NOT_FOUND");
      }

      const order = orderSnap.data();

      // Verify payment amount
      if (
        Number(order.amount).toFixed(2) !==
        Number(amount).toFixed(2)
      ) {
        throw new Error("AMOUNT_MISMATCH");
      }

      // Verify gateway order number
      if (
        order.gatewayOrderNo &&
        String(order.gatewayOrderNo) !==
        String(gatewayOrderNo)
      ) {
        throw new Error("GATEWAY_ORDER_MISMATCH");
      }

      if (
        !order.uid ||
        !Number.isFinite(Number(order.credits)) ||
        Number(order.credits) <= 0
      ) {
        throw new Error("INVALID_ORDER");
      }

      // Already paid: do not add credits again
      if (order.status === "paid") {
        return "already_paid";
      }

      // SilkPay official payment states
      const states = {
        1: "pending",
        2: "paid",
        3: "failed",
        4: "expired"
      };

      // Pending, failed and expired:
      // Do not add credits
      if (state !== 2) {

        tx.update(orderRef, {
          status: states[state],
          gatewayOrderNo: String(gatewayOrderNo),
          utr: utr || null,
          updatedAt:
            admin.firestore.FieldValue.serverTimestamp()
        });

        return states[state];
      }

      // Customer wallet
      const walletRef = db
        .collection("wallets")
        .doc(String(order.uid));

      // Unique transaction ID prevents duplicate credits
      const transactionRef = db
        .collection("creditTransactions")
        .doc(String(merchantOrderNo));

      const walletSnap = await tx.get(walletRef);
      const transactionSnap = await tx.get(transactionRef);

      if (transactionSnap.exists) {

        tx.update(orderRef, {
          status: "paid",
          gatewayOrderNo: String(gatewayOrderNo),
          updatedAt:
            admin.firestore.FieldValue.serverTimestamp()
        });

        return "already_credited";
      }

      const currentBalance = walletSnap.exists
        ? Number(walletSnap.data().balance || 0)
        : 0;

      const credits = Number(order.credits);

      if (!Number.isFinite(currentBalance)) {
        throw new Error("INVALID_WALLET_BALANCE");
      }

      // Add credits to wallet
      tx.set(walletRef, {
        uid: String(order.uid),
        balance: currentBalance + credits,
        updatedAt:
          admin.firestore.FieldValue.serverTimestamp()
      }, {
        merge: true
      });

      // Save unique credit transaction
      tx.create(transactionRef, {
        uid: String(order.uid),
        merchantOrderNo: String(merchantOrderNo),
        gatewayOrderNo: String(gatewayOrderNo),
        type: "credit_purchase",
        amount: Number(order.amount),
        credits: credits,
        utr: utr || null,
        status: "completed",
        createdAt:
          admin.firestore.FieldValue.serverTimestamp()
      });

      // Mark order as paid
      tx.update(orderRef, {
        status: "paid",
        gatewayOrderNo: String(gatewayOrderNo),
        utr: utr || null,
        paidAt:
          admin.firestore.FieldValue.serverTimestamp(),
        updatedAt:
          admin.firestore.FieldValue.serverTimestamp()
      });

      return "paid_and_credited";
    });

    // SilkPay requires HTTP 200 with code 0 acknowledgement
    console.log("WEBHOOK PROCESSED:", result);

    return res.status(200).json({
      code: 0
    });

  } catch (error) {

    console.error("WEBHOOK ERROR:", error.message);

    const code = error.message;

    const statusCode =
      code === "ORDER_NOT_FOUND" ? 404 :
      [
        "AMOUNT_MISMATCH",
        "GATEWAY_ORDER_MISMATCH",
        "INVALID_ORDER",
        "INVALID_WALLET_BALANCE"
      ].includes(code) ? 400 : 500;

    return res.status(statusCode).json({
      success: false,
      message: code || "Webhook processing failed"
    });
  }
};
