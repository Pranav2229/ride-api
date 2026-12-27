const pool = require("../../middleware/db.connection.js");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { emitRideCancelled, emitDriverKycUpdate, emitRidePaid, emitPaymentCompleted } = require("../../sockets/RideSocket/ride.socket.js");
const { syncDriverOverallVerification } = require("../../utils/driverVerification.js");
const {
  getDriverRideCommissionBalance,
  applyDriverWalletTransaction,
  resolveRideCommissionAndNet,
} = require("../../utils/ridePayment.js");

const BASE_URL = (process.env.API_BASE_URL || "").replace(/\/+$/, "");

const toPublicUrl = (val) => {
  if (!val) return null;
  if (/^https?:\/\//i.test(val)) return val;
  if (!BASE_URL) return val;
  return `${BASE_URL}${val.startsWith("/") ? "" : "/"}${val}`;
};

const writeAuditLog = async (adminId, action, targetType = null, targetId = null, details = {}) => {
  try {
    await pool.query(
      `INSERT INTO public.admin_audit_log (admin_id, action, target_type, target_id, details)
       VALUES ($1, $2, $3, $4, $5)`,
      [adminId, action, targetType, targetId, JSON.stringify(details)]
    );
  } catch (err) {
    console.warn("Audit log write skipped:", err.message);
  }
};

// =====================================================
// AUTH: REFRESH TOKEN, PROFILE, CHANGE PASSWORD, AUDIT LOGS
// =====================================================
const adminRefreshToken = async (req, res) => {
  try {
    const { refreshToken } = req.body;
    if (!refreshToken) {
      return res.status(401).json({ success: false, message: "Refresh token required" });
    }

    const decoded = jwt.verify(refreshToken, process.env.JWT_REFRESH_SECRET);
    if (!decoded?.adminId) {
      return res.status(401).json({ success: false, message: "Invalid admin refresh token" });
    }

    const { rows } = await pool.query(
      `SELECT id, full_name, email, phone, role, is_active, last_login_at
       FROM public.admins WHERE id = $1 LIMIT 1`,
      [decoded.adminId]
    );

    if (rows.length === 0 || !rows[0].is_active) {
      return res.status(401).json({ success: false, message: "Admin account not found or inactive" });
    }

    const admin = rows[0];
    const accessToken = jwt.sign(
      { adminId: admin.id, email: admin.email, role: admin.role },
      process.env.JWT_ACCESS_SECRET,
      { expiresIn: "12h" }
    );

    return res.status(200).json({
      success: true,
      data: { accessToken, admin },
    });
  } catch (err) {
    return res.status(401).json({ success: false, message: "Invalid or expired refresh token" });
  }
};

const getAdminProfile = async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, full_name, email, phone, role, is_active, last_login_at, created_at
       FROM public.admins WHERE id = $1 LIMIT 1`,
      [req.user.adminId]
    );
    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: "Admin not found" });
    }
    return res.status(200).json({ success: true, data: rows[0] });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

const changeAdminPassword = async (req, res) => {
  try {
    const adminId = req.user.adminId;
    const { currentPassword, newPassword } = req.body;

    if (!currentPassword || !newPassword || String(newPassword).length < 8) {
      return res.status(400).json({
        success: false,
        message: "Current password and new password (min 8 chars) are required",
      });
    }

    const { rows } = await pool.query(
      `SELECT id, password FROM public.admins WHERE id = $1 LIMIT 1`,
      [adminId]
    );
    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: "Admin not found" });
    }

    const match = await bcrypt.compare(String(currentPassword), rows[0].password);
    if (!match) {
      return res.status(400).json({ success: false, message: "Current password is incorrect" });
    }

    const hashed = await bcrypt.hash(String(newPassword), 10);
    await pool.query(
      `UPDATE public.admins SET password = $1, updated_at = NOW() WHERE id = $2`,
      [hashed, adminId]
    );

    await writeAuditLog(adminId, "ADMIN_PASSWORD_CHANGED", "ADMIN", adminId, {});
    return res.status(200).json({ success: true, message: "Password updated successfully" });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

const getAuditLogs = async (req, res) => {
  try {
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
    const { rows } = await pool.query(
      `SELECT l.id, l.admin_id, a.full_name AS admin_name, a.email AS admin_email,
              l.action, l.target_type, l.target_id, l.details, l.created_at
       FROM public.admin_audit_log l
       LEFT JOIN public.admins a ON a.id = l.admin_id
       ORDER BY l.created_at DESC
       LIMIT $1`,
      [limit]
    );
    return res.status(200).json({ success: true, data: rows });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

// =====================================================
// PAYMENTS & DISPUTES
// =====================================================
const getAdminPayments = async (req, res) => {
  try {
    const status = String(req.query.status || "ALL").toUpperCase();
    const method = String(req.query.method || "ALL").toUpperCase();
    const search = String(req.query.search || "").trim().toLowerCase();
    const from = req.query.from || null;
    const to = req.query.to || null;
    const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 500);
    const offset = Math.max(Number(req.query.offset) || 0, 0);

    const conditions = [];
    const params = [];

    if (status !== "ALL") {
      params.push(status);
      conditions.push(`UPPER(p.payment_status) = $${params.length}`);
    }
    if (method !== "ALL") {
      params.push(method);
      conditions.push(`UPPER(COALESCE(p.payment_method, r.payment_method, '')) = $${params.length}`);
    }
    if (from) {
      params.push(from);
      conditions.push(`p.created_at::date >= $${params.length}::date`);
    }
    if (to) {
      params.push(to);
      conditions.push(`p.created_at::date <= $${params.length}::date`);
    }
    if (search) {
      params.push(`%${search}%`);
      const idx = params.length;
      conditions.push(`(
        LOWER(COALESCE(p.transaction_id, '')) LIKE $${idx}
        OR LOWER(COALESCE(p.gateway_order_id, '')) LIKE $${idx}
        OR LOWER(COALESCE(r.ride_unique_id, '')) LIKE $${idx}
        OR LOWER(COALESCE(u.full_name, '')) LIKE $${idx}
        OR LOWER(COALESCE(u.phone, '')) LIKE $${idx}
        OR LOWER(COALESCE(d.full_name, '')) LIKE $${idx}
        OR CAST(p.ride_id AS TEXT) LIKE $${idx}
      )`);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

    const dataParams = [...params, limit, offset];
    const [rowsRes, statsRes] = await Promise.all([
      pool.query(
        `SELECT p.id, p.ride_id, p.user_id, COALESCE(p.driver_id, r.driver_id) AS driver_id,
                p.amount, p.currency, p.payment_gateway,
                COALESCE(p.payment_method, r.payment_method) AS payment_method,
                p.payment_status, p.transaction_id, p.gateway_order_id, p.gateway_payment_id,
                p.failure_reason, p.failure_note, p.refund_id, p.refund_amount, p.refund_status,
                p.paid_at, p.created_at,
                r.ride_unique_id, r.ride_status, r.commission_amount, r.net_amount,
                u.full_name AS customer_name, u.phone AS customer_phone,
                d.full_name AS driver_name, d.phone AS driver_phone
         FROM public.payments p
         LEFT JOIN public.rides r ON r.id = p.ride_id
         LEFT JOIN public.users u ON u.id = p.user_id
         LEFT JOIN public.drivers d ON d.id = COALESCE(p.driver_id, r.driver_id)
         ${where}
         ORDER BY p.created_at DESC
         LIMIT $${dataParams.length - 1} OFFSET $${dataParams.length}`,
        dataParams
      ),
      pool.query(
        `SELECT
           COUNT(*)::int AS total_count,
           COALESCE(SUM(CASE WHEN UPPER(payment_status) = 'CAPTURED' THEN amount ELSE 0 END), 0)::numeric(12,2) AS captured_total,
           COALESCE(SUM(CASE WHEN UPPER(payment_status) = 'PENDING' THEN amount ELSE 0 END), 0)::numeric(12,2) AS pending_total,
           COALESCE(SUM(CASE WHEN UPPER(payment_status) = 'FAILED' THEN amount ELSE 0 END), 0)::numeric(12,2) AS failed_total,
           COALESCE(SUM(COALESCE(refund_amount, 0)), 0)::numeric(12,2) AS refunded_total,
           COUNT(*) FILTER (WHERE UPPER(payment_status) = 'CAPTURED')::int AS captured_count,
           COUNT(*) FILTER (WHERE UPPER(payment_status) = 'PENDING')::int AS pending_count,
           COUNT(*) FILTER (WHERE UPPER(payment_status) = 'FAILED')::int AS failed_count
         FROM public.payments`
      ),
    ]);

    return res.status(200).json({
      success: true,
      data: {
        payments: rowsRes.rows,
        summary: statsRes.rows[0],
      },
    });
  } catch (err) {
    console.error("getAdminPayments error:", err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

const getPaymentDisputes = async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT r.id AS ride_id, r.ride_unique_id, r.final_amount, r.commission_amount, r.net_amount,
              r.payment_method, r.payment_status, r.payment_failure_reason, r.payment_failure_note,
              r.ride_completed_at, r.updated_at,
              u.id AS user_id, u.full_name AS customer_name, u.phone AS customer_phone,
              u.is_blocked AS customer_blocked, COALESCE(u.wallet_balance, 0)::numeric(12,2) AS customer_wallet_balance,
              d.id AS driver_id, d.full_name AS driver_name, d.phone AS driver_phone
       FROM public.rides r
       LEFT JOIN public.users u ON u.id = r.user_id
       LEFT JOIN public.drivers d ON d.id = r.driver_id
       WHERE r.ride_status = 'COMPLETED'
         AND UPPER(COALESCE(r.payment_status, '')) <> 'PAID'
         AND (UPPER(COALESCE(r.payment_status, '')) = 'FAILED'
              OR r.payment_failure_reason IS NOT NULL
              OR UPPER(COALESCE(r.payment_status, '')) = 'PENDING')
       ORDER BY r.updated_at DESC
       LIMIT 100`
    );
    return res.status(200).json({ success: true, data: rows });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

