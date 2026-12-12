
const admin = require("firebase-admin");

function getDB() {
  if (!admin.apps.length) {
    const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
    if (!raw) throw new Error("Firebase service account missing");

    const serviceAccount = JSON.parse(raw);
    if (serviceAccount.project_id !== "shuraksha-life") {
      throw new Error("Firebase project ID mismatch");
    }

    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount)
    });
  }
  return admin.firestore();
}

function send(res, status, data) {
  return res.status(status).json(data);
}

function dateISO(value) {
  if (!value) return null;
  if (typeof value.toDate === "function") return value.toDate().toISOString();
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  if (typeof value.seconds === "number") {
    return new Date(value.seconds * 1000).toISOString();
  }
  return null;
}

function cleanProfile(data = {}) {
  return {
    fullName: data.fullName || data.name || "",
    mobile: data.mobile || data.phone || data.mobileNumber || "",
    dob: data.dob || data.dateOfBirth || "",
    gender: data.gender || "",
    state: data.state || "",
    city: data.city || "",
    accountHolderName: data.accountHolderName || data.bankAccountHolderName || "",
    bankName: data.bankName || "",
    accountNumber: data.accountNumber || "",
    ifsc: data.ifsc || data.ifscCode || "",
    upiApp: data.upiApp || "",
    upiId: data.upiId || data.upiID || ""
  };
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
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");

  if (req.method === "OPTIONS") return res.status(200).end();

  if (req.method !== "POST") {
    return send(res, 405, { success: false, message: "POST only" });
  }

  try {
    const db = getDB();
    const authorization = req.headers.authorization || "";

    if (!authorization.startsWith("Bearer ")) {
      return send(res, 401, { success: false, message: "Login required" });
    }

    const decoded = await admin.auth().verifyIdToken(
      authorization.substring(7),
      true
    );

    const adminUid = decoded.uid;
    const adminSnap = await db.collection("adminUsers").doc(adminUid).get();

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

    let action = body.action;

    // Old frontend compatibility
    if (action === "getCustomer") {
      body.customerUid = body.uid;
      action = "details";
    }

    if (action === "updateCredits") {
      const signedAmount = Number(body.amount);
      body.customerUid = body.uid;
      body.operation = signedAmount > 0 ? "add" : "deduct";
      body.amount = Math.abs(signedAmount);
      body.reason = body.reason || "Super Admin manual credit adjustment";
      action = "adjustCredits";
    }

    if (action === "blockCustomer" || action === "unblockCustomer") {
      body.customerUid = body.uid;
      body.blocked = action === "blockCustomer";
      action = "setBlocked";
    }

    // CUSTOMER LIST
    if (action === "list") {
      const result = await admin.auth().listUsers(
        1000,
        body.pageToken || undefined
      );

      const customers = await Promise.all(result.users.map(async user => {
        const uid = user.uid;

        const [walletSnap, profileSnap] = await Promise.all([
          db.collection("wallets").doc(uid).get(),
          db.collection("payoutProfiles").doc(uid).get()
        ]);

        const wallet = walletSnap.exists ? walletSnap.data() : {};
        const profile = profileSnap.exists ? profileSnap.data() : {};

        return {
          uid,
          name: user.displayName || profile.fullName || profile.name || "",
          email: user.email || "",
          phone: user.phoneNumber || profile.mobile || profile.phone || "",
          disabled: user.disabled,
          createdAt: user.metadata.creationTime || null,
          lastLoginAt: user.metadata.lastSignInTime || null,
          balance: Number(wallet.balance || 0),
          profile: cleanProfile(profile)
        };
      }));

      return send(res, 200, {
        success: true,
        customers,
        nextPageToken: result.pageToken || null
      });
    }

    // CUSTOMER DETAILS
    if (action === "details") {
      const customerUid = String(body.customerUid || "").trim();
      if (!customerUid) {
        return send(res, 400, {
          success: false,
          message: "Customer UID required"
        });
      }

      const user = await admin.auth().getUser(customerUid);

      const [walletSnap, profileSnap, customerSnap, ordersSnap, transactionsSnap] =
        await Promise.all([
          db.collection("wallets").doc(customerUid).get(),
          db.collection("payoutProfiles").doc(customerUid).get(),
          db.collection("customers").doc(customerUid).get(),
          db.collection("orders")
            .where("customerId", "==", customerUid)
            .limit(200).get(),
          db.collection("creditTransactions")
            .where("uid", "==", customerUid)
            .limit(200).get()
        ]);

      const wallet = walletSnap.exists ? walletSnap.data() : {};
      const profile = profileSnap.exists ? profileSnap.data() : {};
      const customerRecord = customerSnap.exists ? customerSnap.data() : {};

      const orders = ordersSnap.docs.map(item => {
        const d = item.data();
        return {
          id: item.id,
          productName: d.productName || d.name || "Product",
          amount: Number(d.amount ?? d.price ?? 0),
          credits: Number(d.credits || 0),
          creditOut: Number(
            d.creditOut ?? d.creditout ?? d.credit_out ?? d.creditsOut ?? 0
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

      return send(res, 200, {
        success: true,
        customer: {
          uid: user.uid,
          name: user.displayName || profile.fullName || profile.name || "",
          email: user.email || "",
          phone: user.phoneNumber || profile.mobile || profile.phone || "",
          disabled: user.disabled,
          blocked: user.disabled || customerRecord.blocked === true,
          balance: Number(wallet.balance || 0),
          profile: cleanProfile(profile),
          createdAt: user.metadata.creationTime || null,
          lastLoginAt: user.metadata.lastSignInTime || null
        },
        orders,
        transactions
      });
    }

    // ADD / DEDUCT CREDITS
    if (action === "adjustCredits") {
      const customerUid = String(body.customerUid || "").trim();
      const amount = Number(body.amount);
      const operation = body.operation;
      const reason = String(body.reason || "").trim();

      if (!customerUid) {
        return send(res, 400, {
          success: false,
          message: "Customer UID required"
        });
      }

      if (
        !Number.isSafeInteger(amount) ||
        amount <= 0 ||
        amount > 1000000 ||
        !["add", "deduct"].includes(operation) ||
        reason.length < 3 ||
        reason.length > 200
      ) {
        return send(res, 400, {
          success: false,
          message: "Invalid amount, operation or reason"
        });
      }

      const user = await admin.auth().getUser(customerUid);
      if (user.disabled) {
        return send(res, 403, {
          success: false,
          message: "Unblock account before adjusting credits"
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

        if (!Number.isSafeInteger(newBalance) || newBalance < 0) {
          throw new Error("INVALID_NEW_BALANCE");
        }

        tx.set(walletRef, {
          uid: customerUid,
          balance: newBalance,
          updatedAt: admin.firestore.FieldValue.serverTimestamp()
        }, { merge: true });

        tx.create(transactionRef, {
          uid: customerUid,
          type: operation === "add" ? "admin_credit" : "admin_debit",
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

        return { oldBalance, newBalance };
      });

      return send(res, 200, {
        success: true,
        message: "Credits updated successfully",
        customerUid,
        ...result
      });
    }

    // BLOCK / UNBLOCK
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

      await admin.auth().updateUser(customerUid, { disabled: blocked });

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

    // ADMIN AUDIT
    if (action === "audit") {
      const [walletSnap, customerSnap] = await Promise.all([
        db.collection("adminWalletAdjustments").limit(200).get(),
        db.collection("adminCustomerActions").limit(200).get()
      ]);

      const records = [];

      walletSnap.forEach(item => {
        const d = item.data();
        records.push({
          id: item.id,
          type: "wallet_adjustment",
          operation: d.operation || "",
          customerUid: d.customerUid || "",
          adminUid: d.adminUid || "",
          amount: Number(d.amount || 0),
          oldBalance: Number(d.oldBalance || 0),
          newBalance: Number(d.newBalance || 0),
          reason: d.reason || "",
          createdAt: dateISO(d.createdAt)
        });
      });

      customerSnap.forEach(item => {
        const d = item.data();
        records.push({
          id: item.id,
          type: "customer_action",
          operation: d.action || "",
          customerUid: d.customerUid || "",
          adminUid: d.adminUid || "",
          createdAt: dateISO(d.createdAt)
        });
      });

      records.sort((a, b) =>
        new Date(b.createdAt || 0) - new Date(a.createdAt || 0)
      );

      return send(res, 200, { success: true, records });
    }

    return send(res, 400, {
      success: false,
      message: "Invalid action"
    });

  } catch (error) {
    console.error("ADMIN CUSTOMERS ERROR:", error);
    const message = error.message || "Request failed";

    const status =
      ["INSUFFICIENT_BALANCE", "INVALID_WALLET_BALANCE", "INVALID_NEW_BALANCE"].includes(message) ? 400 :
      message === "auth/user-not-found" ? 404 :
      500;

    return send(res, status, { success: false, message });
  }
};
