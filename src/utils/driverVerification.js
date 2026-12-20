const pool = require("../middleware/db.connection.js");

/**
 * Recompute overall driver KYC status cleanly:
 * - Documents AND Vehicle must BOTH be verified for driver to become APPROVED.
 * - Bank details are OPTIONAL (not compulsory), unless explicitly REJECTED.
 * Updates public.drivers.verification_status to match and returns the computed state.
 */
async function syncDriverOverallVerification(driverId) {
  const [docRes, vehRes, bankRes] = await Promise.all([
    pool.query(
      `SELECT verification_status, rejection_reason
       FROM public.driver_documents
       WHERE driver_id = $1
       LIMIT 1`,
      [driverId]
    ),
    pool.query(
      `SELECT is_verified, rejection_reason
       FROM public.vehicles
       WHERE driver_id = $1
       ORDER BY created_at DESC
       LIMIT 1`,
      [driverId]
    ),
    pool.query(
      `SELECT verification_status, rejection_reason
       FROM public.driver_bank_details
       WHERE driver_id = $1
       LIMIT 1`,
      [driverId]
    ),
  ]);

  const docRow = docRes.rows[0] || null;
  const vehRow = vehRes.rows[0] || null;
  const bankRow = bankRes.rows[0] || null;

  const docsStatus = String(docRow?.verification_status || "PENDING").toUpperCase();
  const docsApproved = docsStatus === "APPROVED" || docsStatus === "VERIFIED";
  const docsRejected = docsStatus === "REJECTED";

  const vehicleVerified = vehRow?.is_verified === true;
  const vehicleRejected = Boolean(vehRow && !vehRow.is_verified && vehRow.rejection_reason);

  const bankStatus = String(bankRow?.verification_status || "").toUpperCase();
  const bankRejected = Boolean(bankRow && bankStatus === "REJECTED");

  let overallStatus = "PENDING";
  if (docsRejected || vehicleRejected || bankRejected) {
    overallStatus = "REJECTED";
  } else if (docsApproved && vehicleVerified) {
    overallStatus = "APPROVED";
  }

  await pool.query(
    `UPDATE public.drivers
     SET verification_status = $1,
         updated_at = CURRENT_TIMESTAMP
     WHERE id = $2`,
    [overallStatus, driverId]
  );

  return {
    overallStatus,
    docsApproved,
    docsRejected,
    vehicleVerified,
    vehicleRejected,
    bankRejected,
  };
}

module.exports = {
  syncDriverOverallVerification,
};
