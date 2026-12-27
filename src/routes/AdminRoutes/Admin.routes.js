const express = require('express');
const router = express.Router();
const { body } = require("express-validator");
const {
    adminLogin,
    adminRefreshToken,
    getAdminProfile,
    changeAdminPassword,
    getAuditLogs,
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
    getDrivers,
    toggleDriverBlock,
    getAdminPayments,
    getPaymentDisputes,
    resolveRidePaymentDispute,
    getAdminWallets,
    adjustAdminWallet,
    getAdminRides,
    getAdminRideDetail,
    forceCancelRide,
    getLiveMapData,
    getAdminVehicles,
    verifyAdminVehicle,
    getAdminReports,
    getAdminFareRules,
    updateAdminFareRule,
    getAdminCommissionRules,
    updateAdminCommissionRule,
    getAdminOffers,
    createAdminOffer,
    toggleAdminOffer,
    getAdminSosAlerts,
} = require('../../controllers/Admin/Admin.Controller.js');
const adminAuth = require("../../middleware/AdminAuth.js");
const requireSuperAdmin = adminAuth.requireAdminRole("SUPER_ADMIN");

// Auth
router.post("/login",
    [
        body("email").isEmail().withMessage("Valid email required").normalizeEmail(),
        body("password").isString().isLength({ min: 6 }).withMessage("Password must be at least 6 characters"),
    ],
    adminLogin
);
router.post("/refresh_token", adminRefreshToken);
router.get("/me", adminAuth, getAdminProfile);
router.post("/change-password", adminAuth, changeAdminPassword);
router.get("/audit-logs", adminAuth, requireSuperAdmin, getAuditLogs);

// Dashboard
router.get("/dashboard/kpis", adminAuth, getDashboardKpis);
router.get("/dashboard/alerts", adminAuth, getDashboardAlerts);
router.get("/dashboard/charts", adminAuth, getDashboardCharts);
router.get("/dashboard/live-rides", adminAuth, getDashboardLiveRides);
router.get("/dashboard/recent-cancellations", adminAuth, getDashboardRecentCancellations);
router.get("/dashboard/overview", adminAuth, getDashboardOverview);

// Driver KYC & Documents
router.get("/drivers/kyc-stats", adminAuth, getKycStats);
router.get("/drivers/kyc-list", adminAuth, getKycList);
router.get("/drivers/:id/kyc", adminAuth, getKycDetail);
router.post("/drivers/:id/kyc/approve", adminAuth, approveKyc);
router.post(
    "/drivers/:id/kyc/reject",
    adminAuth,
    [body("reason").isString().trim().isLength({ min: 5 }).withMessage("Rejection reason must be at least 5 characters")],
    rejectKyc
);
router.get("/drivers/documents-list", adminAuth, getDocumentsList);
router.get("/drivers/:id/documents", adminAuth, getDriverDocuments);
router.post("/drivers/:id/documents/:key/status", adminAuth, updateDocumentStatus);
router.post("/drivers/:id/kyc/section/:section/status", adminAuth, updateKycSection);

// Customers & Drivers
router.get("/customers", adminAuth, getCustomers);
router.post("/customers/:id/block", adminAuth, toggleCustomerBlock);
router.get("/drivers", adminAuth, getDrivers);
router.post("/drivers/:id/block", adminAuth, toggleDriverBlock);

// Payments, Disputes & Wallets (SUPER_ADMIN only)
router.get("/payments", adminAuth, requireSuperAdmin, getAdminPayments);
router.get("/payment-disputes", adminAuth, requireSuperAdmin, getPaymentDisputes);
router.post("/rides/:id/resolve-payment", adminAuth, requireSuperAdmin, resolveRidePaymentDispute);
router.get("/wallets", adminAuth, requireSuperAdmin, getAdminWallets);
router.post("/wallets/adjust", adminAuth, requireSuperAdmin, adjustAdminWallet);

// Rides, Live Map & SOS
router.get("/rides", adminAuth, getAdminRides);
router.get("/rides/:id", adminAuth, getAdminRideDetail);
router.post("/rides/:id/cancel", adminAuth, forceCancelRide);
router.get("/live-map", adminAuth, getLiveMapData);
router.get("/sos-alerts", adminAuth, getAdminSosAlerts);

// Vehicles
router.get("/vehicles", adminAuth, getAdminVehicles);
router.post("/vehicles/:id/verify", adminAuth, verifyAdminVehicle);

// Revenue & Reports (SUPER_ADMIN only)
router.get("/reports", adminAuth, requireSuperAdmin, getAdminReports);

// Fare Rules, Commission Rules & Offers (SUPER_ADMIN only)
router.get("/fare-rules", adminAuth, requireSuperAdmin, getAdminFareRules);
router.put("/fare-rules/:id", adminAuth, requireSuperAdmin, updateAdminFareRule);
router.get("/commission-rules", adminAuth, requireSuperAdmin, getAdminCommissionRules);
router.put("/commission-rules/:id", adminAuth, requireSuperAdmin, updateAdminCommissionRule);
router.get("/offers", adminAuth, requireSuperAdmin, getAdminOffers);
router.post("/offers", adminAuth, requireSuperAdmin, createAdminOffer);
router.post("/offers/:id/toggle", adminAuth, requireSuperAdmin, toggleAdminOffer);

module.exports = router;
