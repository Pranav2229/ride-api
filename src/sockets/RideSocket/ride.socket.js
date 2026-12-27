const { getIO } = require("../index");
const { Expo } = require("expo-server-sdk");

const {
    onlineDrivers,
    onlineUsers
} = require("../socketStore");
const expo = new Expo();

// Track (rideId -> Set<driverId>) already notified via Expo push to avoid 30s re-broadcast spam
const pushedRideDrivers = new Map();

const markDriverPushed = (rideId, driverId) => {
    if (!rideId || !driverId) return;
    const key = Number(rideId);
    if (!pushedRideDrivers.has(key)) {
        if (pushedRideDrivers.size >= 500) {
            const oldestKey = pushedRideDrivers.keys().next().value;
            pushedRideDrivers.delete(oldestKey);
        }
        pushedRideDrivers.set(key, new Set());
    }
    pushedRideDrivers.get(key).add(Number(driverId));
};

const hasDriverBeenPushed = (rideId, driverId) => {
    const set = pushedRideDrivers.get(Number(rideId));
    return Boolean(set && set.has(Number(driverId)));
};

// before adding ringtown
// const emitRideToDrivers = (drivers, rideData) => {
//     const io = getIO();

//     drivers.forEach(driver => {
//         const socketId = onlineDrivers.get(Number(driver.driver_id));
//         if (socketId) {
//             io.to(socketId).emit("new_ride", rideData);
//             console.log(`✅ new_ride emitted to driver ${driver.driver_id}`);
//         } else {
//             console.log(`❌ No socketId for driver ${driver.driver_id}`);
//         }
//     });
// };


const emitRideToDrivers = async (drivers, rideData, options = {}) => {
    const io = getIO();
    const isBoost = Boolean(options?.isBoost);
    const isRebroadcast = Boolean(options?.isRebroadcast);
    let pushMessages = [];

    drivers.forEach(driver => {
        const driverId = Number(driver.driver_id);
        const socketId = onlineDrivers.get(driverId);
        const activeSocket = socketId ? io.sockets.sockets.get(socketId) : null;
        const hasLiveForegroundSocket = Boolean(activeSocket && activeSocket.connected);

        // 1. Socket (foreground - app is open)
        if (hasLiveForegroundSocket) {
            io.to(socketId).emit("new_ride", rideData);
            if (isBoost) {
                io.to(socketId).emit("ride_fare_updated", rideData);
            }
            console.log(`✅ ${isBoost ? "boosted new_ride" : "new_ride"} emitted to driver ${driverId}`);
            return; // Driver already received live foreground popup — skip duplicate push banner
        } else {
            console.log(`❌ No live socket for driver ${driverId} — falling back to push`);
        }

        // 2. Push notification (background/killed or socket disconnected)
        // Skip duplicate pushes on 30s scheduler re-broadcasts unless it's a fare boost
        if (isRebroadcast && !isBoost && hasDriverBeenPushed(rideData.id, driverId)) {
            return;
        }

        if (driver.push_token && Expo.isExpoPushToken(driver.push_token)) {
            const isMuted = driver.is_phone_muted === true;

            pushMessages.push({
                to: driver.push_token,
                sound: isMuted ? null : 'ride_ringtone.mp3',
                title: isBoost ? 'Boosted Ride Request! 🔥' : 'New Ride Request! 🚕',
                body: `Pickup: ${rideData.pickup_address} | Fare: ₹${rideData.final_amount}`,
                priority: 'high',
                channelId: isMuted ? 'ride-alerts-silent' : 'ride-alerts',
                data: { rideId: rideData.id },
            });
            markDriverPushed(rideData.id, driverId);
        }
    });

    // 3. Send pushes
    if (pushMessages.length > 0) {
        let chunks = expo.chunkPushNotifications(pushMessages);
        for (let chunk of chunks) {
            try {
                let ticketChunk = await expo.sendPushNotificationsAsync(chunk);
                console.log("🎫 RAW TICKET RESPONSE:", JSON.stringify(ticketChunk, null, 2));

                console.log(`✅ Sent ${ticketChunk.length} background pushes`);
            } catch (error) {
                console.error("❌ Error sending push chunk:", error);
            }
        }
    }
};

const emitRideAccepted = (
    userId,
    data
) => {

    const io = getIO();

    const socketId =
        onlineUsers.get(
            Number(userId)
        );

    if (socketId) {

        io.to(socketId).emit(
            "ride_accepted",
            data
        );
    }
};

const emitDriverArrived = (userId, data) => {
    const io = getIO();
    const socketId = onlineUsers.get(Number(userId));
    if (socketId) {
        io.to(socketId).emit("driver_arrived", data);
    }
};

const emitRideStarted = (
    userId,
    data
) => {

    const io = getIO();

    const socketId =
        onlineUsers.get(
            Number(userId)
        );

    if (socketId) {

        io.to(socketId).emit(
            "ride_started",
            data
        );
    }
};

const emitDriverLocation = (
    userId,
    data
) => {

    const io = getIO();

    const socketId =
        onlineUsers.get(
            Number(userId)
        );

    if (socketId) {

        io.to(socketId).emit(
            "driver_location",
            data
        );
    }
};

