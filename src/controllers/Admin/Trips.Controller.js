
const pool = require("../../middleware/db.connection.js");

// ==========================================
// GET ALL TRIPS
// GET /api/general/admin/trips
// ==========================================

const getTrips = async (req, res) => {
    try {
        const search = String(req.query.search || "").trim();

        const status = String(req.query.status || "").trim().toUpperCase();

        const paymentStatus = String(
            req.query.payment_status || ""
        ).trim().toUpperCase();

        const limit = Number(req.query.limit ?? 10);
        const offset = Number(req.query.offset ?? 0);

        // Validate pagination
        if (
            !Number.isInteger(limit) ||
            limit < 1 ||
            limit > 100
        ) {
            return res.status(400).json({
                success: false,
                message: "Limit must be between 1 and 100"
            });
        }

        if (!Number.isInteger(offset) || offset < 0) {
            return res.status(400).json({
                success: false,
                message: "Offset must be a non-negative number"
            });
        }

        // Call existing PostgreSQL procedure
        const result = await pool.query(
            `CALL public.admin_get_trips($1, $2, $3, $4, $5, NULL)`,
            [
                search || null,
                status || null,
                paymentStatus || null,
                limit,
                offset
            ]
        );

        const response = result.rows[0]?.p_response;

        if (!response?.success) {
            return res.status(400).json({
                success: false,
                message: response?.message || "Unable to fetch trips"
            });
        }

        return res.status(200).json({
            success: true,
            message: response.message,
            data: response.data,
            total: response.total,
            limit: response.limit,
            offset: response.offset
        });

    } catch (error) {
        console.error("Get Trips Error:", error);

        return res.status(500).json({
            success: false,
            message: "Internal Server Error"
        });
    }
};

module.exports = {
    getTrips
};
