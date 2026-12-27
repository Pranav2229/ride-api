const express = require('express');
const router = express.Router();
const {
  body,
  validationResult
} = require("express-validator");
const {
  loginDriver,
  logoutDriver,
  registerDriver,
  updateDriverProfile,
  acceptRide,
  startRide,
  completeRide,
  updateDriverLocation,
  getDriverEarnings,
  verifyDriverOTP,
  resendDriverOTP,
  uploadDriverDocument,
  getDriverDocumentStatus,
  upsertVehicleDetails,
  getVehicleDetails,
  upsertBankDetails,
  getBankDetails,
  getDriverStatus,
  toggleOnline,
  getCurrentRide,
  markArrived,
  // payForRide
  markRidePaid,
  reportPaymentIssue,
  getDriverRides,
  getDriverNotifications,
  markDriverNotificationRead,
  markAllDriverNotificationsRead,
  createDriverNotification,
  getPendingPayments,
  getOnboardingStatus,
  getDriverRideById,
  uploadDriverAvatar,
  savePushToken,
  getDriverWallet,
  rechargeDriverWallet,
  updateMuteStatus,
  forgotDriverPassword,
  verifyDriverResetOtp,
  resetDriverPassword
} = require('../../controllers/DriverAuthentication/Driver.Controller.js');
const uploadDocument = require("../../middleware/uploadDocument.js")
const authMiddleware = require("../../middleware/Auth.token.js");
const uploadProfile = require("../../middleware/uploadProfile");
const verifyDriverSession = require("../../middleware/SessionHandling/DriverSession.js")
const {
  createDriverWalletTopupOrder,
  verifyDriverWalletTopup,
} = require("../../controllers/UserAuthentication/Payment.Controller.js");   // adjust path

const validate = (req, res, next) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    const formatted = {};
    errors.array().forEach((err) => {
      if (!formatted[err.path]) formatted[err.path] = err.msg;
    });

    return res.status(400).json({
      success: false,
      message: "Validation failed",
      errors: formatted,
    });
  }
  next();
};

router.post(
  "/register_driver",
  [
    body("full_name")
      .trim()
      .notEmpty()
      .withMessage("Full name is required"),

    body("email")
      .trim()
      .isEmail()
      .withMessage("Valid email is required"),

    body("phone")
      .trim()
      .isLength({ min: 10, max: 15 })
      .withMessage("Valid phone number is required"),

    body("password")
      .isLength({ min: 6 })
      .withMessage("Password must be at least 6 characters"),

    body("license_number")
      .trim()
      .notEmpty()
      .withMessage("License number is required"),

    body("aadhaar_number")
      .optional({ nullable: true })
      .trim()
      .isLength({ min: 12, max: 12 })
      .withMessage("Aadhaar number must be 12 digits"),

    body("pan_number")
      .optional({ nullable: true })
      .trim()
      .isLength({ min: 10, max: 10 })
      .withMessage("PAN number must be 10 characters")
  ],
  registerDriver
);

router.post("/forgot_password", forgotDriverPassword);
router.post("/verify_reset_otp", verifyDriverResetOtp);
router.post("/reset_password", resetDriverPassword);

// router.put(
//   "/update_driver_profile",

//   [
//     body("full_name")
//       .trim()
//       .notEmpty()
//       .withMessage("Full name is required"),

//     body("email")
//       .trim()
//       .isEmail()
//       .withMessage("Valid email is required"),

//     body("phone")
//       .trim()
//       .isLength({ min: 10, max: 15 })
//       .withMessage("Valid phone number is required"),

//     body("license_number")
//       .trim()
//       .notEmpty()
//       .withMessage("License number is required"),

//     body("aadhaar_number")
//       .optional({ nullable: true })
//       .trim()
//       .isLength({ min: 12, max: 12 })
//       .withMessage("Aadhaar number must be 12 digits"),

//     body("pan_number")
//       .optional({ nullable: true })
//       .trim()
//       .isLength({ min: 10, max: 10 })
//       .withMessage("PAN number must be 10 characters"),

//     body("profile_image")
//       .optional({ nullable: true })
//       .trim()
//   ],
//   updateDriverProfile
// );

// router.post(
//   "/login_driver",
//   [
//     body("email")
//       .notEmpty()
//       .withMessage("Email is required")
//       .isEmail()
//       .withMessage("Invalid email"),

//     body("password")
//       .notEmpty()
//       .withMessage("Password is required")
//   ],
//   loginDriver
// );

