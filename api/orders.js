
const admin = require("firebase-admin");

/* FIREBASE INITIALIZATION */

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

/* ALLOWED WEBSITE ORIGINS */

const ALLOWED_ORIGINS = [
  "https://shurakshalife.in",
  "https://www.shurakshalife.in",
  "https://trustedbundleseller-cmyk.github.io",
  "https://autosell-demo.vercel.app"
];

/* RESPONSE */

function send(res, status, data) {
  return res.status(status).json(data);
}

/* CORS */

function setCors(req, res) {
  const origin = req.headers.origin;

  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
  }

  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization"
  );
  res.setHeader("Access-Control-Max-Age", "86400");
}

/* PARSE REQUEST BODY */

function parseBody(body) {
  if (Buffer.isBuffer(body)) {
    body = body.toString("utf8");
  }

  if (typeof body === "string") {
    body = JSON.parse(body);
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error("Invalid request body");
  }

  return body;
}

/* CREDIT OUT VALUE */

function getCreditOut(product) {
  const values = [
    product.creditOut,
    product.creditout,
    product.credit_out,
    product.creditsOut
  ];

  for (const value of values) {
    if (
      Number.isSafeInteger(value) &&
      value > 0
    ) {
      return value;
    }
  }

  return null;
}

/* TIMESTAMP FORMAT */

function toISOString(value) {
  if (!value) return null;

  if (typeof value.toDate === "function") {
    return value.toDate().toISOString();
  }

  const date = new Date(value);

  return Number.isNaN(date.getTime())
    ? null
    : date.toISOString();
}

/* MAIN API */

module.exports = async (req, res) => {

  setCors(req, res);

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

    /* AUTHENTICATION */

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

    const body = parseBody(req.body);
    const { action } = body;

    /* CUSTOMER ACCOUNT CHECK */

    if (action === "list" || action === "create") {
      const customer = await admin.auth().getUser(uid);

      if (customer.disabled) {
        return send(res, 403, {
          success: false,
          message: "Your account is blocked. Contact support."
        });
      }
    }

    /* 1. CUSTOMER ORDER HISTORY */

    if (action === "list") {

      const snapshot = await db
        .collection("orders")
        .where("customerId", "==", uid)
        .limit(100)
        .get();

      const orders = snapshot.docs.map(doc => {
        const data = doc.data();

        const creditOut = getCreditOut(data);

        return {
          orderId: doc.id,
          productId: data.productId || "",
          productName: data.productName || "Product",
          amount: data.amount || 0,
          credits: data.credits || 0,

          // CREDIT OUT HISTORY
          creditOut: creditOut,

          status: data.status || "Pending",
          createdAt: toISOString(data.createdAt),
          completesAt: toISOString(data.completesAt),
          completedAt: toISOString(data.completedAt)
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

    /* 2. CREATE CUSTOMER ORDER */

    if (action === "create") {

      const { productId } = body;

      if (
        !productId ||
        typeof productId !== "string" ||
        productId.length > 150
      ) {
        return send(res, 400, {
          success: false,
          message: "Invalid product"
        });
      }

      const productRef = db
        .collection("products")
        .doc(productId);

      const walletRef = db
        .collection("wallets")
        .doc(uid);

      const orderRef = db
        .collection("orders")
        .doc();

      const now = Date.now();

      const completesAt = admin.firestore.Timestamp.fromMillis(
        now + 60 * 60 * 1000
      );

      const result = await db.runTransaction(async tx => {

        /* READ DOCUMENTS FIRST */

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

        // GET CREDIT OUT FROM ADMIN PRODUCT
        const creditOut = getCreditOut(product);

        const balance = wallet.balance;

        /* PRODUCT VALIDATION */

        if (
          product.active !== true ||
          !Number.isSafeInteger(price) ||
          price <= 0 ||
          !Number.isSafeInteger(stock) ||
          stock <= 0 ||
          creditOut === null
        ) {
          throw new Error("Product unavailable");
        }

        /* WALLET VALIDATION */

        if (
          typeof balance !== "number" ||
          !Number.isFinite(balance) ||
          balance < 0
        ) {
          throw new Error("Invalid wallet balance");
        }

        if (balance < price) {
          throw new Error("Insufficient credits");
        }

        /* WALLET DEBIT */

        tx.update(walletRef, {
          balance: balance - price,
          updatedAt:
            admin.firestore.FieldValue.serverTimestamp()
        });

        /* STOCK UPDATE */

        tx.update(productRef, {
          stock: stock - 1,
          updatedAt:
            admin.firestore.FieldValue.serverTimestamp()
        });

        /* CREATE ORDER */

        tx.create(orderRef, {
          customerId: uid,
          customerEmail: decoded.email || "",
          productId: productId,
          productName: product.name || "Product",
          amount: price,
          credits: price,

          // SAVE CREDIT OUT SNAPSHOT
          creditOut: creditOut,

          status: "Pending",
          createdAt:
            admin.firestore.FieldValue.serverTimestamp(),
          completesAt: completesAt
        });

        return {
          orderId: orderRef.id,
          productId: productId,
          productName: product.name || "Product",
          amount: price,
          credits: price,

          // RETURN CREDIT OUT
          creditOut: creditOut,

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

    /* 3. ADMIN COMPLETE ORDER */

    if (action === "complete") {

      const adminRef = db
        .collection("adminUsers")
        .doc(uid);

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

      if (
        !orderId ||
        typeof orderId !== "string" ||
        orderId.length > 150
      ) {
        return send(res, 400, {
          success: false,
          message: "Invalid order ID"
        });
      }

      const orderRef = db
        .collection("orders")
        .doc(orderId);

      await db.runTransaction(async tx => {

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
          typeof order.completesAt.toMillis !== "function" ||
          order.completesAt.toMillis() > Date.now()
        ) {
          throw new Error(
            "One hour timer is not finished yet"
          );
        }

        tx.update(orderRef, {
          status: "Completed",
          completedAt:
            admin.firestore.FieldValue.serverTimestamp(),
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

    console.error(
      "ORDER API ERROR:",
      error.message
    );

    const message = error.message || "Order failed";

    const statusCode =
      message === "Product not found" ||
      message === "Order not found" ? 404 :

      message === "Login required" ? 401 :

      message === "Insufficient credits" ||
      message === "Product unavailable" ||
      message === "Order is not pending" ||
      message === "One hour timer is not finished yet" ? 400 :

      message === "Wallet not found" ||
      message === "Invalid wallet balance" ? 400 :

      message === "Invalid request body" ? 400 :

      500;

    return send(res, statusCode, {
      success: false,
      message: message
    });
  }
};
