const express = require('express');
const router = express.Router();
const {
    body,
} = require("express-validator");
const {
    adminLogin,
    getDashboardKpis,
    getDashboardAlerts,
    getDashboardCharts,
    getDashboardLiveRides,
    getDashboardRecentCancellations,
    getDashboardOverview,
    getKycList,
    getKycDetail,
    approveKyc,
    rejectKyc,
    getKycStats,
    getDocumentsList,
    getDriverDocuments,
    updateDocumentStatus,
    updateKycSection,
    getCustomers,
    toggleCustomerBlock,
    getDrivers ,
    toggleDriverBlock
} = require('../../controllers/Admin/Admin.Controller.js');
const authMiddleware = require("../../middleware/Auth.token.js");

const {
    getPaymentsOverview,
    getPayments,
    getPaymentDetails,
    getPaymentsStatistics
} = require("../../controllers/Admin/Payments.Controller.js");


const {
    getSettings,
    updateAdminProfile,
    updateNotificationPreferences,
    updateFareRules,
    updateRidePreferences,
    changeAdminPassword
} = require("../../controllers/Admin/Settings.Controller.js");

const {
    getTrips
} = require("../../controllers/Admin/Trips.Controller.js");

router.post("/login",
    [
        body("email")
            .isEmail()
            .withMessage("Valid email required")
            .normalizeEmail(),
        body("password")
            .isString()
            .isLength({ min: 6 })
            .withMessage("Password must be at least 6 characters"),
    ],
    adminLogin
);


// ==========================================
// ADMIN SETTINGS APIs
// ==========================================

router.get("/settings", authMiddleware, getSettings);

router.put("/settings/profile", authMiddleware, updateAdminProfile);

router.put("/settings/notifications", authMiddleware, updateNotificationPreferences);

router.put("/settings/fare-rules", authMiddleware, updateFareRules);

router.put("/settings/ride-preferences", authMiddleware, updateRidePreferences);

router.put("/settings/change-password", authMiddleware, changeAdminPassword);

router.get("/dashboard/kpis", authMiddleware, getDashboardKpis);
router.get("/dashboard/alerts", authMiddleware, getDashboardAlerts);
router.get("/dashboard/charts", authMiddleware, getDashboardCharts);
router.get("/dashboard/live-rides", authMiddleware, getDashboardLiveRides);
router.get("/dashboard/recent-cancellations", authMiddleware, getDashboardRecentCancellations);
router.get("/dashboard/overview", authMiddleware, getDashboardOverview);
router.get("/drivers/kyc-stats", authMiddleware, getKycStats);
router.get("/drivers/kyc-list", authMiddleware, getKycList);
router.get("/drivers/:id/kyc", authMiddleware, getKycDetail);
router.post("/drivers/:id/kyc/approve", authMiddleware, approveKyc);
router.post(
    "/drivers/:id/kyc/reject",
    authMiddleware,
    [
        body("reason")
            .isString()
            .trim()
            .isLength({ min: 5 })
            .withMessage("Rejection reason must be at least 5 characters"),
    ],
    rejectKyc
);
router.get("/drivers/documents-list", authMiddleware, getDocumentsList);
router.get("/drivers/:id/documents", authMiddleware, getDriverDocuments);
router.post("/drivers/:id/documents/:key/status", authMiddleware, updateDocumentStatus);
router.post("/drivers/:id/kyc/section/:section/status", authMiddleware, updateKycSection);
router.get("/customers", authMiddleware, getCustomers);
router.post("/customers/:id/block", authMiddleware, toggleCustomerBlock);
router.get("/drivers", authMiddleware, getDrivers);
router.post("/drivers/:id/block", authMiddleware, toggleDriverBlock);


// ==========================================
// ADMIN PAYMENTS APIs
// ==========================================

router.get("/payments/overview", authMiddleware, getPaymentsOverview);

router.get("/payments/statistics", authMiddleware, getPaymentsStatistics);

router.get("/payments", authMiddleware, getPayments);

router.get("/payments/:id", authMiddleware, getPaymentDetails);

// ==========================================
// ADMIN TRIP MANAGEMENT APIs
// ==========================================

router.get("/trips", authMiddleware, getTrips);


module.exports = router;