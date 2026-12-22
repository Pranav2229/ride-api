const jwt = require("jsonwebtoken");
const pool = require("./db.connection");

const adminAuthMiddleware = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return res.status(401).json({
        success: false,
        message: "Authorization token required",
      });
    }

    const token = authHeader.split(" ")[1];
    const decoded = jwt.verify(token, process.env.JWT_ACCESS_SECRET);

    if (!decoded || !decoded.adminId) {
      return res.status(403).json({
        success: false,
        message: "Admin access required",
      });
    }

    const { rows } = await pool.query(
      `SELECT id, full_name, email, role, is_active
       FROM public.admins
       WHERE id = $1
       LIMIT 1`,
      [decoded.adminId]
    );

    if (rows.length === 0 || !rows[0].is_active) {
      return res.status(403).json({
        success: false,
        message: "Admin account is inactive or not found",
      });
    }

    req.user = decoded;
    req.admin = rows[0];
    next();
  } catch (error) {
    return res.status(401).json({
      success: false,
      message: "Invalid or expired admin token",
    });
  }
};

const requireAdminRole = (...allowedRoles) => {
  const normalized = allowedRoles.map((r) => String(r).toUpperCase());
  return (req, res, next) => {
    const role = String(req.admin?.role || "").toUpperCase();
    if (!role || !normalized.includes(role)) {
      return res.status(403).json({
        success: false,
        message: "Insufficient admin permissions",
      });
    }
    return next();
  };
};

adminAuthMiddleware.requireAdminRole = requireAdminRole;

module.exports = adminAuthMiddleware;
