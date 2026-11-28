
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

  const stringToSign =
    pairs.join("&") + `&key=${token}`;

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

    if (
      !merchantOrderNo ||
      !gatewayOrderNo ||
      !amount ||
      ![1, 2, 3, 4].includes(Number(payinState))
    ) {
      return res.status(400).json({
        success: false,
        message: "Invalid payment data"
      });
    }

    const ref = db
      .collection("paymentOrders")
      .doc(String(merchantOrderNo));

    const result = await db.runTransaction(async tx => {
      const snap = await tx.get(ref);

      if (!snap.exists) {
        throw new Error("ORDER_NOT_FOUND");
      }

      const order = snap.data();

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

      if (order.status === "paid") {
        return "already_paid";
      }

      const states = {
        1: "pending",
        2: "paid",
        3: "failed",
        4: "expired"
      };

      tx.update(ref, {
        status: states[Number(payinState)],
        gatewayOrderNo,
        utr: utr || null,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        ...(Number(payinState) === 2
          ? { paidAt: admin.firestore.FieldValue.serverTimestamp() }
          : {})
      });

      return states[Number(payinState)];
    });

    return res.status(200).json({
      success: true,
      status: result
    });

  } catch (error) {
    const code = error.message;

    return res.status(
      code === "ORDER_NOT_FOUND" ? 404 :
      code === "AMOUNT_MISMATCH" ||
      code === "GATEWAY_ORDER_MISMATCH" ? 400 : 500
    ).json({
      success: false,
      message: code || "Webhook processing failed"
    });
  }
};