const resolveRidePaymentDispute = async (req, res) => {
  try {
    const rideId = Number(req.params.id);
    const adminId = req.user.adminId;
    const { resolution_note, payment_method } = req.body;
    const adjustWallets = req.body.adjust_wallets !== false;

    if (!Number.isInteger(rideId) || rideId <= 0) {
      return res.status(400).json({ success: false, message: "Invalid ride ID" });
    }

    const client = await pool.connect();
    let settledRide = null;
    let settledMethod = "Cash";
    try {
      await client.query("BEGIN");
      const { rows } = await client.query(
        `SELECT id, ride_unique_id, user_id, driver_id, final_amount, commission_amount, net_amount,
                payment_method, payment_status, pickup_address, drop_address,
                pickup_latitude, pickup_longitude, drop_latitude, drop_longitude, distance, estimated_time
         FROM public.rides WHERE id = $1 FOR UPDATE`,
        [rideId]
      );
      if (rows.length === 0) {
        await client.query("ROLLBACK");
        return res.status(404).json({ success: false, message: "Ride not found" });
      }
      const ride = rows[0];
      if (String(ride.payment_status || "").toUpperCase() === "PAID") {
        await client.query("ROLLBACK");
        return res.status(400).json({ success: false, message: "This ride is already marked as PAID" });
      }

      const method = payment_method || ride.payment_method || "Cash";
      settledMethod = method;
      const isCashMethod = String(method).toLowerCase() === "cash";
      const isWalletMethod = String(method).toLowerCase() === "wallet";

      if (adjustWallets) {
        const { finalAmount, commission, netAmount } = await resolveRideCommissionAndNet(client, ride);

        if (isWalletMethod && ride.user_id && finalAmount > 0) {
          const userRes = await client.query(
            `SELECT wallet_balance FROM public.users WHERE id = $1 FOR UPDATE`,
            [ride.user_id]
          );
          if (userRes.rows.length > 0) {
            const custBal = Number(userRes.rows[0].wallet_balance || 0);
            if (custBal < finalAmount) {
              await client.query("ROLLBACK");
              return res.status(400).json({
                success: false,
                message: `Customer wallet balance (₹${custBal.toFixed(2)}) is less than ₹${finalAmount.toFixed(2)}. Select another settlement method or uncheck automatic wallet adjustment.`,
              });
            }
            const newCustBal = Number((custBal - finalAmount).toFixed(2));
            await client.query(
              `UPDATE public.users SET wallet_balance = $1 WHERE id = $2`,
              [newCustBal, ride.user_id]
            );
            await client.query(
              `INSERT INTO public.wallet_transactions (user_id, type, amount, description, created_at)
               VALUES ($1, 'DEBIT', $2, $3, CURRENT_TIMESTAMP)`,
              [ride.user_id, finalAmount, `Admin settled unpaid ride #${ride.id}`]
            );
          }
        }

        if (ride.driver_id && finalAmount > 0) {
          const { netDebited } = await getDriverRideCommissionBalance(client, rideId, ride.driver_id);

          if (isCashMethod) {
            // Driver received cash directly -> ensure commission is debited once
            if (netDebited <= 0 && commission > 0) {
              await applyDriverWalletTransaction(client, {
                driverId: ride.driver_id,
                type: "COMMISSION",
                amount: commission,
                rideId,
                description: `Admin settled cash ride #${rideId} commission`,
              });
            }
          } else {
            // Platform collected via UPI / Wallet / Admin -> ensure driver receives net earnings
            const existingCredit = await client.query(
              `SELECT id FROM public.driver_wallet_transactions
               WHERE ride_id = $1 AND driver_id = $2 AND type = 'CREDIT'
                 AND description NOT LIKE 'Commission refund for unpaid ride%'
               LIMIT 1`,
              [rideId, ride.driver_id]
            ).catch(() => ({ rows: [] }));

            const creditToGive = Math.round((netAmount + netDebited) * 100) / 100;
            if (existingCredit.rows.length === 0 && creditToGive > 0) {
              await applyDriverWalletTransaction(client, {
                driverId: ride.driver_id,
                type: "CREDIT",
                amount: creditToGive,
                rideId,
                description: `Admin settled ride #${rideId} payout (${method})`,
              });
            }
          }
        }
      }

      await client.query(
        `UPDATE public.rides
         SET payment_status = 'PAID',
             payment_method = $1,
             payment_failure_reason = NULL,
             payment_failure_note = COALESCE($2, payment_failure_note),
             updated_at = NOW()
         WHERE id = $3`,
        [method, resolution_note ? `Admin settled: ${resolution_note}` : null, rideId]
      );

      await client.query(
        `INSERT INTO public.payments
           (ride_id, user_id, driver_id, amount, currency, payment_gateway, payment_method, payment_status, paid_at, updated_at)
         VALUES ($1, $2, $3, $4, 'INR', 'ADMIN_MANUAL', $5, 'CAPTURED', NOW(), NOW())`,
        [ride.id, ride.user_id, ride.driver_id, ride.final_amount, method]
      );

      settledRide = ride;
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }

    if (settledRide) {
      try {
        emitPaymentCompleted(
          settledRide.user_id,
          settledRide.driver_id,
          settledRide.id,
          Number(settledRide.final_amount || 0),
          settledMethod
        );
        if (settledRide.user_id) {
          emitRidePaid(settledRide.user_id, {
            ride_id: settledRide.id,
            payment_status: "PAID",
            final_amount: settledRide.final_amount,
          }, "USER");
        }
        if (settledRide.driver_id) {
          emitRidePaid(settledRide.driver_id, {
            ride_id: settledRide.id,
            payment_status: "PAID",
            final_amount: settledRide.final_amount,
          }, "DRIVER");
        }
      } catch (emitErr) {
        console.warn("Dispute settle socket warning:", emitErr.message);
      }
    }

    await writeAuditLog(adminId, "RESOLVE_PAYMENT_DISPUTE", "RIDE", rideId, {
      resolution_note,
      payment_method: settledMethod,
      adjust_wallets: adjustWallets,
    });

    return res.status(200).json({ success: true, message: "Payment dispute marked as PAID" });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

// =====================================================
// WALLETS & TRANSACTIONS (CUSTOMERS & DRIVERS)
// =====================================================
const getAdminWallets = async (req, res) => {
  try {
    const search = String(req.query.search || "").trim().toLowerCase();
    const searchClause = search ? `%${search}%` : null;

    const [customerWallets, driverWallets, customerTx, driverTx] = await Promise.all([
      pool.query(
        `SELECT id, full_name, phone, email, COALESCE(wallet_balance, 0)::numeric(12,2) AS wallet_balance, is_blocked
         FROM public.users
         ${searchClause ? "WHERE LOWER(full_name) LIKE $1 OR LOWER(phone) LIKE $1 OR LOWER(email) LIKE $1 OR CAST(id AS TEXT) LIKE $1" : ""}
         ORDER BY wallet_balance DESC, id DESC
         LIMIT 200`,
        searchClause ? [searchClause] : []
      ),
      pool.query(
        `SELECT id, full_name, phone, email, COALESCE(wallet_balance, 0)::numeric(12,2) AS wallet_balance,
                COALESCE(commission_rate, 15)::numeric(5,2) AS commission_rate, is_online, is_blocked, verification_status
         FROM public.drivers
         ${searchClause ? "WHERE LOWER(full_name) LIKE $1 OR LOWER(phone) LIKE $1 OR LOWER(email) LIKE $1 OR CAST(id AS TEXT) LIKE $1" : ""}
         ORDER BY wallet_balance ASC, id DESC
         LIMIT 200`,
        searchClause ? [searchClause] : []
      ),
      pool.query(
        `SELECT wt.id, wt.user_id, u.full_name, u.phone, wt.type, wt.amount, wt.description, wt.created_at
         FROM public.wallet_transactions wt
         LEFT JOIN public.users u ON u.id = wt.user_id
         ORDER BY wt.created_at DESC
         LIMIT 100`
      ),
      pool.query(
        `SELECT dwt.id, dwt.driver_id, d.full_name, d.phone, dwt.type, dwt.amount, dwt.balance_after,
                dwt.ride_id, dwt.description, dwt.created_at
         FROM public.driver_wallet_transactions dwt
         LEFT JOIN public.drivers d ON d.id = dwt.driver_id
         ORDER BY dwt.created_at DESC
         LIMIT 100`
      ),
    ]);

    const totalCustomerBalance = customerWallets.rows.reduce((s, r) => s + Number(r.wallet_balance || 0), 0);
    const totalDriverBalance = driverWallets.rows.reduce((s, r) => s + Number(r.wallet_balance || 0), 0);
    const negativeDriversCount = driverWallets.rows.filter((r) => Number(r.wallet_balance) < 0).length;

    return res.status(200).json({
      success: true,
      data: {
        summary: {
          total_customer_balance: Number(totalCustomerBalance.toFixed(2)),
          total_driver_balance: Number(totalDriverBalance.toFixed(2)),
          negative_drivers_count: negativeDriversCount,
        },
        customers: customerWallets.rows,
        drivers: driverWallets.rows,
        customer_transactions: customerTx.rows,
        driver_transactions: driverTx.rows,
      },
    });
  } catch (err) {
    console.error("getAdminWallets error:", err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

const adjustAdminWallet = async (req, res) => {
  try {
    const adminId = req.user.adminId;
    const targetType = String(req.body.target_type || "").toUpperCase(); // CUSTOMER | DRIVER
    const targetId = Number(req.body.target_id);
    const txType = String(req.body.type || "").toUpperCase(); // CREDIT | DEBIT
    const amount = Number(req.body.amount);
    const description = String(req.body.description || "Admin manual adjustment").trim();

    if (!["CUSTOMER", "DRIVER"].includes(targetType)) {
      return res.status(400).json({ success: false, message: "target_type must be CUSTOMER or DRIVER" });
    }
    if (!Number.isInteger(targetId) || targetId <= 0) {
      return res.status(400).json({ success: false, message: "Invalid target_id" });
    }
    if (!["CREDIT", "DEBIT"].includes(txType)) {
      return res.status(400).json({ success: false, message: "type must be CREDIT or DEBIT" });
    }
    if (!Number.isFinite(amount) || amount <= 0 || amount > 100000) {
      return res.status(400).json({ success: false, message: "Amount must be between 1 and 100000" });
    }

    const client = await pool.connect();
    let newBalance = 0;
    try {
      await client.query("BEGIN");

      if (targetType === "CUSTOMER") {
        const { rows } = await client.query(
          `SELECT wallet_balance FROM public.users WHERE id = $1 FOR UPDATE`,
          [targetId]
        );
        if (rows.length === 0) {
          await client.query("ROLLBACK");
          return res.status(404).json({ success: false, message: "Customer not found" });
        }
        const curr = Number(rows[0].wallet_balance || 0);
        if (txType === "DEBIT" && curr < amount) {
          await client.query("ROLLBACK");
          return res.status(400).json({
            success: false,
            message: `Insufficient customer balance (₹${curr.toFixed(2)})`,
          });
        }
        newBalance = txType === "CREDIT" ? curr + amount : curr - amount;
        await client.query(
          `UPDATE public.users SET wallet_balance = $1, updated_at = NOW() WHERE id = $2`,
          [newBalance, targetId]
        );
        await client.query(
          `INSERT INTO public.wallet_transactions (user_id, type, amount, description, created_at)
           VALUES ($1, $2, $3, $4, NOW())`,
          [targetId, txType, amount, `Admin: ${description}`]
        );
      } else {
        const { rows } = await client.query(
          `SELECT wallet_balance FROM public.drivers WHERE id = $1 FOR UPDATE`,
          [targetId]
        );
        if (rows.length === 0) {
          await client.query("ROLLBACK");
          return res.status(404).json({ success: false, message: "Driver not found" });
        }
        const curr = Number(rows[0].wallet_balance || 0);
        newBalance = txType === "CREDIT" ? curr + amount : curr - amount;
        await client.query(
          `UPDATE public.drivers SET wallet_balance = $1, updated_at = NOW() WHERE id = $2`,
          [newBalance, targetId]
        );
        await client.query(
          `INSERT INTO public.driver_wallet_transactions
             (driver_id, type, amount, balance_after, description, created_at)
           VALUES ($1, $2, $3, $4, $5, NOW())`,
          [targetId, txType, amount, newBalance, `Admin: ${description}`]
        );
      }

      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }

    await writeAuditLog(adminId, `WALLET_${txType}`, targetType, targetId, {
      amount,
      newBalance,
      description,
    });

    return res.status(200).json({
      success: true,
      message: `${targetType} wallet ${txType.toLowerCase()}ed ₹${amount}`,
      data: { new_balance: Number(newBalance.toFixed(2)) },
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

// =====================================================
// RIDES, TRIP MANAGEMENT, LIVE MAP & FORCE CANCEL
// =====================================================
const getAdminRides = async (req, res) => {
  try {
    const status = String(req.query.status || "ALL").toUpperCase();
    const paymentMethod = String(req.query.payment_method || "ALL").toUpperCase();
    const paymentStatus = String(req.query.payment_status || "ALL").toUpperCase();
    const search = String(req.query.search || "").trim().toLowerCase();
    const from = req.query.from || null;
    const to = req.query.to || null;
    const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 500);
    const offset = Math.max(Number(req.query.offset) || 0, 0);

    const conditions = [];
    const params = [];

    if (status === "LIVE") {
      conditions.push(`r.ride_status IN ('SEARCHING', 'DRIVER_ASSIGNED', 'ARRIVED', 'STARTED')`);
    } else if (status !== "ALL") {
      params.push(status);
      conditions.push(`UPPER(r.ride_status) = $${params.length}`);
    }
    if (paymentMethod !== "ALL") {
      params.push(paymentMethod);
      conditions.push(`UPPER(COALESCE(r.payment_method, '')) = $${params.length}`);
    }
    if (paymentStatus !== "ALL") {
      params.push(paymentStatus);
      conditions.push(`UPPER(COALESCE(r.payment_status, '')) = $${params.length}`);
    }
    if (from) {
      params.push(from);
      conditions.push(`r.created_at::date >= $${params.length}::date`);
    }
    if (to) {
      params.push(to);
      conditions.push(`r.created_at::date <= $${params.length}::date`);
    }
    if (search) {
      params.push(`%${search}%`);
      const idx = params.length;
      conditions.push(`(
        LOWER(COALESCE(r.ride_unique_id, '')) LIKE $${idx}
        OR LOWER(COALESCE(r.pickup_address, '')) LIKE $${idx}
        OR LOWER(COALESCE(r.drop_address, '')) LIKE $${idx}
        OR LOWER(COALESCE(u.full_name, '')) LIKE $${idx}
        OR LOWER(COALESCE(u.phone, '')) LIKE $${idx}
        OR LOWER(COALESCE(d.full_name, '')) LIKE $${idx}
        OR LOWER(COALESCE(d.phone, '')) LIKE $${idx}
        OR CAST(r.id AS TEXT) LIKE $${idx}
      )`);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const dataParams = [...params, limit, offset];

    const [rowsRes, summaryRes] = await Promise.all([
      pool.query(
        `SELECT r.id, r.ride_unique_id, r.user_id, r.driver_id, r.vehicle_id,
                r.pickup_address, r.pickup_latitude, r.pickup_longitude,
                r.drop_address, r.drop_latitude, r.drop_longitude,
                r.distance, r.estimated_time, r.actual_time, r.ride_status,
                r.fare_amount, r.discount_amount, r.tax_amount, r.final_amount,
                r.commission_amount, r.net_amount,
                r.payment_method, r.payment_status, r.payment_failure_reason,
                r.cancelled_by, r.cancel_reason, r.cancelled_at,
                r.ride_started_at, r.ride_completed_at, r.created_at,
                u.full_name AS customer_name, u.phone AS customer_phone,
                d.full_name AS driver_name, d.phone AS driver_phone,
                v.vehicle_type, v.vehicle_number, v.vehicle_model
         FROM public.rides r
         LEFT JOIN public.users u ON u.id = r.user_id
         LEFT JOIN public.drivers d ON d.id = r.driver_id
         LEFT JOIN public.vehicles v ON v.id = r.vehicle_id
         ${where}
         ORDER BY r.created_at DESC
         LIMIT $${dataParams.length - 1} OFFSET $${dataParams.length}`,
        dataParams
      ),
      pool.query(
        `SELECT
           COUNT(*)::int AS total,
           COUNT(*) FILTER (WHERE ride_status = 'SEARCHING')::int AS searching,
           COUNT(*) FILTER (WHERE ride_status IN ('DRIVER_ASSIGNED','ARRIVED','STARTED'))::int AS ongoing,
           COUNT(*) FILTER (WHERE ride_status = 'COMPLETED')::int AS completed,
           COUNT(*) FILTER (WHERE ride_status = 'CANCELLED')::int AS cancelled,
           COALESCE(SUM(CASE WHEN ride_status = 'COMPLETED' AND UPPER(COALESCE(payment_status, '')) = 'PAID' THEN final_amount ELSE 0 END), 0)::numeric(12,2) AS completed_revenue
         FROM public.rides`
      ),
    ]);

    return res.status(200).json({
      success: true,
      data: {
        rides: rowsRes.rows,
        summary: summaryRes.rows[0],
      },
    });
  } catch (err) {
    console.error("getAdminRides error:", err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

const getAdminRideDetail = async (req, res) => {
  try {
    const rideId = Number(req.params.id);
    if (!Number.isInteger(rideId) || rideId <= 0) {
      return res.status(400).json({ success: false, message: "Invalid ride ID" });
    }

    const [rideRes, msgsRes, paymentsRes, reviewRes] = await Promise.all([
      pool.query(
        `SELECT r.*,
                u.full_name AS customer_name, u.phone AS customer_phone, u.email AS customer_email,
                d.full_name AS driver_name, d.phone AS driver_phone, d.email AS driver_email,
                v.vehicle_type, v.vehicle_number, v.vehicle_model, v.vehicle_color
         FROM public.rides r
         LEFT JOIN public.users u ON u.id = r.user_id
         LEFT JOIN public.drivers d ON d.id = r.driver_id
         LEFT JOIN public.vehicles v ON v.id = r.vehicle_id
         WHERE r.id = $1 LIMIT 1`,
        [rideId]
      ),
      pool.query(
        `SELECT id, sender_type, sender_id, message, created_at
         FROM public.ride_messages WHERE ride_id = $1 ORDER BY id ASC`,
        [rideId]
      ),
      pool.query(
        `SELECT * FROM public.payments WHERE ride_id = $1 ORDER BY created_at DESC`,
        [rideId]
      ),
      pool.query(
        `SELECT * FROM public.reviews WHERE ride_id = $1 LIMIT 1`,
        [rideId]
      ),
    ]);

    if (rideRes.rows.length === 0) {
      return res.status(404).json({ success: false, message: "Ride not found" });
    }

    return res.status(200).json({
      success: true,
      data: {
        ride: rideRes.rows[0],
        messages: msgsRes.rows,
        payments: paymentsRes.rows,
        review: reviewRes.rows[0] || null,
      },
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

const forceCancelRide = async (req, res) => {
  try {
    const rideId = Number(req.params.id);
    const adminId = req.user.adminId;
    const reason = String(req.body.reason || "Cancelled by Admin").trim();

    if (!Number.isInteger(rideId) || rideId <= 0) {
      return res.status(400).json({ success: false, message: "Invalid ride ID" });
    }

    const client = await pool.connect();
    let ride = null;
    try {
      await client.query("BEGIN");
      const { rows } = await client.query(
        `SELECT id, user_id, driver_id, ride_status FROM public.rides WHERE id = $1 FOR UPDATE`,
        [rideId]
      );
      if (rows.length === 0) {
        await client.query("ROLLBACK");
        return res.status(404).json({ success: false, message: "Ride not found" });
      }
      ride = rows[0];
      if (["COMPLETED", "CANCELLED"].includes(ride.ride_status)) {
        await client.query("ROLLBACK");
        return res.status(400).json({ success: false, message: `Ride is already ${ride.ride_status}` });
      }

      await client.query(
        `UPDATE public.rides
         SET ride_status = 'CANCELLED',
             cancelled_by = 'ADMIN',
             cancel_reason = $1,
             cancelled_at = NOW(),
             updated_at = NOW()
         WHERE id = $2`,
        [reason, rideId]
      );

      if (ride.driver_id) {
        await client.query(
          `UPDATE public.drivers SET is_available = true, updated_at = NOW() WHERE id = $1`,
          [ride.driver_id]
        );
      }

      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }

    const cancelPayload = {
      ride_id: rideId,
      rideId,
      cancelled_by: "ADMIN",
      reason,
      cancelled_at: new Date().toISOString(),
    };
    try {
      if (ride.user_id) emitRideCancelled(ride.user_id, cancelPayload, "USER");
      if (ride.driver_id) emitRideCancelled(ride.driver_id, cancelPayload, "DRIVER");
    } catch (e) {
      console.warn("Admin forceCancel socket warning:", e.message);
    }

    await writeAuditLog(adminId, "FORCE_CANCEL_RIDE", "RIDE", rideId, { reason });
    return res.status(200).json({ success: true, message: "Ride cancelled by admin" });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

const getLiveMapData = async (req, res) => {
  try {
    const [driversRes, activeRidesRes] = await Promise.all([
      pool.query(
        `SELECT d.id, d.full_name, d.phone, d.is_online, d.is_available,
                d.current_latitude, d.current_longitude, d.last_location_updated_at,
                v.vehicle_type, v.vehicle_number
         FROM public.drivers d
         LEFT JOIN public.vehicles v ON v.driver_id = d.id
         WHERE d.is_online = true`
      ),
      pool.query(
        `SELECT r.id, r.ride_unique_id, r.ride_status, r.pickup_address, r.pickup_latitude, r.pickup_longitude,
                r.drop_address, r.drop_latitude, r.drop_longitude, r.final_amount, r.created_at,
                u.full_name AS customer_name, u.phone AS customer_phone,
                d.full_name AS driver_name, d.phone AS driver_phone,
                d.current_latitude AS driver_lat, d.current_longitude AS driver_lng,
                v.vehicle_type, v.vehicle_number
         FROM public.rides r
         LEFT JOIN public.users u ON u.id = r.user_id
         LEFT JOIN public.drivers d ON d.id = r.driver_id
         LEFT JOIN public.vehicles v ON v.id = r.vehicle_id
         WHERE r.ride_status IN ('SEARCHING', 'DRIVER_ASSIGNED', 'ARRIVED', 'STARTED')
         ORDER BY r.created_at DESC`
      ),
    ]);

    return res.status(200).json({
      success: true,
      data: {
        online_drivers: driversRes.rows,
        active_rides: activeRidesRes.rows,
      },
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

// =====================================================
// VEHICLES FLEET
// =====================================================
const getAdminVehicles = async (req, res) => {
  try {
    const search = String(req.query.search || "").trim().toLowerCase();
    const type = String(req.query.type || "ALL").toUpperCase();
    const status = String(req.query.status || "ALL").toUpperCase();

    const conditions = [];
    const params = [];

    if (type !== "ALL") {
      params.push(type);
      conditions.push(`UPPER(v.vehicle_type) = $${params.length}`);
    }
    if (status === "VERIFIED") {
      conditions.push(`v.is_verified = true`);
    } else if (status === "REJECTED") {
      conditions.push(`v.is_verified = false AND v.rejection_reason IS NOT NULL`);
    } else if (status === "PENDING") {
      conditions.push(`v.is_verified = false AND v.rejection_reason IS NULL`);
    }
    if (search) {
      params.push(`%${search}%`);
      const idx = params.length;
      conditions.push(`(
        LOWER(COALESCE(v.vehicle_number, '')) LIKE $${idx}
        OR LOWER(COALESCE(v.vehicle_model, '')) LIKE $${idx}
        OR LOWER(COALESCE(v.vehicle_brand, '')) LIKE $${idx}
        OR LOWER(COALESCE(d.full_name, '')) LIKE $${idx}
        OR LOWER(COALESCE(d.phone, '')) LIKE $${idx}
      )`);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const { rows } = await pool.query(
      `SELECT v.*, d.full_name AS driver_name, d.phone AS driver_phone, d.verification_status AS driver_kyc_status
       FROM public.vehicles v
       LEFT JOIN public.drivers d ON d.id = v.driver_id
       ${where}
       ORDER BY v.created_at DESC`,
      params
    );

    const formatted = rows.map((v) => ({
      ...v,
      vehicle_image: toPublicUrl(v.vehicle_image),
      rc_book_image: toPublicUrl(v.rc_book_image),
      insurance_image: toPublicUrl(v.insurance_image),
      pollution_certificate: toPublicUrl(v.pollution_certificate),
    }));

    return res.status(200).json({ success: true, data: formatted });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

const verifyAdminVehicle = async (req, res) => {
  try {
    const vehicleId = Number(req.params.id);
    const adminId = req.user.adminId;
    const status = String(req.body.status || "").toUpperCase();
    const reason = req.body.reason ? String(req.body.reason).trim() : null;

    if (!["VERIFIED", "REJECTED"].includes(status)) {
      return res.status(400).json({ success: false, message: "Status must be VERIFIED or REJECTED" });
    }
    if (status === "REJECTED" && (!reason || reason.length < 5)) {
      return res.status(400).json({ success: false, message: "Rejection reason min 5 chars required" });
    }

    const { rows } = await pool.query(
      `UPDATE public.vehicles
       SET is_verified = $1,
           rejection_reason = $2
       WHERE id = $3
       RETURNING *`,
      [status === "VERIFIED", status === "REJECTED" ? reason : null, vehicleId]
    );
    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: "Vehicle not found" });
    }

    const synced = await syncDriverOverallVerification(rows[0].driver_id);

    try {
      emitDriverKycUpdate(rows[0].driver_id, synced.overallStatus, reason);
    } catch {}

    await writeAuditLog(adminId, `VEHICLE_${status}`, "VEHICLE", vehicleId, {
      driver_id: rows[0].driver_id,
      overall_status: synced.overallStatus,
      reason,
    });

    return res.status(200).json({
      success: true,
      message:
        synced.overallStatus === "APPROVED"
          ? "Vehicle verified and driver KYC is now approved"
          : `Vehicle ${status.toLowerCase()}`,
      data: {
        ...rows[0],
        overall_status: synced.overallStatus,
      },
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

// =====================================================
// REVENUE & REPORTS
// =====================================================
const getAdminReports = async (req, res) => {
  try {
    const from = req.query.from || null;
    const to = req.query.to || null;

    const conditions = [`r.ride_status = 'COMPLETED'`];
    const params = [];
    if (from) {
      params.push(from);
      conditions.push(`r.created_at::date >= $${params.length}::date`);
    }
    if (to) {
      params.push(to);
      conditions.push(`r.created_at::date <= $${params.length}::date`);
    }
    const where = `WHERE ${conditions.join(" AND ")}`;

    const [summaryRes, monthlyRes, methodSplitRes, txRes] = await Promise.all([
      pool.query(
        `SELECT
           COUNT(*) FILTER (WHERE UPPER(COALESCE(r.payment_status, '')) = 'PAID')::int AS completed_rides,
           COUNT(*) FILTER (WHERE UPPER(COALESCE(r.payment_status, '')) <> 'PAID')::int AS unpaid_rides,
           COALESCE(SUM(CASE WHEN UPPER(COALESCE(r.payment_status, '')) <> 'PAID' THEN final_amount ELSE 0 END), 0)::numeric(12,2) AS unpaid_amount,
           COALESCE(SUM(CASE WHEN UPPER(COALESCE(r.payment_status, '')) = 'PAID' THEN final_amount ELSE 0 END), 0)::numeric(12,2) AS gross_revenue,
           COALESCE(SUM(CASE WHEN UPPER(COALESCE(r.payment_status, '')) = 'PAID' THEN commission_amount ELSE 0 END), 0)::numeric(12,2) AS total_commission,
           COALESCE(SUM(CASE WHEN UPPER(COALESCE(r.payment_status, '')) = 'PAID' THEN net_amount ELSE 0 END), 0)::numeric(12,2) AS total_driver_net,
           COALESCE(SUM(CASE WHEN UPPER(COALESCE(r.payment_status, '')) = 'PAID' THEN tax_amount ELSE 0 END), 0)::numeric(12,2) AS total_tax,
           COALESCE(SUM(CASE WHEN UPPER(COALESCE(r.payment_status, '')) = 'PAID' THEN discount_amount ELSE 0 END), 0)::numeric(12,2) AS total_discount
         FROM public.rides r ${where}`,
        params
      ),
      pool.query(
        `SELECT TO_CHAR(DATE_TRUNC('month', created_at), 'Mon YY') AS month,
                DATE_TRUNC('month', created_at) AS month_date,
                COUNT(*) FILTER (WHERE UPPER(COALESCE(r.payment_status, '')) = 'PAID')::int AS rides,
                COALESCE(SUM(CASE WHEN UPPER(COALESCE(r.payment_status, '')) = 'PAID' THEN final_amount ELSE 0 END), 0)::numeric(12,2) AS revenue,
                COALESCE(SUM(CASE WHEN UPPER(COALESCE(r.payment_status, '')) = 'PAID' THEN commission_amount ELSE 0 END), 0)::numeric(12,2) AS commission
         FROM public.rides r ${where}
         GROUP BY 1, 2
         ORDER BY 2 ASC
         LIMIT 12`,
        params
      ),
      pool.query(
        `SELECT COALESCE(payment_method, 'Unknown') AS method,
                COUNT(*) FILTER (WHERE UPPER(COALESCE(r.payment_status, '')) = 'PAID')::int AS count,
                COALESCE(SUM(CASE WHEN UPPER(COALESCE(r.payment_status, '')) = 'PAID' THEN final_amount ELSE 0 END), 0)::numeric(12,2) AS amount
         FROM public.rides r ${where}
         GROUP BY 1
         HAVING COUNT(*) FILTER (WHERE UPPER(COALESCE(r.payment_status, '')) = 'PAID') > 0`,
        params
      ),
      pool.query(
        `SELECT r.id, r.ride_unique_id, r.created_at, r.final_amount, r.commission_amount,
                r.net_amount, r.discount_amount, r.payment_method, r.payment_status,
                u.full_name AS customer_name, d.full_name AS driver_name
         FROM public.rides r
         LEFT JOIN public.users u ON u.id = r.user_id
         LEFT JOIN public.drivers d ON d.id = r.driver_id
         ${where}
         ORDER BY r.created_at DESC
         LIMIT 200`,
        params
      ),
    ]);

    return res.status(200).json({
      success: true,
      data: {
        summary: summaryRes.rows[0],
        monthly: monthlyRes.rows,
        payment_methods: methodSplitRes.rows,
        transactions: txRes.rows,
      },
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

// =====================================================
// FARE RULES & PROMO OFFERS & SOS
// =====================================================
const getAdminFareRules = async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT * FROM public.fare_rules ORDER BY sort_order ASC, id ASC`
    );
    return res.status(200).json({ success: true, data: rows });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

const updateAdminFareRule = async (req, res) => {
  try {
    const id = Number(req.params.id);
    const adminId = req.user.adminId;
    const { base_fare, per_km_rate, per_min_rate, min_fare, surge_multiplier, night_multiplier, is_active } = req.body;

    const { rows } = await pool.query(
      `UPDATE public.fare_rules
       SET base_fare = COALESCE($1, base_fare),
           per_km_rate = COALESCE($2, per_km_rate),
           per_min_rate = COALESCE($3, per_min_rate),
           min_fare = COALESCE($4, min_fare),
           surge_multiplier = COALESCE($5, surge_multiplier),
           night_multiplier = COALESCE($6, night_multiplier),
           is_active = COALESCE($7, is_active),
           updated_at = NOW()
       WHERE id = $8
       RETURNING *`,
      [base_fare, per_km_rate, per_min_rate, min_fare, surge_multiplier, night_multiplier, is_active, id]
    );
    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: "Fare rule not found" });
    }

    await writeAuditLog(adminId, "UPDATE_FARE_RULE", "FARE_RULE", id, rows[0]);
    return res.status(200).json({ success: true, message: "Fare rule updated", data: rows[0] });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

const getAdminCommissionRules = async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, region_code, region_name, pricing_mode,
              rate_percent, min_commission, max_commission, rounding_mode, is_active, updated_at
       FROM public.commission_rules
       ORDER BY id ASC`
    );
    return res.status(200).json({ success: true, data: rows });
  } catch (err) {
    // Graceful fallback if commission_rules table hasn't been created manually yet
    if (err.code === "42P01") {
      return res.status(200).json({
        success: true,
        needs_migration: true,
        data: [
          {
            id: 1,
            region_code: "KOHIMA",
            region_name: "Kohima (Nagaland Checkpoints)",
            pricing_mode: "KOHIMA_CHECKPOINT",
            rate_percent: 15,
            min_commission: 7,
            max_commission: 15,
            rounding_mode: "FLOOR",
            is_active: true,
            _readonly_fallback: true,
          },
          {
            id: 2,
            region_code: "DEFAULT",
            region_name: "Outside Nagaland (Distance Pricing)",
            pricing_mode: "DISTANCE_FALLBACK",
            rate_percent: 15,
            min_commission: 0,
            max_commission: null,
            rounding_mode: "ROUND",
            is_active: true,
            _readonly_fallback: true,
          },
        ],
      });
    }
    return res.status(500).json({ success: false, message: err.message });
  }
};

const updateAdminCommissionRule = async (req, res) => {
  try {
    const id = Number(req.params.id);
    const adminId = req.user.adminId;
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ success: false, message: "Invalid commission rule ID" });
    }

    const {
      rate_percent,
      min_commission,
      max_commission,
      rounding_mode,
      is_active,
    } = req.body;

    const rate = rate_percent !== undefined && rate_percent !== "" ? Number(rate_percent) : null;
    if (rate !== null && (!Number.isFinite(rate) || rate < 0 || rate > 100)) {
      return res.status(400).json({ success: false, message: "rate_percent must be between 0 and 100" });
    }

    const minComm =
      min_commission !== undefined && min_commission !== "" ? Number(min_commission) : null;
    if (minComm !== null && (!Number.isFinite(minComm) || minComm < 0)) {
      return res.status(400).json({ success: false, message: "min_commission must be >= 0" });
    }

    const hasMaxField = Object.prototype.hasOwnProperty.call(req.body, "max_commission");
    const maxComm =
      max_commission === null || max_commission === "" || max_commission === undefined
        ? null
        : Number(max_commission);
    if (maxComm !== null && (!Number.isFinite(maxComm) || maxComm < 0)) {
      return res.status(400).json({ success: false, message: "max_commission must be >= 0 or empty" });
    }

    const normalizedRounding = rounding_mode
      ? String(rounding_mode).trim().toUpperCase()
      : null;
    if (normalizedRounding && !["FLOOR", "ROUND", "CEIL"].includes(normalizedRounding)) {
      return res.status(400).json({ success: false, message: "rounding_mode must be FLOOR, ROUND, or CEIL" });
    }

    const { rows } = await pool.query(
      `UPDATE public.commission_rules
       SET rate_percent = COALESCE($1, rate_percent),
           min_commission = COALESCE($2, min_commission),
           max_commission = CASE WHEN $3::boolean THEN $4::numeric ELSE max_commission END,
           rounding_mode = COALESCE($5, rounding_mode),
           is_active = COALESCE($6, is_active),
           updated_at = NOW()
       WHERE id = $7
       RETURNING *`,
      [rate, minComm, hasMaxField, maxComm, normalizedRounding, is_active, id]
    );

    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: "Commission rule not found" });
    }

    await writeAuditLog(adminId, "UPDATE_COMMISSION_RULE", "COMMISSION_RULE", id, rows[0]);
    return res.status(200).json({
      success: true,
      message: "Commission rule updated",
      data: rows[0],
    });
  } catch (err) {
    if (err.code === "42P01") {
      return res.status(400).json({
        success: false,
        message: "commission_rules table does not exist yet. Please run the database migration SQL first.",
      });
    }
    return res.status(500).json({ success: false, message: err.message });
  }
};

const getAdminOffers = async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT o.*,
              (SELECT COUNT(*)::int FROM public.coupon_redemptions cr WHERE cr.offer_id = o.id) AS total_redemptions
       FROM public.offers o
       ORDER BY o.created_at DESC`
    );
    return res.status(200).json({ success: true, data: rows });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

const createAdminOffer = async (req, res) => {
  try {
    const adminId = req.user.adminId;
    const {
      code,
      title,
      description,
      savings_text,
      discount_type = "PERCENT",
      discount_value,
      max_discount = 100,
      min_ride_amount = 0,
      max_uses = 1000,
      max_uses_per_user = 1,
      valid_until = null,
    } = req.body;

    if (!code || !title || !discount_value) {
      return res.status(400).json({ success: false, message: "code, title and discount_value are required" });
    }

    const { rows } = await pool.query(
      `INSERT INTO public.offers
         (code, title, description, savings_text, icon, color, discount_type, discount_value,
          max_discount, min_ride_amount, valid_from, valid_until, is_active, max_uses, max_uses_per_user, current_uses)
       VALUES ($1, $2, $3, $4, 'ticket-percent', '#F59E0B', $5, $6, $7, $8, NOW(), $9, true, $10, $11, 0)
       RETURNING *`,
      [
        String(code).trim().toUpperCase(),
        String(title).trim(),
        description || "",
        savings_text || `Save with ${String(code).trim().toUpperCase()}`,
        String(discount_type).toUpperCase(),
        Number(discount_value),
        Number(max_discount),
        Number(min_ride_amount),
        valid_until || null,
        Number(max_uses),
        Number(max_uses_per_user),
      ]
    );

    await writeAuditLog(adminId, "CREATE_OFFER", "OFFER", rows[0].id, { code: rows[0].code });
    return res.status(201).json({ success: true, message: "Offer created", data: rows[0] });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

const toggleAdminOffer = async (req, res) => {
  try {
    const id = Number(req.params.id);
    const adminId = req.user.adminId;
    const { rows } = await pool.query(
      `UPDATE public.offers SET is_active = NOT is_active, updated_at = NOW() WHERE id = $1 RETURNING *`,
      [id]
    );
    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: "Offer not found" });
    }
    await writeAuditLog(adminId, "TOGGLE_OFFER", "OFFER", id, { is_active: rows[0].is_active });
    return res.status(200).json({ success: true, data: rows[0] });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

const getAdminSosAlerts = async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT s.*, r.ride_unique_id, u.full_name AS customer_name, u.phone AS customer_phone,
              d.full_name AS driver_name, d.phone AS driver_phone
       FROM public.sos_alerts s
       LEFT JOIN public.rides r ON r.id = s.ride_id
       LEFT JOIN public.users u ON u.id = s.user_id
       LEFT JOIN public.drivers d ON d.id = s.driver_id
       ORDER BY s.created_at DESC
       LIMIT 100`
    );
    return res.status(200).json({ success: true, data: rows });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

module.exports = {
  adminRefreshToken,
  getAdminProfile,
  changeAdminPassword,
  getAuditLogs,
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
};
