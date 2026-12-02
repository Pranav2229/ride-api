
const pool = require("../../middleware/db.connection.js");
const bcrypt = require("bcryptjs");

// =====================================================
// GET /api/general/admin/settings
// Fetch all admin settings
// =====================================================
const getSettings = async (req, res) => {
  try {
    const adminId = req.user?.adminId;

    if (!adminId) {
      return res.status(401).json({
        success: false,
        message: "Not authenticated",
      });
    }

    const [adminResult, notificationResult, platformResult] =
      await Promise.all([
        pool.query(
          `SELECT id, full_name, email, phone, role
           FROM public.admins
           WHERE id = $1`,
          [adminId]
        ),

        pool.query(
          `SELECT email_notifications, ride_notifications,
                  payment_notifications, kyc_notifications
           FROM public.admin_notification_preferences
           WHERE admin_id = $1`,
          [adminId]
        ),

        pool.query(
          `SELECT commission, minimum_fare, cancellation_window,
                  auto_assign, allow_cash, allow_online_payment
           FROM public.platform_settings
           WHERE id = 1`
        ),
      ]);

    if (adminResult.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Admin not found",
      });
    }

    const admin = adminResult.rows[0];

    const notifications = notificationResult.rows[0] || {
      email_notifications: true,
      ride_notifications: true,
      payment_notifications: true,
      kyc_notifications: true,
    };

    const platform = platformResult.rows[0];

    if (!platform) {
      return res.status(404).json({
        success: false,
        message: "Platform settings not found",
      });
    }

    return res.status(200).json({
      success: true,
      data: {
        profile: {
          id: admin.id,
          name: admin.full_name,
          email: admin.email,
          phone: admin.phone,
          role: admin.role,
        },
        notifications,
        fareRules: {
          commission: Number(platform.commission),
          minimumFare: Number(platform.minimum_fare),
          cancellationWindow: platform.cancellation_window,
        },
        ridePreferences: {
          autoAssign: platform.auto_assign,
          allowCash: platform.allow_cash,
          allowOnlinePayment: platform.allow_online_payment,
        },
      },
    });
  } catch (error) {
    console.error("getSettings error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch settings",
    });
  }
};


// =====================================================
// PUT /api/general/admin/settings/profile
// Update admin profile
// =====================================================
const updateAdminProfile = async (req, res) => {
  try {
    const adminId = req.user?.adminId;
    const name = String(req.body.name || "").trim();
    const email = String(req.body.email || "").trim().toLowerCase();
    const phone = String(req.body.phone || "").trim();

    if (!adminId) {
      return res.status(401).json({
        success: false,
        message: "Not authenticated",
      });
    }

    if (!name || !email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({
        success: false,
        message: "Valid name and email are required",
      });
    }

    const result = await pool.query(
      `UPDATE public.admins
       SET full_name = $1,
           email = $2,
           phone = $3,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $4
       RETURNING id, full_name, email, phone, role`,
      [name, email, phone || null, adminId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Admin not found",
      });
    }

    return res.status(200).json({
      success: true,
      message: "Profile updated successfully",
      data: result.rows[0],
    });
  } catch (error) {
    console.error("updateAdminProfile error:", error);

    if (error.code === "23505") {
      return res.status(409).json({
        success: false,
        message: "This email is already registered",
      });
    }

    return res.status(500).json({
      success: false,
      message: "Failed to update profile",
    });
  }
};


// =====================================================
// PUT /api/general/admin/settings/notifications
// Update notification preferences
// =====================================================
const updateNotificationPreferences = async (req, res) => {
  try {
    const adminId = req.user?.adminId;

    if (!adminId) {
      return res.status(401).json({
        success: false,
        message: "Not authenticated",
      });
    }

    const {
      emailNotifications,
      rideNotifications,
      paymentNotifications,
      kycNotifications,
    } = req.body;

    const values = [
      emailNotifications,
      rideNotifications,
      paymentNotifications,
      kycNotifications,
    ];

    if (!values.every((value) => typeof value === "boolean")) {
      return res.status(400).json({
        success: false,
        message: "All notification preferences must be true or false",
      });
    }

    const result = await pool.query(
      `INSERT INTO public.admin_notification_preferences
       (admin_id, email_notifications, ride_notifications,
        payment_notifications, kyc_notifications)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (admin_id)
       DO UPDATE SET
         email_notifications = EXCLUDED.email_notifications,
         ride_notifications = EXCLUDED.ride_notifications,
         payment_notifications = EXCLUDED.payment_notifications,
         kyc_notifications = EXCLUDED.kyc_notifications,
         updated_at = CURRENT_TIMESTAMP
       RETURNING email_notifications, ride_notifications,
                 payment_notifications, kyc_notifications`,
      [adminId, ...values]
    );

    return res.status(200).json({
      success: true,
      message: "Notification preferences saved successfully",
      data: result.rows[0],
    });
  } catch (error) {
    console.error("updateNotificationPreferences error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to update notification preferences",
    });
  }
};


