
const crypto = require("crypto");
const admin = require("firebase-admin");

if (!admin.apps.length) {
  const serviceAccount = JSON.parse(
    process.env.FIREBASE_SERVICE_ACCOUNT
  );

  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount)
  });
}

const db = admin.firestore();

function verifySignature(payload) {
  const token = process.env.SILKPAY_API_TOKEN;
  if (!token || !payload.sign) return false;

  const { sign, ...data } = payload;

  const pairs = Object.keys(data)
    .sort()
    .filter(key =>
      data[key] !== "" &&
      data[key] !== null &&
      data[key] !== undefined
    )
    .map(key => `${key}=${data[key]}`);

  const stringToSign = pairs.join("&") + `&key=${token}`;

  const expected = crypto
    .createHash("md5")
    .update(stringToSign, "utf8")
    .digest("hex")
    .toLowerCase();

  const received = String(sign).toLowerCase();

  if (!/^[a-f0-9]{32}$/.test(received)) return false;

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
    const payload = req.body;

    if (!payload || !verifySignature(payload)) {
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

      if (
        Number(order.amount).toFixed(2) !==
        Number(amount).toFixed(2)
      ) {
        throw new Error("AMOUNT_MISMATCH");
      }

      if (
        order.gatewayOrderNo &&
        order.gatewayOrderNo !== gatewayOrderNo
      ) {
        throw new Error("GATEWAY_ORDER_MISMATCH");
      }

      if (!order.uid || !Number.isFinite(Number(order.credits)) ||
          Number(order.credits) <= 0) {
        throw new Error("INVALID_ORDER");
      }

      // Never downgrade a payment that is already paid.
      if (order.status === "paid") {
        return "already_paid";
      }

      const states = {
        1: "pending",
        2: "paid",
        3: "failed",
        4: "expired"
      };

      if (state !== 2) {
        tx.update(orderRef, {
          status: states[state],
          gatewayOrderNo,
          utr: utr || null,
          updatedAt: admin.firestore.FieldValue.serverTimestamp()
        });

        return states[state];
      }

      const walletRef = db
        .collection("wallets")
        .doc(String(order.uid));

      const creditTxnRef = db
        .collection("creditTransactions")
        .doc(String(merchantOrderNo));

      const walletSnap = await tx.get(walletRef);
      const creditTxnSnap = await tx.get(creditTxnRef);

      if (creditTxnSnap.exists) {
        tx.update(orderRef, {
          status: "paid",
          gatewayOrderNo,
          utr: utr || null,
          updatedAt: admin.firestore.FieldValue.serverTimestamp()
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

      tx.set(walletRef, {
        uid: String(order.uid),
        balance: currentBalance + credits,
        updatedAt: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });

      tx.create(creditTxnRef, {
        uid: String(order.uid),
        merchantOrderNo: String(merchantOrderNo),
        gatewayOrderNo: String(gatewayOrderNo),
        type: "credit_purchase",
        amount: Number(order.amount),
        credits,
        utr: utr || null,
        status: "completed",
        createdAt: admin.firestore.FieldValue.serverTimestamp()
      });

      tx.update(orderRef, {
        status: "paid",
        gatewayOrderNo,
        utr: utr || null,
        paidAt: admin.firestore.FieldValue.serverTimestamp(),
        updatedAt: admin.firestore.FieldValue.serverTimestamp()
      });

      return "paid_and_credited";
    });

    return res.status(200).json({
      success: true,
      status: result
    });

  } catch (error) {
    console.error("WEBHOOK ERROR:", error.message);

    const code = error.message;

    return res.status(
      code === "ORDER_NOT_FOUND" ? 404 :
      code === "AMOUNT_MISMATCH" ||
      code === "GATEWAY_ORDER_MISMATCH" ||
      code === "INVALID_ORDER" ||
      code === "INVALID_WALLET_BALANCE" ? 400 : 500
    ).json({
      success: false,
      message: code || "Webhook processing failed"
    });
  }
};
