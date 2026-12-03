
const admin = require("firebase-admin");

/* FIREBASE ADMIN SETUP */

function getDB() {
  if (!admin.apps.length) {
    const raw = process.env.FIREBASE_SERVICE_ACCOUNT;

    if (!raw) {
      throw new Error("Firebase service account missing");
    }

    admin.initializeApp({
      credential: admin.credential.cert(JSON.parse(raw))
    });
  }

  return admin.firestore();
}

/* RESPONSE */

function send(res, status, data) {
  return res.status(status).json(data);
}

/* DATE FORMAT */

function dateISO(value) {
  if (!value) return null;

  if (typeof value.toDate === "function") {
    return value.toDate().toISOString();
  }

  if (value instanceof Date) {
    return value.toISOString();
  }

  if (typeof value === "string") {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }

  if (typeof value.seconds === "number") {
    return new Date(value.seconds * 1000).toISOString();
  }

  return null;
}

/* MAIN API */

module.exports = async (req, res) => {
  const origin = req.headers.origin || "";

  const allowed = [
    "https://trustedbundleseller-cmyk.github.io",
    "https://autosell-demo.vercel.app",
    "https://shurakshalife.in",
    "https://www.shurakshalife.in"
  ];

  if (allowed.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
  }

  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization"
  );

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
    const db = getDB();

    /* AUTHENTICATION */

    const authorization = req.headers.authorization || "";

    if (!authorization.startsWith("Bearer ")) {
      return send(res, 401, {
        success: false,
        message: "Login required"
      });
    }

    const decoded = await admin.auth().verifyIdToken(
      authorization.substring(7),
      true
    );

    const adminUid = decoded.uid;

    /* SUPER ADMIN VERIFICATION */

    const adminSnap = await db.collection("adminUsers")
      .doc(adminUid)
      .get();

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

    /* REQUEST BODY */

    let body = req.body || {};

    if (typeof body === "string") {
      body = JSON.parse(body);
    }

    let action = body.action;

    /* COMPATIBILITY WITH ADMIN HTML */

    if (action === "getCustomer") {
      body.customerUid = body.uid;
      action = "details";
    }

    if (action === "updateCredits") {
      const signedAmount = Number(body.amount);

      body.customerUid = body.uid;
      body.operation = signedAmount > 0 ? "add" : "deduct";
      body.amount = Math.abs(signedAmount);

      body.reason =
        body.reason || "Super Admin manual credit adjustment";

      action = "adjustCredits";
    }

    if (
      action === "blockCustomer" ||
      action === "unblockCustomer"
    ) {
      body.customerUid = body.uid;
      body.blocked = action === "blockCustomer";
      action = "setBlocked";
    }

    /* CUSTOMER LIST */

    if (action === "list") {
      const pageToken = body.pageToken || undefined;

      const result = await admin.auth().listUsers(
        1000,
        pageToken
      );

      const walletSnap = await db.collection("wallets").get();

      const wallets = {};

      walletSnap.forEach(item => {
        wallets[item.id] = Number(item.data().balance || 0);
      });

      const customers = result.users.map(user => ({
        uid: user.uid,
        name: user.displayName || "",
        email: user.email || "",
        phone: user.phoneNumber || "",
        disabled: user.disabled,
        createdAt: user.metadata.creationTime || null,
        lastLoginAt: user.metadata.lastSignInTime || null,
        balance: wallets[user.uid] || 0
      }));

      return send(res, 200, {
        success: true,
        customers,
        nextPageToken: result.pageToken || null
      });
    }

    /* CUSTOMER DETAILS + ORDER HISTORY + WALLET HISTORY */

    if (action === "details") {
      const customerUid = String(
        body.customerUid || ""
      ).trim();

      if (!customerUid) {
        return send(res, 400, {
          success: false,
          message: "Customer UID required"
        });
      }

      const user = await admin.auth().getUser(customerUid);

      const walletSnap = await db.collection("wallets")
        .doc(customerUid)
        .get();

      const [ordersSnap, transactionsSnap] = await Promise.all([
        db.collection("orders")
          .where("customerId", "==", customerUid)
          .limit(200)
          .get(),

        db.collection("creditTransactions")
          .where("uid", "==", customerUid)
          .limit(200)
          .get()
      ]);

      const orders = ordersSnap.docs.map(item => {
        const d = item.data();

        return {
          id: item.id,
          productName: d.productName || d.name || "Product",
          amount: Number(d.amount ?? d.price ?? 0),
          credits: Number(d.credits || 0),
          creditOut: Number(
            d.creditOut ??
            d.creditout ??
            d.credit_out ??
            d.creditsOut ??
            0
          ),
          status: d.status || "Unknown",
          createdAt: dateISO(d.createdAt),
          completedAt: dateISO(d.completedAt)
        };
      });

      const transactions = transactionsSnap.docs.map(item => {
        const d = item.data();

        return {
          id: item.id,
          type: d.type || "unknown",
          amount: Number(d.amount || 0),
          credits: Number(d.credits || 0),
          status: d.status || "Unknown",
          reason: d.reason || "",
          utr: d.utr || "",
          createdAt: dateISO(d.createdAt),
          adminUid: d.adminUid || ""
        };
      });

      orders.sort((a, b) =>
        new Date(b.createdAt || 0) -
        new Date(a.createdAt || 0)
      );

      transactions.sort((a, b) =>
        new Date(b.createdAt || 0) -
        new Date(a.createdAt || 0)
      );

      const balance = walletSnap.exists
        ? Number(walletSnap.data().balance || 0)
        : 0;

      return send(res, 200, {
        success: true,

        customer: {
          uid: user.uid,
          name: user.displayName || "",
          email: user.email || "",
          phone: user.phoneNumber || "",
          disabled: user.disabled,
          blocked: user.disabled,
          balance
        },

        orders,
        transactions
      });
    }

    /* ADD OR DEDUCT CREDITS */

    if (action === "adjustCredits") {
      const customerUid = String(
        body.customerUid || ""
      ).trim();

      const amount = Number(body.amount);
      const operation = body.operation;
      const reason = String(body.reason || "").trim();

      if (
        !customerUid ||
        !Number.isSafeInteger(amount) ||
        amount <= 0 ||
        amount > 1000000 ||
        !["add", "deduct"].includes(operation) ||
        reason.length < 3 ||
        reason.length > 200
      ) {
        return send(res, 400, {
          success: false,
          message: "Invalid customer, amount, operation or reason"
        });
      }

      if (customerUid === adminUid) {
        return send(res, 400, {
          success: false,
          message: "Cannot adjust your own admin wallet"
        });
      }

      const user = await admin.auth().getUser(customerUid);

      if (user.disabled) {
        return send(res, 403, {
          success: false,
          message: "Unblock customer before adjusting credits"
        });
      }

      const walletRef = db.collection("wallets").doc(customerUid);
      const transactionRef = db.collection("creditTransactions").doc();
      const auditRef = db.collection("adminWalletAdjustments").doc();

      const result = await db.runTransaction(async tx => {
        const walletSnap = await tx.get(walletRef);

        const oldBalance = walletSnap.exists
          ? Number(walletSnap.data().balance || 0)
          : 0;

        if (
          !Number.isSafeInteger(oldBalance) ||
          oldBalance < 0
        ) {
          throw new Error("INVALID_WALLET_BALANCE");
        }

        if (
          operation === "deduct" &&
          oldBalance < amount
        ) {
          throw new Error("INSUFFICIENT_BALANCE");
        }

        const delta = operation === "add"
          ? amount
          : -amount;

        const newBalance = oldBalance + delta;

        if (
          !Number.isSafeInteger(newBalance) ||
          newBalance < 0
        ) {
          throw new Error("INVALID_NEW_BALANCE");
        }

        tx.set(walletRef, {
          uid: customerUid,
          balance: newBalance,
          updatedAt: admin.firestore.FieldValue.serverTimestamp()
        }, {
          merge: true
        });

        tx.create(transactionRef, {
          uid: customerUid,
          type: operation === "add"
            ? "admin_credit"
            : "admin_debit",
          amount,
          credits: delta,
          status: "completed",
          reason,
          adminUid,
          createdAt: admin.firestore.FieldValue.serverTimestamp()
        });

        tx.create(auditRef, {
          customerUid,
          adminUid,
          operation,
          amount,
          reason,
          oldBalance,
          newBalance,
          createdAt: admin.firestore.FieldValue.serverTimestamp()
        });

        return {
          oldBalance,
          newBalance
        };
      });

      return send(res, 200, {
        success: true,
        message: "Credits updated successfully",
        ...result
      });
    }

    /* BLOCK OR UNBLOCK CUSTOMER */

    if (action === "setBlocked") {
      const customerUid = String(
        body.customerUid || ""
      ).trim();

      const blocked = body.blocked;

      if (
        !customerUid ||
        typeof blocked !== "boolean"
      ) {
        return send(res, 400, {
          success: false,
          message: "Customer UID and blocked status required"
        });
      }

      if (customerUid === adminUid) {
        return send(res, 400, {
          success: false,
          message: "You cannot block your own admin account"
        });
      }

      await admin.auth().updateUser(customerUid, {
        disabled: blocked
      });

      await db.collection("customers")
        .doc(customerUid)
        .set({
          uid: customerUid,
          blocked,
          status: blocked ? "blocked" : "active",
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          updatedBy: adminUid
        }, {
          merge: true
        });

      await db.collection("adminCustomerActions").add({
        customerUid,
        adminUid,
        action: blocked ? "blocked" : "unblocked",
        createdAt: admin.firestore.FieldValue.serverTimestamp()
      });

      return send(res, 200, {
        success: true,
        message: blocked
          ? "Customer blocked"
          : "Customer unblocked"
      });
    }

    /* ADMIN AUDIT RECORDS */

    if (action === "audit") {
      const [walletAuditSnap, customerAuditSnap] = await Promise.all([
        db.collection("adminWalletAdjustments")
          .limit(200)
          .get(),

        db.collection("adminCustomerActions")
          .limit(200)
          .get()
      ]);

      const walletRecords = walletAuditSnap.docs.map(item => {
        const d = item.data();

        return {
          id: item.id,
          type: "wallet_adjustment",
          operation: d.operation || "unknown",
          customerUid: d.customerUid || "",
          adminUid: d.adminUid || "",
          amount: Number(d.amount || 0),
          oldBalance: Number(d.oldBalance || 0),
          newBalance: Number(d.newBalance || 0),
          reason: d.reason || "",
          createdAt: dateISO(d.createdAt)
        };
      });

      const customerRecords = customerAuditSnap.docs.map(item => {
        const d = item.data();

        return {
          id: item.id,
          type: "customer_action",
          operation: d.action || "unknown",
          customerUid: d.customerUid || "",
          adminUid: d.adminUid || "",
          amount: null,
          oldBalance: null,
          newBalance: null,
          reason: d.reason || "",
          createdAt: dateISO(d.createdAt)
        };
      });

      const records = [
        ...walletRecords,
        ...customerRecords
      ];

      records.sort((a, b) =>
        new Date(b.createdAt || 0) -
        new Date(a.createdAt || 0)
      );

      return send(res, 200, {
        success: true,
        records
      });
    }

    /* INVALID ACTION */

    return send(res, 400, {
      success: false,
      message: "Invalid action"
    });

  } catch (error) {
    console.error("ADMIN CUSTOMERS ERROR:", error);

    const message = error.message || "Request failed";

    const status =
      message === "INSUFFICIENT_BALANCE" ||
      message === "INVALID_WALLET_BALANCE" ||
      message === "INVALID_NEW_BALANCE" ? 400 :
      message === "auth/user-not-found" ? 404 :
      500;

    return send(res, status, {
      success: false,
      message
    });
  }
};