// =====================================================
// PUT /api/general/admin/settings/fare-rules
// Update fare and commission settings
// =====================================================
const updateFareRules = async (req, res) => {
  try {
    const adminId = req.user?.adminId;

    if (!adminId) {
      return res.status(401).json({
        success: false,
        message: "Not authenticated",
      });
    }

    const commission = Number(req.body.commission);
    const minimumFare = Number(req.body.minimumFare);
    const cancellationWindow = Number(req.body.cancellationWindow);

    if (
      !Number.isFinite(commission) ||
      !Number.isFinite(minimumFare) ||
      !Number.isInteger(cancellationWindow) ||
      commission < 0 ||
      minimumFare < 0 ||
      cancellationWindow < 0
    ) {
      return res.status(400).json({
        success: false,
        message: "Enter valid non-negative fare settings",
      });
    }

    const result = await pool.query(
      `UPDATE public.platform_settings
       SET commission = $1,
           minimum_fare = $2,
           cancellation_window = $3,
           updated_by = $4,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = 1
       RETURNING commission, minimum_fare, cancellation_window`,
      [commission, minimumFare, cancellationWindow, adminId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Platform settings not found",
      });
    }

    return res.status(200).json({
      success: true,
      message: "Fare settings updated successfully",
      data: result.rows[0],
    });
  } catch (error) {
    console.error("updateFareRules error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to update fare settings",
    });
  }
};


// =====================================================
// PUT /api/general/admin/settings/ride-preferences
// Update ride preferences
// =====================================================
const updateRidePreferences = async (req, res) => {
  try {
    const adminId = req.user?.adminId;

    if (!adminId) {
      return res.status(401).json({
        success: false,
        message: "Not authenticated",
      });
    }

    const {
      autoAssign,
      allowCash,
      allowOnlinePayment,
    } = req.body;

    const values = [autoAssign, allowCash, allowOnlinePayment];

    if (!values.every((value) => typeof value === "boolean")) {
      return res.status(400).json({
        success: false,
        message: "All ride preferences must be true or false",
      });
    }

    const result = await pool.query(
      `UPDATE public.platform_settings
       SET auto_assign = $1,
           allow_cash = $2,
           allow_online_payment = $3,
           updated_by = $4,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = 1
       RETURNING auto_assign, allow_cash, allow_online_payment`,
      [autoAssign, allowCash, allowOnlinePayment, adminId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Platform settings not found",
      });
    }

    return res.status(200).json({
      success: true,
      message: "Ride preferences updated successfully",
      data: result.rows[0],
    });
  } catch (error) {
    console.error("updateRidePreferences error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to update ride preferences",
    });
  }
};


// =====================================================
// PUT /api/general/admin/settings/change-password
// Change admin password
// =====================================================
const changeAdminPassword = async (req, res) => {
  try {
    const adminId = req.user?.adminId;

    const currentPassword = String(req.body.currentPassword || "");
    const newPassword = String(req.body.newPassword || "");
    const confirmPassword = String(req.body.confirmPassword || "");

    if (!adminId) {
      return res.status(401).json({
        success: false,
        message: "Not authenticated",
      });
    }

    if (!currentPassword || !newPassword || !confirmPassword) {
      return res.status(400).json({
        success: false,
        message: "All password fields are required",
      });
    }

    if (newPassword.length < 8) {
      return res.status(400).json({
        success: false,
        message: "New password must contain at least 8 characters",
      });
    }

    if (newPassword !== confirmPassword) {
      return res.status(400).json({
        success: false,
        message: "New password and confirm password do not match",
      });
    }

    if (currentPassword === newPassword) {
      return res.status(400).json({
        success: false,
        message: "New password must be different from current password",
      });
    }

    const adminResult = await pool.query(
      `SELECT password
       FROM public.admins
       WHERE id = $1`,
      [adminId]
    );

    if (adminResult.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Admin not found",
      });
    }

    const passwordMatch = await bcrypt.compare(
      currentPassword,
      adminResult.rows[0].password
    );

    if (!passwordMatch) {
      return res.status(401).json({
        success: false,
        message: "Current password is incorrect",
      });
    }

    const hashedPassword = await bcrypt.hash(newPassword, 12);

    await pool.query(
      `UPDATE public.admins
       SET password = $1,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $2`,
      [hashedPassword, adminId]
    );

    return res.status(200).json({
      success: true,
      message: "Password changed successfully",
    });
  } catch (error) {
    console.error("changeAdminPassword error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to change password",
    });
  }
};


module.exports = {
  getSettings,
  updateAdminProfile,
  updateNotificationPreferences,
  updateFareRules,
  updateRidePreferences,
  changeAdminPassword,
};
