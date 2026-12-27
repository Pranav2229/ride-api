const bcrypt = require("bcryptjs");
const crypto = require("crypto");
const pool = require("../middleware/db.connection.js");
const { generateOTP } = require("../middleware/otp.js");
const { sendOtpEmail } = require("../services/email.service.js");

const ACCOUNT_CONFIG = {
  USER: {
    table: "public.users",
    otpTable: "public.user_otps",
    otpFkColumn: "user_id",
    loginProcName: "login_user",
    label: "Customer",
  },
  DRIVER: {
    table: "public.drivers",
    otpTable: "public.driver_otps",
    otpFkColumn: "driver_id",
    loginProcName: "login_driver",
    label: "Driver",
  },
};

function maskEmail(email) {
  if (!email || !email.includes("@")) return "";
  const [local, domain] = email.split("@");
  if (local.length <= 2) return `${local[0] || "*"}***@${domain}`;
  return `${local.slice(0, 2)}${"*".repeat(Math.min(5, local.length - 2))}@${domain}`;
}

async function findAccountByIdentifier(cfg, rawIdentifier) {
  const identifier = String(rawIdentifier || "").trim();
  if (!identifier) return null;
  const cleanedPhone = identifier.replace(/[\s\-()]/g, "");

  const { rows } = await pool.query(
    `SELECT id, full_name, email, phone, password
     FROM ${cfg.table}
     WHERE LOWER(COALESCE(email, '')) = LOWER($1)
        OR COALESCE(phone, '') = $1
        OR REGEXP_REPLACE(COALESCE(phone, ''), '[^0-9]', '', 'g') = REGEXP_REPLACE($2, '[^0-9]', '', 'g')
     LIMIT 1`,
    [identifier, cleanedPhone]
  );
  return rows[0] || null;
}

/**
 * Format/hash new password to match the existing DB hash format or login SP.
 */
async function formatPasswordForStorage(cfg, existingHash, newPassword) {
  const raw = String(newPassword);
  const current = String(existingHash || "");

  if (/^\$2[aby]\$\d{2}\$/.test(current)) {
    return bcrypt.hash(raw, 10);
  }
  if (/^[a-f0-9]{64}$/i.test(current)) {
    return crypto.createHash("sha256").update(raw).digest("hex");
  }
  if (/^[a-f0-9]{32}$/i.test(current)) {
    return crypto.createHash("md5").update(raw).digest("hex");
  }

  try {
    const { rows } = await pool.query(
      `SELECT prosrc FROM pg_proc WHERE LOWER(proname) = $1 LIMIT 1`,
      [cfg.loginProcName]
    );
    const src = String(rows[0]?.prosrc || "").toLowerCase();
    if (src.includes("crypt(")) {
      return bcrypt.hash(raw, 10);
    }
    if (src.includes("sha256")) {
      return crypto.createHash("sha256").update(raw).digest("hex");
    }
    if (src.includes("md5(")) {
      return crypto.createHash("md5").update(raw).digest("hex");
    }
  } catch {
    // Fallback if pg_proc check is mocked/unavailable
  }

  return raw;
}

