
const pool = require("../../middleware/db.connection.js");

// ==========================================
// 1. PAYMENT OVERVIEW
// ==========================================

const getPaymentsOverview = async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT
                COUNT(*)::int AS total_payments,

                COUNT(*) FILTER (
                    WHERE UPPER(payment_status) IN ('CAPTURED', 'SUCCESS', 'COMPLETED')
                )::int AS successful_payments,

                COUNT(*) FILTER (
                    WHERE UPPER(payment_status) = 'PENDING'
                )::int AS pending_payments,

                COUNT(*) FILTER (
                    WHERE UPPER(payment_status) = 'FAILED'
                )::int AS failed_payments,

                COALESCE(
                    SUM(amount) FILTER (
                        WHERE UPPER(payment_status) IN ('CAPTURED', 'SUCCESS', 'COMPLETED')
                    ), 0
                ) AS total_revenue

            FROM public.payments
        `);

        return res.status(200).json({
            success: true,
            data: result.rows[0]
        });

    } catch (error) {
        console.error("getPaymentsOverview error:", error);

        return res.status(500).json({
            success: false,
            message: "Failed to fetch payment overview"
        });
    }
};


// ==========================================
// 2. GET ALL PAYMENTS
// Search, filters and pagination
// ==========================================

const getPayments = async (req, res) => {
    try {
        const {
            search = "",
            status = "",
            method = "",
            dateFrom = "",
            dateTo = "",
            page = 1,
            limit = 10
        } = req.query;

        const pageNumber = Math.max(parseInt(page, 10) || 1, 1);
        const limitNumber = Math.min(
            Math.max(parseInt(limit, 10) || 10, 1),
            100
        );
        const offset = (pageNumber - 1) * limitNumber;

        const conditions = [];
        const values = [];

        const addCondition = (condition, value) => {
            values.push(value);
            conditions.push(condition.replace("?", `$${values.length}`));
        };

        if (search.trim()) {
            addCondition(
                `(
                    p.id::text ILIKE ?
                    OR COALESCE(p.transaction_id, '') ILIKE ?
                    OR COALESCE(p.payment_method, '') ILIKE ?
                    OR COALESCE(p.payment_gateway, '') ILIKE ?
                    OR COALESCE(u.full_name, '') ILIKE ?
                    OR COALESCE(d.full_name, '') ILIKE ?
                    OR COALESCE(r.ride_unique_id, '') ILIKE ?
                )`,
                `%${search.trim()}%`
            );

            // Each placeholder needs its own parameter.
            const searchValue = `%${search.trim()}%`;
            for (let i = 0; i < 6; i++) {
                values.push(searchValue);
            }

            // Replace the single generated parameter with seven parameters.
            const firstIndex = values.length - 6;
            const conditionIndex = conditions.length - 1;
            conditions[conditionIndex] = `(
                p.id::text ILIKE $${firstIndex}
                OR COALESCE(p.transaction_id, '') ILIKE $${firstIndex + 1}
                OR COALESCE(p.payment_method, '') ILIKE $${firstIndex + 2}
                OR COALESCE(p.payment_gateway, '') ILIKE $${firstIndex + 3}
                OR COALESCE(u.full_name, '') ILIKE $${firstIndex + 4}
                OR COALESCE(d.full_name, '') ILIKE $${firstIndex + 5}
                OR COALESCE(r.ride_unique_id, '') ILIKE $${firstIndex + 6}
            )`;
        }

        if (status.trim()) {
            addCondition(
                "UPPER(p.payment_status) = UPPER(?)",
                status.trim()
            );
        }

        if (method.trim()) {
            addCondition(
                "UPPER(p.payment_method) = UPPER(?)",
                method.trim()
            );
        }

        if (dateFrom) {
            if (Number.isNaN(Date.parse(dateFrom))) {
                return res.status(400).json({
                    success: false,
                    message: "Invalid dateFrom value"
                });
            }

            addCondition("p.created_at >= ?::date", dateFrom);
        }

        if (dateTo) {
            if (Number.isNaN(Date.parse(dateTo))) {
                return res.status(400).json({
                    success: false,
                    message: "Invalid dateTo value"
                });
            }

            addCondition(
                "p.created_at < (?::date + INTERVAL '1 day')",
                dateTo
            );
        }

        const whereClause = conditions.length
            ? `WHERE ${conditions.join(" AND ")}`
            : "";

        const countResult = await pool.query(
            `
            SELECT COUNT(*)::int AS total
            FROM public.payments p
            LEFT JOIN public.rides r ON r.id = p.ride_id
            LEFT JOIN public.users u ON u.id = p.user_id
            LEFT JOIN public.drivers d
                ON d.id = COALESCE(p.driver_id, r.driver_id)
            ${whereClause}
            `,
            values
        );

        const totalRecords = countResult.rows[0].total;

        const dataValues = [...values, limitNumber, offset];

        const result = await pool.query(
            `
            SELECT
                p.id AS payment_id,
                p.ride_id,
                p.user_id,
                p.driver_id,
                r.driver_id AS ride_driver_id,
                p.amount,
                p.currency,
                p.payment_gateway,
                p.payment_method,
                p.payment_status,
                p.transaction_id,
                p.refund_amount,
                p.refund_status,
                p.created_at,
                p.paid_at,
                u.full_name AS customer_name,
                d.full_name AS driver_name,
                r.ride_unique_id

            FROM public.payments p

            LEFT JOIN public.rides r
                ON r.id = p.ride_id

            LEFT JOIN public.users u
                ON u.id = p.user_id

            LEFT JOIN public.drivers d
                ON d.id = COALESCE(p.driver_id, r.driver_id)

            ${whereClause}

            ORDER BY p.created_at DESC
            LIMIT $${values.length + 1}
            OFFSET $${values.length + 2}
            `,
            dataValues
        );

        return res.status(200).json({
            success: true,
            data: result.rows,
            pagination: {
                currentPage: pageNumber,
                limit: limitNumber,
                totalRecords,
                totalPages: Math.ceil(totalRecords / limitNumber)
            }
        });

    } catch (error) {
        console.error("getPayments error:", error);

        return res.status(500).json({
            success: false,
            message: "Failed to fetch payments"
        });
    }
};


// ==========================================
// 3. GET PAYMENT DETAILS BY ID
// ==========================================

const getPaymentDetails = async (req, res) => {
    try {
        const paymentId = Number(req.params.id);

        if (!Number.isInteger(paymentId) || paymentId <= 0) {
            return res.status(400).json({
                success: false,
                message: "Invalid payment ID"
            });
        }

        const result = await pool.query(
            `
            SELECT
                p.id AS payment_id,
                p.ride_id,
                p.user_id,
                p.driver_id,
                r.driver_id AS ride_driver_id,
                p.amount,
                p.currency,
                p.payment_gateway,
                p.payment_method,
                p.payment_status,
                p.transaction_id,
                p.gateway_order_id,
                p.gateway_payment_id,
                p.refund_amount,
                p.refund_status,
                p.failure_reason,
                p.failure_note,
                p.created_at,
                p.paid_at,
                u.full_name AS customer_name,
                d.full_name AS driver_name,
                r.ride_unique_id,
                r.pickup_address,
                r.drop_address

            FROM public.payments p

            LEFT JOIN public.rides r
                ON r.id = p.ride_id

            LEFT JOIN public.users u
                ON u.id = p.user_id

            LEFT JOIN public.drivers d
                ON d.id = COALESCE(p.driver_id, r.driver_id)

            WHERE p.id = $1
            `,
            [paymentId]
        );

        if (!result.rows.length) {
            return res.status(404).json({
                success: false,
                message: "Payment not found"
            });
        }

        return res.status(200).json({
            success: true,
            data: result.rows[0]
        });

    } catch (error) {
        console.error("getPaymentDetails error:", error);

        return res.status(500).json({
            success: false,
            message: "Failed to fetch payment details"
        });
    }
};


// ==========================================
// 4. PAYMENT STATISTICS
// Daily payment trends for the last 7 days
// ==========================================


const getPaymentsStatistics = async (req, res) => {
    try {
        const result = await pool.query(`
            WITH date_series AS (
                SELECT generate_series(
                    CURRENT_DATE - INTERVAL '6 days',
                    CURRENT_DATE,
                    INTERVAL '1 day'
                )::date AS payment_date
            ),

            daily_payments AS (
                SELECT
                    DATE(created_at) AS payment_date,

                    COUNT(*)::int AS total_payments,

                    COUNT(*) FILTER (
                        WHERE UPPER(payment_status) IN ('CAPTURED', 'SUCCESS', 'COMPLETED')
                    )::int AS successful_payments,

                    COUNT(*) FILTER (
                        WHERE UPPER(payment_status) = 'FAILED'
                    )::int AS failed_payments,

                    COALESCE(
                        SUM(amount) FILTER (
                            WHERE UPPER(payment_status) IN ('CAPTURED', 'SUCCESS', 'COMPLETED')
                        ), 0
                    ) AS revenue

                FROM public.payments

                WHERE created_at >= CURRENT_DATE - INTERVAL '6 days'
                  AND created_at < CURRENT_DATE + INTERVAL '1 day'

                GROUP BY DATE(created_at)
            )

            SELECT
                ds.payment_date,

                COALESCE(dp.total_payments, 0)::int AS total_payments,

                COALESCE(dp.successful_payments, 0)::int AS successful_payments,

                COALESCE(dp.failed_payments, 0)::int AS failed_payments,

                COALESCE(dp.revenue, 0) AS revenue

            FROM date_series ds

            LEFT JOIN daily_payments dp
                ON ds.payment_date = dp.payment_date

            ORDER BY ds.payment_date ASC
        `);

        return res.status(200).json({
            success: true,
            data: result.rows
        });

    } catch (error) {
        console.error("getPaymentsStatistics error:", error);

        return res.status(500).json({
            success: false,
            message: "Failed to fetch payment statistics"
        });
    }
};



module.exports = {
    getPaymentsOverview,
    getPayments,
    getPaymentDetails,
    getPaymentsStatistics
};