const emitRideCompleted = (
    userId,
    data
) => {

    const io = getIO();

    const socketId =
        onlineUsers.get(
            Number(userId)
        );

    if (socketId) {

        io.to(socketId).emit(
            "ride_completed",
            data
        );
    }
};

const emitRideCancelled = (userIdOrDriverId, data, recipientType) => {
    const io = getIO();
    const id = Number(userIdOrDriverId);
    const room =
        recipientType === "DRIVER" ? `driver:${id}` : `user:${id}`;

    console.log(`📤 ride_cancelled → ${room}`, data);
    io.to(room).emit("ride_cancelled", data);
};

// const emitRidePaid = (recipientId, data, recipientType = "USER") => {
//     const io = getIO();
//     const socketId =
//         recipientType === "DRIVER"
//             ? onlineDrivers.get(Number(recipientId))
//             : onlineUsers.get(Number(recipientId));

//     if (socketId) {
//         io.to(socketId).emit("ride_paid", data);
//     }
// };
const emitRidePaid = (recipientId, data, recipientType = "USER") => {
    const io = getIO();
    const id = Number(recipientId);
    const room = recipientType === "DRIVER" ? `driver:${id}` : `user:${id}`;
    io.to(room).emit("ride_paid", data);
    console.log(`📤 ride_paid → ${room}`, data);
};


/**
 * Notify BOTH the customer and the driver that a ride has been paid.
 * Used when a Razorpay payment is verified OR when the driver
 * confirms cash collection.
 */
const emitPaymentCompleted = (userId, driverId, rideId, amount, method) => {
    try {
        const io = getIO();
        if (!io) {
            console.log("⚠️ payment_completed SKIPPED — io is null");
            return;
        }

        const payload = {
            rideId,
            ride_id: rideId,          // ✅ both naming conventions
            amount,
            method,
            paidAt: new Date().toISOString(),
        };

        console.log("📤 emitPaymentCompleted payload:", payload);
        console.log("📤 onlineUsers size:", onlineUsers.size);
        console.log("📤 onlineDrivers size:", onlineDrivers.size);

        // ─── Customer ───
        const userSocket = onlineUsers.get(Number(userId));
        if (userSocket) {
            io.to(userSocket).emit("payment_completed", payload);
            console.log(`✅ payment_completed → user ${userId} (socket ${userSocket})`);
        } else {
            console.log(`⚠️ SKIPPED user ${userId} — not in onlineUsers`);
        }

        // ─── Driver ───
        if (driverId) {
            const driverSocket = onlineDrivers.get(Number(driverId));
            if (driverSocket) {
                io.to(driverSocket).emit("payment_completed", payload);
                console.log(`✅ payment_completed → driver ${driverId} (socket ${driverSocket})`);
            } else {
                console.log(`⚠️ SKIPPED driver ${driverId} — not in onlineDrivers`);
                console.log(`   onlineDrivers keys: [${[...onlineDrivers.keys()].join(", ")}]`);
            }
        } else {
            console.log("⚠️ SKIPPED driver — driverId is null");
        }
    } catch (e) {
        console.error("❌ emitPaymentCompleted error:", e);
    }
};

const emitDriverKycUpdate = (driverId, status, reason = null) => {
    try {
        const io = getIO();
        if (!io) return;

        const driverSocket = onlineDrivers.get(Number(driverId));
        if (driverSocket) {
            io.to(driverSocket).emit("driver_kyc_update", {
                driver_id: driverId,
                status,          // 'APPROVED' | 'REJECTED'
                reason,
                updated_at: new Date().toISOString(),
            });
            console.log(`✅ driver_kyc_update → driver ${driverId}: ${status}`);
        } else {
            console.log(`⚠️ driver ${driverId} not online — KYC update not delivered`);
        }
    } catch (e) {
        console.error("emitDriverKycUpdate error:", e);
    }
};

const emitPaymentIssueReported = (userId, data) => {
    try {
        const io = getIO();
        if (!io || !userId) return;

        const payload = {
            ...data,
            rideId: data?.ride_id ?? data?.rideId,
            ride_id: data?.ride_id ?? data?.rideId,
            reportedAt: new Date().toISOString(),
        };

        const userSocket = onlineUsers.get(Number(userId));
        if (userSocket) {
            io.to(userSocket).emit("payment_issue_reported", payload);
        }
        io.to(`user:${Number(userId)}`).emit("payment_issue_reported", payload);
    } catch (e) {
        console.error("emitPaymentIssueReported error:", e);
    }
};

module.exports = {
    emitRideToDrivers,
    emitRideAccepted,
    emitDriverArrived,
    emitRideStarted,
    emitDriverLocation,
    emitRideCompleted,
    emitRideCancelled,
    emitRidePaid,
    emitPaymentCompleted,
    emitPaymentIssueReported,
    emitDriverKycUpdate
};

// const { getIO } = require("../index");

// const emitRideToDrivers =
// (
//     drivers,
//     rideData
// ) => {

//     const io = getIO();

//     drivers.forEach(
//         (driver) => {
//             if (
//                 driver.driver_id
//             ) {

//                 io.to(
//                     driver.driver_id
//                 ).emit(
//                     "new_ride",
//                     rideData
//                 );
//             }
//         }
//     );
// };

// module.exports = {
//     emitRideToDrivers
// };