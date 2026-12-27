const pool = require("../middleware/db.connection.js");

const getNearbyDriversForSocket = async (
    latitude,
    longitude,
    radius_km = 100
) => {
    const result = await pool.query(
        `
        CALL public.get_nearby_drivers(
            $1,
            $2,
            $3,
            NULL
        )
        `,
        [
            latitude,
            longitude,
            radius_km
        ]
    );

    const response = result.rows[0]?.p_response;

    if (!response || !response.success) {
        return [];
    }

    const drivers = response.data || [];
    if (drivers.length === 0) {
        return [];
    }

    // Ensure logged-out, offline, or blocked drivers never receive sockets/push alerts
    const driverIds = drivers
        .map((d) => Number(d.driver_id))
        .filter((id) => Number.isFinite(id) && id > 0);

    if (driverIds.length === 0) {
        return [];
    }

    const activeRes = await pool.query(
        `SELECT id
         FROM public.drivers
         WHERE id = ANY($1::int[])
           AND is_online = true
           AND is_blocked = false
           AND session_token IS NOT NULL`,
        [driverIds]
    );

    const activeIds = new Set(activeRes.rows.map((r) => Number(r.id)));
    return drivers.filter((d) => activeIds.has(Number(d.driver_id)));
};

module.exports = {
    getNearbyDriversForSocket
};