router.put(
  "/update_driver_profile",
  authMiddleware,
  verifyDriverSession,
  [
    body("full_name").trim().notEmpty().withMessage("Full name is required"),
    body("email").trim().isEmail().withMessage("Valid email is required"),
    body("phone").trim().isLength({ min: 10, max: 15 }).withMessage("Valid phone required"),
    body("license_number").trim().notEmpty().withMessage("License number is required"),
    body("aadhaar_number").optional({ nullable: true }).trim().isLength({ min: 12, max: 12 }),
    body("pan_number").optional({ nullable: true }).trim().isLength({ min: 10, max: 10 }),
    body("profile_image").optional({ nullable: true }).trim(),
    body("address").optional({ nullable: true }).trim(),
    body("city").optional({ nullable: true }).trim(),
    body("gender").optional({ nullable: true }).trim(),
    body("dob").optional({ nullable: true }).trim(),
  ],
  updateDriverProfile
);

router.post(
  "/login_driver",
  [
    body().custom((value, { req }) => {
      const id = String(
        req.body.identifier ||
        req.body.email ||
        req.body.phone ||
        ""
      ).trim();

      if (!id) throw new Error("Email or phone is required");

      const isEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(id);
      const isPhone = /^[0-9]{10,15}$/.test(id.replace(/\s+/g, ""));

      if (!isEmail && !isPhone) {
        throw new Error("Enter a valid email or 10-15 digit phone number");
      }
      return true;
    }),

    body("password")
      .notEmpty()
      .withMessage("Password is required")
      .isString()
      .trim()
      .isLength({ min: 6 })
      .withMessage("Password must be at least 6 characters"),
  ],
  loginDriver
);

router.post(
  "/accept_ride",
  authMiddleware, verifyDriverSession,
  [
    body("ride_id")
      .notEmpty()
      .withMessage("Ride ID is required"),
    // .isInt()
    // .withMessage("Ride ID must be a number"),

    body("vehicle_id")
      .notEmpty()
      .withMessage("Vehicle ID is required")
      .isInt()
      .withMessage("Vehicle ID must be a number")
  ],
  acceptRide
);

router.post(
  "/start_ride",
  authMiddleware, verifyDriverSession,
  [
    body("ride_id")
      .notEmpty()
      .withMessage("Ride ID is required")
      .isInt()
      .withMessage("Ride ID must be a number"),
    body("otp")                              // ✅ NEW
      .trim()
      .notEmpty()
      .withMessage("OTP is required")
      .isLength({ min: 6, max: 6 })
      .withMessage("OTP must be 6 digits")
      .isNumeric()
      .withMessage("OTP must be numeric")
  ],
  startRide
);

router.post(
  "/complete_ride",
  authMiddleware, verifyDriverSession,
  [
    body("ride_id")
      .notEmpty()
      .withMessage("Ride ID is required")
      .isInt()
      .withMessage("Ride ID must be a number")
  ],
  completeRide
);


router.post(
  "/update_location",
  authMiddleware, verifyDriverSession,
  [
    body("latitude")
      .notEmpty()
      .withMessage("Latitude is required")
      .isFloat({ min: -90, max: 90 })
      .withMessage("Latitude must be between -90 and 90"),

    body("longitude")
      .notEmpty()
      .withMessage("Longitude is required")
      .isFloat({ min: -180, max: 180 })
      .withMessage("Longitude must be between -180 and 180"),

    body("heading")
      .optional()
      .isFloat()
      .withMessage("Heading must be a number"),

    body("speed")
      .optional()
      .isFloat()
      .withMessage("Speed must be a number")
  ],
  updateDriverLocation
);

router.get(
  "/get_driver_arnings",
  authMiddleware, verifyDriverSession,
  getDriverEarnings
);

router.post(
  "/verify_driver_otp",
  [
    body("driver_id")
      .isInt()
      .withMessage("Valid driver ID is required"),

    body("otp")
      .trim()
      .isLength({ min: 6, max: 6 })
      .isNumeric()
      .withMessage("OTP must be a valid 6-digit number")
  ],
  verifyDriverOTP
);

router.post(
  "/resend_driver_otp",
  [
    body("driver_id")
      .trim()
      .notEmpty()
      .isInt()
      .withMessage("Driver ID must be a valid number")
  ],
  resendDriverOTP
);

router.post(
  "/upload_document",
  authMiddleware, verifyDriverSession,
  uploadDocument.single("file"),
  uploadDriverDocument
);

router.get(
  "/document_status",
  authMiddleware, verifyDriverSession,
  getDriverDocumentStatus
);
router.post(
  "/vehicle_details",
  authMiddleware, verifyDriverSession,
  upsertVehicleDetails);

router.get(
  "/vehicle_details",
  authMiddleware, verifyDriverSession,
  getVehicleDetails);