function createPasswordResetHandlers(accountType) {
  const cfg = ACCOUNT_CONFIG[accountType];
  if (!cfg) {
    throw new Error(`Unknown account type: ${accountType}`);
  }

  const forgotPassword = async (req, res) => {
    try {
      const identifier = String(
        req.body.identifier || req.body.email || req.body.phone || ""
      ).trim();

      if (!identifier) {
        return res.status(400).json({
          success: false,
          message: "Email or phone number is required",
        });
      }

      const account = await findAccountByIdentifier(cfg, identifier);
      if (!account) {
        return res.status(404).json({
          success: false,
          message: `No ${cfg.label.toLowerCase()} account found with that email or phone number`,
        });
      }

      if (!account.email) {
        return res.status(400).json({
          success: false,
          message: "No email address is linked to this account. Please contact support.",
        });
      }

      const otp = generateOTP();
      const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

      // Mark previous unused OTPs as consumed before inserting the fresh one
      await pool.query(
        `UPDATE ${cfg.otpTable}
         SET is_verified = true
         WHERE ${cfg.otpFkColumn} = $1 AND COALESCE(is_verified, false) = false`,
        [account.id]
      );

      await pool.query(
        `INSERT INTO ${cfg.otpTable} (${cfg.otpFkColumn}, otp, expires_at, is_verified)
         VALUES ($1, $2, $3, false)`,
        [account.id, otp, expiresAt]
      );

      const emailResult = await sendOtpEmail({
        toEmail: account.email,
        toName: account.full_name || cfg.label,
        otpCode: otp,
        purpose: "password_reset",
      });

      const payload = {
        masked_email: maskEmail(account.email),
        email_sent: Boolean(emailResult?.sent),
      };

      if (!emailResult?.sent && process.env.NODE_ENV !== "production") {
        payload.dev_otp = otp;
      }

      return res.status(200).json({
        success: true,
        message: emailResult?.sent
          ? `OTP sent to ${payload.masked_email}`
          : "OTP generated (check dev_otp if email service is not configured locally)",
        data: payload,
      });
    } catch (error) {
      console.error(`${accountType} forgotPassword error:`, error);
      return res.status(500).json({
        success: false,
        message: "Failed to process forgot password request",
      });
    }
  };

  const verifyResetOtp = async (req, res) => {
    try {
      const identifier = String(
        req.body.identifier || req.body.email || req.body.phone || ""
      ).trim();
      const otp = String(req.body.otp || "").trim();

      if (!identifier || !/^\d{6}$/.test(otp)) {
        return res.status(400).json({
          success: false,
          message: "Valid email/phone and 6-digit OTP are required",
        });
      }

      const account = await findAccountByIdentifier(cfg, identifier);
      if (!account) {
        return res.status(404).json({
          success: false,
          message: "Account not found",
        });
      }

      const { rows } = await pool.query(
        `SELECT id, otp, expires_at
         FROM ${cfg.otpTable}
         WHERE ${cfg.otpFkColumn} = $1
           AND COALESCE(is_verified, false) = false
         ORDER BY created_at DESC, id DESC
         LIMIT 1`,
        [account.id]
      );

      if (rows.length === 0) {
        return res.status(400).json({
          success: false,
          message: "No active OTP found. Please request a new OTP.",
        });
      }

      const latest = rows[0];
      if (new Date(latest.expires_at).getTime() < Date.now()) {
        return res.status(400).json({
          success: false,
          message: "OTP has expired. Please request a new OTP.",
        });
      }

      if (String(latest.otp) !== otp) {
        return res.status(400).json({
          success: false,
          message: "Invalid OTP. Please check and try again.",
        });
      }

      return res.status(200).json({
        success: true,
        message: "OTP verified",
      });
    } catch (error) {
      console.error(`${accountType} verifyResetOtp error:`, error);
      return res.status(500).json({
        success: false,
        message: "Failed to verify OTP",
      });
    }
  };

  const resetPassword = async (req, res) => {
    const client = await pool.connect();
    try {
      const identifier = String(
        req.body.identifier || req.body.email || req.body.phone || ""
      ).trim();
      const otp = String(req.body.otp || "").trim();
      const newPassword = String(req.body.new_password || req.body.password || "").trim();

      if (!identifier || !/^\d{6}$/.test(otp)) {
        return res.status(400).json({
          success: false,
          message: "Valid email/phone and 6-digit OTP are required",
        });
      }

      if (newPassword.length < 6) {
        return res.status(400).json({
          success: false,
          message: "New password must be at least 6 characters",
        });
      }

      const account = await findAccountByIdentifier(cfg, identifier);
      if (!account) {
        return res.status(404).json({
          success: false,
          message: "Account not found",
        });
      }

      await client.query("BEGIN");

      const otpRes = await client.query(
        `SELECT id, otp, expires_at
         FROM ${cfg.otpTable}
         WHERE ${cfg.otpFkColumn} = $1
           AND COALESCE(is_verified, false) = false
         ORDER BY created_at DESC, id DESC
         LIMIT 1
         FOR UPDATE`,
        [account.id]
      );

      if (otpRes.rows.length === 0) {
        await client.query("ROLLBACK");
        return res.status(400).json({
          success: false,
          message: "No active OTP found. Please request a new OTP.",
        });
      }

      const latest = otpRes.rows[0];
      if (new Date(latest.expires_at).getTime() < Date.now()) {
        await client.query("ROLLBACK");
        return res.status(400).json({
          success: false,
          message: "OTP has expired. Please request a new OTP.",
        });
      }

      if (String(latest.otp) !== otp) {
        await client.query("ROLLBACK");
        return res.status(400).json({
          success: false,
          message: "Invalid OTP. Please check and try again.",
        });
      }

      const formattedPassword = await formatPasswordForStorage(
        cfg,
        account.password,
        newPassword
      );

      await client.query(
        `UPDATE ${cfg.otpTable}
         SET is_verified = true
         WHERE id = $1`,
        [latest.id]
      );

      await client.query(
        `UPDATE ${cfg.table}
         SET password = $1,
             session_token = NULL,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $2`,
        [formattedPassword, account.id]
      );

      await client.query("COMMIT");

      return res.status(200).json({
        success: true,
        message: "Password reset successful. Please sign in with your new password.",
      });
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      console.error(`${accountType} resetPassword error:`, error);
      return res.status(500).json({
        success: false,
        message: "Failed to reset password",
      });
    } finally {
      client.release();
    }
  };

  return {
    forgotPassword,
    verifyResetOtp,
    resetPassword,
  };
}

module.exports = {
  createPasswordResetHandlers,
  formatPasswordForStorage,
};
