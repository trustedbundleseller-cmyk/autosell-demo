
const admin = require("firebase-admin");

function getDB() {
  if (!admin.apps.length) {
    const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
    if (!raw) throw new Error("Firebase service account missing");

    admin.initializeApp({
      credential: admin.credential.cert(JSON.parse(raw))
    });
  }
  return admin.firestore();
}

function send(res, status, data) {
  return res.status(status).json(data);
}

function dateISO(value) {
  if (!value) return null;
  if (typeof value.toDate === "function") {
    return value.toDate().toISOString();
  }
  return null;
}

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

  if (req.method === "OPTIONS") return res.status(200).end();

  if (req.method !== "POST") {
    return send(res, 405, {
      success: false,
      message: "POST only"
    });
  }

  try {
    const db = getDB();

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

    const adminSnap = await db.collection("adminUsers")
      .doc(adminUid).get();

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

    let body = req.body || {};
    if (typeof body === "string") body = JSON.parse(body);

    const { action } = body;

    // CUSTOMER LIST
    if (action === "list") {
      const pageToken = body.pageToken || undefined;

      const result = await admin.auth().listUsers(1000, pageToken);
      const walletSnap = await db.collection("wallets").get();

      const wallets = {};

      walletSnap.forEach(doc => {
        wallets[doc.id] = Number(doc.data().balance || 0);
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

    // CUSTOMER DETAILS + HISTORY
    if (action === "details") {
      const customerUid = String(body.customerUid || "").trim();

      if (!customerUid) {
        return send(res, 400, {
          success: false,
          message: "Customer UID required"
        });
      }

      const user = await admin.auth().getUser(customerUid);

      const walletSnap = await db.collection("wallets")
        .doc(customerUid).get();

      const [ordersSnap, transactionsSnap] = await Promise.all([
        db.collection("orders")
          .where("customerId", "==", customerUid)
          .limit(200).get(),

        db.collection("creditTransactions")
          .where("uid", "==", customerUid)
          .limit(200).get()
      ]);

      const orders = ordersSnap.docs.map(doc => {
        const d = doc.data();

        return {
          id: doc.id,
          productName: d.productName || "Product",
          amount: Number(d.amount || 0),
          credits: Number(d.credits || 0),

          // CREDIT OUT
          creditOut: Number.isSafeInteger(d.creditOut)
            ? d.creditOut
            : null,

          status: d.status || "Unknown",
          createdAt: dateISO(d.createdAt),
          completedAt: dateISO(d.completedAt)
        };
      });

      const transactions = transactionsSnap.docs.map(doc => {
        const d = doc.data();

        return {
          id: doc.id,
          type: d.type || "unknown",
          amount: Number(d.amount || 0),
          credits: Number(d.credits || 0),
          status: d.status || "Unknown",
          utr: d.utr || "",
          createdAt: dateISO(d.createdAt),
          adminUid: d.adminUid || ""
        };
      });

      orders.sort((a, b) =>
        new Date(b.createdAt || 0) - new Date(a.createdAt || 0)
      );

      transactions.sort((a, b) =>
        new Date(b.createdAt || 0) - new Date(a.createdAt || 0)
      );

      return send(res, 200, {
        success: true,

        customer: {
          uid: user.uid,
          name: user.displayName || "",
          email: user.email || "",
          phone: user.phoneNumber || "",
          disabled: user.disabled,
          balance: walletSnap.exists
            ? Number(walletSnap.data().balance || 0)
            : 0
        },

        orders,
        transactions
      });
    }

    // ADD OR DEDUCT CREDITS
    if (action === "adjustCredits") {
      const customerUid = String(body.customerUid || "").trim();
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

        if (!Number.isSafeInteger(oldBalance) || oldBalance < 0) {
          throw new Error("INVALID_WALLET_BALANCE");
        }

        if (operation === "deduct" && oldBalance < amount) {
          throw new Error("INSUFFICIENT_BALANCE");
        }

        const delta = operation === "add" ? amount : -amount;
        const newBalance = oldBalance + delta;

        tx.set(walletRef, {
          uid: customerUid,
          balance: newBalance,
          updatedAt: admin.firestore.FieldValue.serverTimestamp()
        }, { merge: true });

        tx.create(transactionRef, {
          uid: customerUid,
          type: operation === "add" ? "admin_credit" : "admin_debit",
          amount: amount,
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

        return { oldBalance, newBalance };
      });

      return send(res, 200, {
        success: true,
        message: "Credits updated successfully",
        ...result
      });
    }

    // BLOCK OR UNBLOCK CUSTOMER
    if (action === "setBlocked") {
      const customerUid = String(body.customerUid || "").trim();
      const blocked = body.blocked;

      if (!customerUid || typeof blocked !== "boolean") {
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

      await db.collection("customers").doc(customerUid).set({
        uid: customerUid,
        blocked,
        status: blocked ? "blocked" : "active",
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        updatedBy: adminUid
      }, { merge: true });

      await db.collection("adminCustomerActions").add({
        customerUid,
        adminUid,
        action: blocked ? "blocked" : "unblocked",
        createdAt: admin.firestore.FieldValue.serverTimestamp()
      });

      return send(res, 200, {
        success: true,
        message: blocked ? "Customer blocked" : "Customer unblocked"
      });
    }

    return send(res, 400, {
      success: false,
      message: "Invalid action"
    });

  } catch (error) {
    console.error("ADMIN CUSTOMERS ERROR:", error);

    const message = error.message || "Request failed";

    const status =
      message === "INSUFFICIENT_BALANCE" ? 400 :
      message === "INVALID_WALLET_BALANCE" ? 400 :
      message === "auth/user-not-found" ? 404 : 500;

    return send(res, status, {
      success: false,
      message
    });
  }
};
