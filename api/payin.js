
module.exports = async (req, res) => {
  res.setHeader("Content-Type", "application/json");

  if (req.method !== "POST") {
    return res.status(405).json({
      success: false,
      message: "POST method only"
    });
  }

  return res.status(400).json({
    success: false,
    message: "Product verification is not configured yet."
  });
};