router.post(
  "/bank_details",
  authMiddleware, verifyDriverSession,
  [
    body("account_holder_name")
      .trim()
      .notEmpty()
      .withMessage("Account holder name is required")
      .isLength({ min: 3, max: 150 })
      .withMessage("Account holder name must be 3–150 characters")
      .matches(/^[A-Za-z .'-]+$/)
      .withMessage("Account holder name contains invalid characters"),

    body("bank_name")
      .trim()
      .notEmpty()
      .withMessage("Bank name is required")
      .isLength({ min: 2, max: 150 })
      .withMessage("Bank name must be 2–150 characters"),

    body("account_number")
      .trim()
      .notEmpty()
      .withMessage("Account number is required")
      .isLength({ min: 9, max: 18 })
      .withMessage("Account number must be 9–18 digits")
      .isNumeric()
      .withMessage("Account number must contain only digits"),

    body("ifsc_code")
      .trim()
      .notEmpty()
      .withMessage("IFSC code is required")
      .toUpperCase()
      .matches(/^[A-Z]{4}0[A-Z0-9]{6}$/)
      .withMessage("Invalid IFSC code (e.g. SBIN0001234)"),

    body("branch_name")
      .optional({ nullable: true, checkFalsy: true })
      .trim()
      .isLength({ max: 150 })
      .withMessage("Branch name must be at most 150 characters"),

    body("upi_id")
      .optional({ nullable: true, checkFalsy: true })
      .trim()
      .matches(/^[a-zA-Z0-9._-]{2,256}@[a-zA-Z]{2,64}$/)
      .withMessage("Invalid UPI ID (e.g. name@bank)"),
  ],
  validate,
  upsertBankDetails
);

router.get(
  "/get_bank_details",
  authMiddleware, verifyDriverSession,
  getBankDetails
);

router.post(
  "/toggle_online",
  authMiddleware, verifyDriverSession,
  [body("is_online").notEmpty().withMessage("is_online is required").isBoolean()],
  toggleOnline
);

router.get("/status", authMiddleware, verifyDriverSession, getDriverStatus);
router.get(
  "/current_ride",
  authMiddleware, verifyDriverSession,
  getCurrentRide
);

router.post(
  "/arrived_at_pickup",
  authMiddleware, verifyDriverSession,
  [
    body("ride_id").notEmpty().withMessage("Ride ID is required").isInt().withMessage("Ride ID must be a number"),
  ],
  markArrived
);


// router.post(
//   "/rides/:id/pay",
//   authMiddleware,verifyDriverSession,
//   [body("payment_method").optional({ nullable: true, checkFalsy: true }).trim()],
//   payForRide
// );

router.post(
  "/rides/:id/mark-paid",
  authMiddleware, verifyDriverSession,
  [body("payment_method").optional({ nullable: true, checkFalsy: true }).trim()],
  markRidePaid
);

router.post(
  "/rides/:id/report-payment-issue",
  authMiddleware, verifyDriverSession,
  [
    body("reason").trim().notEmpty().withMessage("Reason is required"),
    body("note").optional({ nullable: true, checkFalsy: true }).trim().isLength({ max: 500 }),
  ],
  reportPaymentIssue
);

router.get(
  "/get_driver_rides",
  authMiddleware, verifyDriverSession,
  getDriverRides
);

router.get(
  "/notifications",
  authMiddleware, verifyDriverSession,
  getDriverNotifications
);

router.post(
  "/notifications/read_all",
  authMiddleware, verifyDriverSession,
  markAllDriverNotificationsRead
);

router.post(
  "/notifications/:id/read",
  authMiddleware, verifyDriverSession,
  markDriverNotificationRead
);

router.get(
  "/onboarding_status",
  authMiddleware, verifyDriverSession,
  getOnboardingStatus
);

router.get("/pending_payments", authMiddleware, verifyDriverSession, getPendingPayments);
router.get("/rides/:id", authMiddleware, verifyDriverSession, getDriverRideById);
router.post(
  "/upload_avatar",
  authMiddleware,
  verifyDriverSession,   // ← use your driver session middleware
  uploadProfile.single("avatar"),
  uploadDriverAvatar
);

router.get(
  "/wallet",
  authMiddleware, verifyDriverSession,
  getDriverWallet
);

router.post(
  "/wallet/recharge",
  authMiddleware,
  verifyDriverSession,
  [body("amount").notEmpty().isFloat({ min: 1 }).withMessage("Amount must be > 0")],
  rechargeDriverWallet
);

router.post("/save_push_token", authMiddleware, verifyDriverSession, savePushToken);
router.post("/logout_driver", authMiddleware, verifyDriverSession, logoutDriver);

router.post(
  "/payment/wallet/create-topup-order",
  authMiddleware,
  verifyDriverSession,
  createDriverWalletTopupOrder
);

router.post(
  "/payment/wallet/verify-topup",
  authMiddleware,
  verifyDriverSession,
  verifyDriverWalletTopup
);

router.post(
  "/update_mute_status", 
  authMiddleware, 
  verifyDriverSession, 
  updateMuteStatus
);

module.exports = router;