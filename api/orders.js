
const admin = require("firebase-admin");

if (!admin.apps.length) {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;

  if (!raw) {
    throw new Error("FIREBASE_SERVICE_ACCOUNT missing");
  }

  admin.initializeApp({
    credential: admin.credential.cert(JSON.parse(raw))
  });
}

const db = admin.firestore();

function send(res, status, data) {
  return res.status(status).json(data);
}

module.exports = async (req, res) => {
  // Correct Customer Website Origin
  const allowedOrigin =
    "https://trustedbundleseller-cmyk.github.io";

  const origin = req.headers.origin;

  if (origin === allowedOrigin) {
    res.setHeader("Access-Control-Allow-Origin", allowedOrigin);
  }

  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization"
  );
  res.setHeader("Vary", "Origin");

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  if (req.method !== "POST") {
    return send(res, 405, {
      success: false,
      message: "POST only"
    });
  }

  try {
    const authorization = req.headers.authorization || "";

    const token = authorization.startsWith("Bearer ")
      ? authorization.substring(7)
      : "";

    if (!token) {
      return send(res, 401, {
        success: false,
        message: "Login required"
      });
    }

    const decoded = await admin.auth().verifyIdToken(token);
    const uid = decoded.uid;

    let body = req.body || {};

    if (typeof body === "string") {
      body = JSON.parse(body);
    }

    const { action } = body;

    // Check blocked customer for customer actions
    if (action === "list" || action === "create") {
      const customer = await admin.auth().getUser(uid);

      if (customer.disabled) {
        return send(res, 403, {
          success: false,
          message: "Your account is blocked. Contact support."
        });
      }
    }

    // 1. CUSTOMER PURCHASE HISTORY
    if (action === "list") {
      const snapshot = await db
        .collection("orders")
        .where("customerId", "==", uid)
        .limit(100)
        .get();

      const orders = snapshot.docs.map((doc) => {
        const data = doc.data();

        return {
          orderId: doc.id,
          productId: data.productId || "",
          productName: data.productName || "Product",
          amount: data.amount || 0,
          credits: data.credits || 0,
          status: data.status || "Pending",

          createdAt: data.createdAt
            ? data.createdAt.toDate().toISOString()
            : null,

          completesAt: data.completesAt
            ? data.completesAt.toDate().toISOString()
            : null,

          completedAt: data.completedAt
            ? data.completedAt.toDate().toISOString()
            : null
        };
      });

      orders.sort((a, b) =>
        new Date(b.createdAt || 0) -
        new Date(a.createdAt || 0)
      );

      return send(res, 200, {
        success: true,
        orders
      });
    }

    // 2. CREATE CUSTOMER ORDER
    if (action === "create") {
      const { productId } = body;

      if (!productId || typeof productId !== "string") {
        return send(res, 400, {
          success: false,
          message: "Invalid product"
        });
      }

      const productRef = db.collection("products").doc(productId);
      const walletRef = db.collection("wallets").doc(uid);
      const orderRef = db.collection("orders").doc();

      const now = Date.now();

      const completesAt = admin.firestore.Timestamp.fromMillis(
        now + 60 * 60 * 1000
      );

      const result = await db.runTransaction(async (tx) => {
        const productSnap = await tx.get(productRef);
        const walletSnap = await tx.get(walletRef);

        if (!productSnap.exists) {
          throw new Error("Product not found");
        }

        if (!walletSnap.exists) {
          throw new Error("Wallet not found");
        }

        const product = productSnap.data();
        const wallet = walletSnap.data();

        const price = product.price;
        const stock = product.stock;
        const balance = wallet.balance;

        if (
          product.active !== true ||
          !Number.isSafeInteger(price) ||
          price <= 0 ||
          !Number.isSafeInteger(stock) ||
          stock <= 0
        ) {
          throw new Error("Product unavailable");
        }

        if (
          typeof balance !== "number" ||
          balance < price
        ) {
          throw new Error("Insufficient credits");
        }

        tx.update(walletRef, {
          balance: balance - price
        });

        tx.update(productRef, {
          stock: stock - 1,
          updatedAt: admin.firestore.FieldValue.serverTimestamp()
        });

        tx.create(orderRef, {
          customerId: uid,
          customerEmail: decoded.email || "",
          productId,
          productName: product.name || "Product",
          amount: price,
          credits: price,
          status: "Pending",

          createdAt: admin.firestore.FieldValue.serverTimestamp(),
          completesAt
        });

        return {
          orderId: orderRef.id,
          productName: product.name || "Product",
          amount: price,
          status: "Pending",
          createdAt: new Date(now).toISOString(),
          completesAt: new Date(
            now + 60 * 60 * 1000
          ).toISOString()
        };
      });

      return send(res, 200, {
        success: true,
        message: "Order placed",
        order: result
      });
    }

    // 3. ADMIN COMPLETE ORDER
    if (action === "complete") {
      const adminRef = db.collection("adminUsers").doc(uid);
      const adminSnap = await adminRef.get();

      if (
        !adminSnap.exists ||
        adminSnap.data().role !== "super_admin" ||
        adminSnap.data().active !== true
      ) {
        return send(res, 403, {
          success: false,
          message: "Super Admin access required"
        });
      }

      const { orderId } = body;

      if (!orderId || typeof orderId !== "string") {
        return send(res, 400, {
          success: false,
          message: "Invalid order ID"
        });
      }

      const orderRef = db.collection("orders").doc(orderId);

      await db.runTransaction(async (tx) => {
        const snap = await tx.get(orderRef);

        if (!snap.exists) {
          throw new Error("Order not found");
        }

        const order = snap.data();

        if (order.status !== "Pending") {
          throw new Error("Order is not pending");
        }

        if (
          !order.completesAt ||
          order.completesAt.toMillis() > Date.now()
        ) {
          throw new Error("One hour timer is not finished yet");
        }

        tx.update(orderRef, {
          status: "Completed",
          completedAt: admin.firestore.FieldValue.serverTimestamp(),
          completedBy: uid
        });
      });

      return send(res, 200, {
        success: true,
        message: "Order completed"
      });
    }

    return send(res, 400, {
      success: false,
      message: "Invalid action"
    });

  } catch (error) {
    console.error("ORDER API ERROR:", error);

    return send(res, 400, {
      success: false,
      message: error.message || "Order failed"
    });
  }
};
