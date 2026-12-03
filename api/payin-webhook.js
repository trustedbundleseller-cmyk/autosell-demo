
const crypto = require("crypto");
const admin = require("firebase-admin");

const MIN_DEPOSIT = 100;
const MAX_DEPOSIT = 50000;

const ADMIN_URL = "https://shurakshalife.in/admin.html";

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

  const stringToSign = pairs.join("&") + `&key=${token}`;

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

// Send notification to registered active admin devices.
async function sendAdminPaymentNotification(db, payment) {
  try {
    const tokenSnapshot = await db
      .collection("adminNotificationTokens")
      .get();

    if (tokenSnapshot.empty) {
      console.log("No admin notification tokens registered.");
      return;
    }

    const tokenDocuments = tokenSnapshot.docs.filter(doc => {
      const data = doc.data();
      return typeof data.token === "string" && data.token.length > 0;
    });

    if (tokenDocuments.length === 0) {
      console.log("No valid admin FCM tokens found.");
      return;
    }

    // FCM multicast supports up to 500 tokens per request.
    for (let i = 0; i < tokenDocuments.length; i += 500) {
      const batch = tokenDocuments.slice(i, i + 500);
      const tokens = batch.map(doc => doc.data().token);

      const response = await admin.messaging().sendEachForMulticast({
        tokens,

        notification: {
          title: "SHURAKSHA LIFE - Payment Successful",
          body: `Customer payment ₹${payment.amount} received. Credits added successfully.`
        },

        data: {
          type: "payment_success",
          amount: String(payment.amount),
          merchantOrderNo: String(payment.merchantOrderNo),
          url: ADMIN_URL
        },

        webpush: {
          notification: {
            title: "SHURAKSHA LIFE",
            body: `Payment ₹${payment.amount} successful. Wallet credited.`,
            icon: "https://shurakshalife.in/favicon.ico"
          },
          fcmOptions: {
            link: ADMIN_URL
          }
        }
      });

      console.log(
        "FCM RESULT:",
        response.successCount,
        "sent,",
        response.failureCount,
        "failed"
      );

      // Remove invalid or expired FCM tokens.
      const deletePromises = [];

      response.responses.forEach((result, index) => {
        if (
          !result.success &&
          result.error &&
          [
            "messaging/registration-token-not-registered",
            "messaging/invalid-registration-token"
          ].includes(result.error.code)
        ) {
          deletePromises.push(batch[index].ref.delete());
        }
      });

      if (deletePromises.length > 0) {
        await Promise.all(deletePromises);
      }
    }
  } catch (error) {
    // Do not fail the payment webhook if push notification fails.
    console.error("ADMIN PUSH NOTIFICATION ERROR:", error.message);
  }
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
    const paymentAmount = Number(amount);

    if (
      !merchantOrderNo ||
      !gatewayOrderNo ||
      amount === undefined ||
      !Number.isFinite(paymentAmount) ||
      !Number.isInteger(paymentAmount) ||
      paymentAmount < MIN_DEPOSIT ||
      paymentAmount > MAX_DEPOSIT ||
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
        Number(order.amount) !== paymentAmount ||
        Number(order.credits) !== paymentAmount
      ) {
        throw new Error("AMOUNT_MISMATCH");
      }

      if (
        order.gatewayOrderNo &&
        String(order.gatewayOrderNo) !== String(gatewayOrderNo)
      ) {
        throw new Error("GATEWAY_ORDER_MISMATCH");
      }

      if (
        !order.uid ||
        !Number.isSafeInteger(Number(order.credits)) ||
        Number(order.credits) <= 0
      ) {
        throw new Error("INVALID_ORDER");
      }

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
          gatewayOrderNo: String(gatewayOrderNo),
          utr: utr || null,
          updatedAt: admin.firestore.FieldValue.serverTimestamp()
        });

        return states[state];
      }

      const walletRef = db
        .collection("wallets")
        .doc(String(order.uid));

      const transactionRef = db
        .collection("creditTransactions")
        .doc(String(merchantOrderNo));

      const walletSnap = await tx.get(walletRef);
      const transactionSnap = await tx.get(transactionRef);

      if (transactionSnap.exists) {
        tx.update(orderRef, {
          status: "paid",
          gatewayOrderNo: String(gatewayOrderNo),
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

      tx.create(transactionRef, {
        uid: String(order.uid),
        merchantOrderNo: String(merchantOrderNo),
        gatewayOrderNo: String(gatewayOrderNo),
        type: "credit_purchase",
        amount: paymentAmount,
        credits,
        utr: utr || null,
        status: "completed",
        createdAt: admin.firestore.FieldValue.serverTimestamp()
      });

      tx.update(orderRef, {
        status: "paid",
        gatewayOrderNo: String(gatewayOrderNo),
        utr: utr || null,
        paidAt: admin.firestore.FieldValue.serverTimestamp(),
        updatedAt: admin.firestore.FieldValue.serverTimestamp()
      });

      return "paid_and_credited";
    });

    console.log("WEBHOOK PROCESSED:", result);

    // Notify admin only after the first successful wallet credit.
    if (result === "paid_and_credited") {
      await sendAdminPaymentNotification(db, {
        amount: paymentAmount,
        merchantOrderNo: String(merchantOrderNo)
      });
    }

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
