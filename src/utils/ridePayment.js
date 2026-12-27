const { calculateCommissionFromDb, detectPricingMode } = require("../services/pricing.service.js");

const UNPAID_RIDE_SQL_CONDITION = `(
  (COALESCE(payment_method, '') <> 'Cash' AND UPPER(COALESCE(payment_status, 'PENDING')) <> 'PAID')
  OR (COALESCE(payment_method, '') = 'Cash' AND UPPER(COALESCE(payment_status, 'PENDING')) = 'FAILED')
)`;

/**
 * Find the most recent unpaid completed ride for a customer.
 * Non-Cash rides count whenever payment_status != PAID (PENDING or FAILED).
 * Cash rides count once reported as unpaid/FAILED.
 */
async function findCustomerUnpaidRide(db, userId) {
  const { rows } = await db.query(
    `SELECT id, ride_unique_id, ride_status, payment_status, payment_method,
            payment_failure_reason, payment_failure_note,
            final_amount, pickup_address, drop_address, ride_completed_at
     FROM public.rides
     WHERE user_id = $1
       AND ride_status = 'COMPLETED'
       AND ${UNPAID_RIDE_SQL_CONDITION}
     ORDER BY ride_completed_at DESC NULLS LAST, id DESC
     LIMIT 1`,
    [userId]
  );
  return rows.length > 0 ? rows[0] : null;
}

/**
 * Inspect driver_wallet_transactions for a ride to know how much commission
 * is currently debited net of any prior unpaid-ride commission refunds.
 */
async function getDriverRideCommissionBalance(db, rideId, driverId) {
  try {
    const { rows } = await db.query(
      `SELECT
         COALESCE(SUM(CASE WHEN type IN ('COMMISSION', 'DEBIT') THEN amount ELSE 0 END), 0) AS debited,
         COALESCE(SUM(CASE WHEN type = 'CREDIT' AND description LIKE 'Commission refund for unpaid ride%' THEN amount ELSE 0 END), 0) AS refunded
       FROM public.driver_wallet_transactions
       WHERE ride_id = $1 AND driver_id = $2`,
      [rideId, driverId]
    );
    const debited = Number(rows[0]?.debited || 0);
    const refunded = Number(rows[0]?.refunded || 0);
    return {
      debited,
      refunded,
      netDebited: Math.max(0, Number((debited - refunded).toFixed(2))),
    };
  } catch (err) {
    console.warn("getDriverRideCommissionBalance warning:", err.message);
    return { debited: 0, refunded: 0, netDebited: 0 };
  }
}

/**
 * Atomically update driver wallet balance and insert a ledger entry.
 */
async function applyDriverWalletTransaction(client, { driverId, type, amount, rideId = null, description }) {
  const numericAmount = Math.round(Number(amount || 0) * 100) / 100;
  if (!driverId || !Number.isFinite(numericAmount) || numericAmount <= 0) {
    return null;
  }

  const driverRes = await client.query(
    `SELECT wallet_balance FROM public.drivers WHERE id = $1 FOR UPDATE`,
    [driverId]
  );
  if (driverRes.rows.length === 0) return null;

  const currentBal = Number(driverRes.rows[0].wallet_balance || 0);
  const delta = type === "CREDIT" ? numericAmount : -numericAmount;
  const newBalance = Number((currentBal + delta).toFixed(2));

  await client.query(
    `UPDATE public.drivers SET wallet_balance = $1, updated_at = NOW() WHERE id = $2`,
    [newBalance, driverId]
  );

  await client.query(
    `INSERT INTO public.driver_wallet_transactions
       (driver_id, type, amount, balance_after, ride_id, description, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, NOW())`,
    [driverId, type, numericAmount, newBalance, rideId, description]
  ).catch((txErr) => console.warn("driver_wallet_transactions insert warning:", txErr.message));

  return { newBalance, amount: numericAmount };
}

/**
 * Resolve stored or calculated commission and driver net payout for a ride.
 */
async function resolveRideCommissionAndNet(db, ride) {
  const finalAmount = Number(ride.final_amount || 0);
  let commission = Number(ride.commission_amount || 0);
  let netAmount = Number(ride.net_amount || 0);

  if (commission <= 0 && finalAmount > 0) {
    const mode = detectPricingMode(ride);
    commission = await calculateCommissionFromDb(db, finalAmount, mode);
  }
  if (netAmount <= 0 && finalAmount > 0) {
    netAmount = Math.max(0, Number((finalAmount - commission).toFixed(2)));
  }
  return { finalAmount, commission, netAmount };
}

module.exports = {
  UNPAID_RIDE_SQL_CONDITION,
  findCustomerUnpaidRide,
  getDriverRideCommissionBalance,
  applyDriverWalletTransaction,
  resolveRideCommissionAndNet,
};
