
const crypto = require("crypto");
const admin = require("firebase-admin");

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

module.exports = async (req, res) => {
  res.setHeader(
    "Access-Control-Allow-Origin",
    "https://shurakshalife.in"
  );
  res.setHeader(
    "Vary",
    "Origin"
  );
  res.setHeader(
    "Access-Control-Allow-Methods",
    "POST, OPTIONS"
  );
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization"
  );

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  if (req.method !== "POST") {
    return res.status(405).json({
      success: false,
      message: "POST method only"
    });
  }

  try {
    const db = getDatabase();

    const authHeader = req.headers.authorization || "";

    if (!authHeader.startsWith("Bearer ")) {
      return res.status(401).json({
        success: false,
        message: "Authentication token missing"
      });
    }

    const idToken = authHeader.substring(7);
    const decoded = await admin.auth().verifyIdToken(idToken);
    const uid = decoded.uid;

    // Only active super admins can register notification devices.
    const adminSnap = await db
      .collection("adminUsers")
      .doc(uid)
      .get();

    if (
      !adminSnap.exists ||
      adminSnap.data().role !== "super_admin" ||
      adminSnap.data().active !== true
    ) {
      return res.status(403).json({
        success: false,
        message: "Admin access denied"
      });
    }

    let body = req.body;

    if (typeof body === "string") {
      body = JSON.parse(body);
    }

    if (Buffer.isBuffer(body)) {
      body = JSON.parse(body.toString("utf8"));
    }

    const token = body && body.token;

    if (
      typeof token !== "string" ||
      token.length < 20 ||
      token.length > 4096
    ) {
      return res.status(400).json({
        success: false,
        message: "Invalid notification token"
      });
    }

    const tokenHash = crypto
      .createHash("sha256")
      .update(token)
      .digest("hex");

    await db
      .collection("adminNotificationTokens")
      .doc(tokenHash)
      .set({
        uid,
        token,
        updatedAt: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });

    return res.status(200).json({
      success: true,
      message: "Admin notification device registered"
    });

  } catch (error) {
    console.error("ADMIN NOTIFICATION TOKEN ERROR:", error.message);

    return res.status(500).json({
      success: false,
      message: "Unable to register notification device"
    });
  }
};

