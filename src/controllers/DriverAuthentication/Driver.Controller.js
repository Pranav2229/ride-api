const pool = require("../../middleware/db.connection.js");
const jwt = require("jsonwebtoken");
const {
    checkSchema,
    body,
    validationResult
} = require("express-validator");
const crypto = require("crypto");
const {
    emitRideAccepted,
    emitRideStarted,
    emitRideCompleted,
    emitDriverLocation,
    emitDriverArrived,
    emitRidePaid,
    emitPaymentCompleted,
    emitPaymentIssueReported
} = require("../../sockets/RideSocket/ride.socket.js");
const { generateOTP } = require("../../middleware/otp.js")
const { sendOtpEmail } = require("../../services/email.service.js");
const { calculateCommissionFromDb, detectPricingMode } = require("../../services/pricing.service.js");
const { createPasswordResetHandlers } = require("../../utils/passwordReset.js");
const {
    getDriverRideCommissionBalance,
    applyDriverWalletTransaction,
    resolveRideCommissionAndNet,
} = require("../../utils/ridePayment.js");

const {
    forgotPassword: forgotDriverPassword,
    verifyResetOtp: verifyDriverResetOtp,
    resetPassword: resetDriverPassword,
} = createPasswordResetHandlers("DRIVER");


const loginDriver = async (req, res) => {
    try {
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
            return res.status(400).json({
                success: false,
                errors: errors.array()
            });
        }

        // ✅ Accept email, phone, or identifier (in that preference order)
        const rawIdentifier =
            req.body.identifier ||
            req.body.email ||
            req.body.phone ||
            "";

        const identifier = String(rawIdentifier).trim();
        const password = String(req.body.password || "").trim();

        if (!identifier || !password) {
            return res.status(400).json({
                success: false,
                message: "Email/phone and password are required"
            });
        }

        console.log("🔍 Driver login:", {
            identifier,
            type: identifier.includes("@") ? "email" : "phone"
        });

        // Execute Stored Procedure
        const result = await pool.query(
            `CALL public.Login_Driver($1, $2, NULL)`,
            [identifier, password]
        );

        if (result.rows.length === 0) {
            return res.status(401).json({
                success: false,
                message: "Invalid email/phone or password"
            });
        }

        const Driver = result.rows[0].p_response;

        if (!Driver.success) {
            return res.status(401).json({
                success: false,
                message: Driver.message
            });
        }

        const sessionToken = crypto.randomUUID();
        const deviceLabel = String(req.headers["x-device-label"] || "").slice(0, 200) || null;

        await pool.query(
            `UPDATE public.drivers
               SET session_token = $1,
                   session_device = $2,
                   session_updated_at = CURRENT_TIMESTAMP
             WHERE id = $3`,
            [sessionToken, deviceLabel, Driver.data.driver_id]
        );

        // ✅ Fetch driver's vehicle and attach vehicle_id
        try {
            const vehicleRes = await pool.query(
                `SELECT id, vehicle_type, vehicle_number, vehicle_model, vehicle_color
         FROM public.vehicles
         WHERE driver_id = $1
         LIMIT 1`,
                [Driver.data.driver_id]
            );

            if (vehicleRes.rows.length > 0) {
                Driver.data.vehicle_id = vehicleRes.rows[0].id;
                Driver.data.vehicle = {
                    id: vehicleRes.rows[0].id,
                    vehicle_type: vehicleRes.rows[0].vehicle_type,
                    vehicle_number: vehicleRes.rows[0].vehicle_number,
                    vehicle_model: vehicleRes.rows[0].vehicle_model,
                    vehicle_color: vehicleRes.rows[0].vehicle_color,
                };
            } else {
                Driver.data.vehicle_id = null;
                Driver.data.vehicle = null;
            }
        } catch (vehicleErr) {
            console.log("Vehicle fetch during login failed:", vehicleErr.message);
            Driver.data.vehicle_id = null;
            Driver.data.vehicle = null;
        }

        // Access Token
        const accessToken = jwt.sign(
            {
                userId: Driver.data.driver_id,
                fullName: Driver.data.full_name
            },
            process.env.JWT_ACCESS_SECRET,
            { expiresIn: "15m" }
        );

        // Refresh Token
        const refreshToken = jwt.sign(
            { userId: Driver.data.driver_id },
            process.env.JWT_REFRESH_SECRET,
            { expiresIn: "7d" }
        );

        if (Driver.data.verification_status === 'PENDING') {
            const driver_id = Driver.data.driver_id;
            const otp = generateOTP();
            const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

            await pool.query(
                `INSERT INTO public.driver_otps (driver_id, otp, expires_at)
         VALUES ($1, $2, $3)`,
                [driver_id, otp, expiresAt]
            );
        }

        return res.status(200).json({
            success: true,
            message: "Login successful",
            data: {
                role: "DRIVER",
                Driver,
                accessToken,
                refreshToken,
                sessionToken
            }
        });

    } catch (error) {
        console.error(error);
        return res.status(500).json({
            success: false,
            message: "Internal Server Error"
        });
    }
};

// const loginDriver = async (req, res) => {
//     try {
//         // Check Validation Errors
//         const errors = validationResult(req);
//         if (!errors.isEmpty()) {
//             return res.status(400).json({
//                 success: false,
//                 errors: errors.array()
//             });
//         }


//         // ✅ Normalize
//         const email = String(req.body.email || "").trim().toLowerCase();
//         const password = String(req.body.password || "");

//         // Execute Stored Procedure
//         const result = await pool.query(
//             `CALL public.Login_Driver($1, $2, NULL)`,
//             [email, password]
//         );

//         if (result.rows.length === 0) {
//             return res.status(401).json({
//                 success: false,
//                 message: "Invalid email or password"
//             });
//         }

//         const Driver = result.rows[0].p_response;

//         if (!Driver.success) {
//             return res.status(401).json({
//                 success: false,
//                 message: Driver.message
//             });
//         }

//         // ✅ Fetch driver's vehicle and attach vehicle_id
//         try {
//             const vehicleRes = await pool.query(
//                 `SELECT id, vehicle_type, vehicle_number, vehicle_model, vehicle_color
//          FROM public.vehicles
//          WHERE driver_id = $1
//          LIMIT 1`,
//                 [Driver.data.driver_id]
//             );

//             if (vehicleRes.rows.length > 0) {
//                 Driver.data.vehicle_id = vehicleRes.rows[0].id;
//                 Driver.data.vehicle = {
//                     id: vehicleRes.rows[0].id,
//                     vehicle_type: vehicleRes.rows[0].vehicle_type,
//                     vehicle_number: vehicleRes.rows[0].vehicle_number,
//                     vehicle_model: vehicleRes.rows[0].vehicle_model,
//                     vehicle_color: vehicleRes.rows[0].vehicle_color,
//                 };
//             } else {
//                 Driver.data.vehicle_id = null;
//                 Driver.data.vehicle = null;
//             }
//         } catch (vehicleErr) {
//             console.log("Vehicle fetch during login failed:", vehicleErr.message);
//             Driver.data.vehicle_id = null;
//             Driver.data.vehicle = null;
//         }

//         // Access Token
//         const accessToken = jwt.sign(
//             {
//                 userId: Driver.data.driver_id,
//                 fullName: Driver.data.full_name
//             },
//             process.env.JWT_ACCESS_SECRET,
//             { expiresIn: "15m" }
//         );

//         // Refresh Token
//         const refreshToken = jwt.sign(
//             { userId: Driver.data.driver_id },
//             process.env.JWT_REFRESH_SECRET,
//             { expiresIn: "7d" }
//         );

//         if (Driver.data.verification_status === 'PENDING') {
//             const driver_id = Driver.data.driver_id;

//             const otp = generateOTP();

//             const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

//             await pool.query(
//                 `
//         INSERT INTO public.driver_otps
//         (driver_id, otp, expires_at)
//         VALUES ($1, $2, $3)
//         `,
//                 [driver_id, otp, expiresAt]
//             );
//         }

//         return res.status(200).json({
//             success: true,
//             message: "Login successful",
//             data: {
//                 role: "DRIVER",
//                 Driver,
//                 accessToken,
//                 refreshToken
//             }
//         });

//     } catch (error) {
//         console.error(error);
//         return res.status(500).json({
//             success: false,
//             message: "Internal Server Error"
//         });
//     }
// };

// changed at 9-4-2026 for otp 

const registerDriver = async (req, res) => {
    try {

        // Check Validation Errors
        const errors = validationResult(req);

        if (!errors.isEmpty()) {
            return res.status(400).json({
                success: false,
                errors: errors.array()
            });
        }

        const {
            full_name,
            email,
            phone,
            password,
            profile_image,
            license_number,
            aadhaar_number,
            pan_number
        } = req.body;


        // Execute Stored Procedure
        const result = await pool.query(
            `
      CALL public.register_driver(
        $1,  -- full_name
        $2,  -- email
        $3,  -- phone
        $4,  -- password
        $5,  -- profile_image
        $6,  -- license_number
        $7,  -- aadhaar_number
        $8,  -- pan_number
        NULL
      )
      `,
            [
                full_name,
                email,
                phone,
                password,
                profile_image || null,
                license_number,
                aadhaar_number || null,
                pan_number || null
            ]
        );


        // Check Procedure Response
        if (
            !result.rows ||
            result.rows.length === 0
        ) {
            return res.status(400).json({
                success: false,
                message: "Unable to register driver"
            });
        }


        const response = result.rows[0].p_response;


        // Procedure Failed
        if (!response.success) {
            return res.status(400).json({
                success: false,
                message: response.message
            });
        }


        // Get Driver ID
        const driver_id = response.data.driver_id;


        // Generate OTP
        const otp = generateOTP();


        // OTP valid for 10 minutes
        const expiresAt = new Date(
            Date.now() + 10 * 60 * 1000
        );


        // Store OTP
        await pool.query(
            `
      INSERT INTO public.driver_otps
      (
        driver_id,
        otp,
        expires_at
      )
      VALUES
      (
        $1,
        $2,
        $3
      )
      `,
            [
                driver_id,
                otp,
                expiresAt
            ]
        );

        // ✅ NEW: Send OTP via email (fire-and-forget)
        try {
            await sendOtpEmail({
                toEmail: email,
                toName: full_name,
                otpCode: otp,
                purpose: "registration",
            });
        } catch (e) {
            console.error("OTP email send error (non-blocking):", e?.message);
        }


        // Registration Successful
        return res.status(201).json({
            success: true,
            message: response.message,
            data: response.data
        });


    } catch (error) {

        console.error("Register Driver Error:", error);

        return res.status(500).json({
            success: false,
            message: "Internal Server Error"
        });

    }
};

// const updateDriverProfile = async (req, res) => {
//     try {

//         // Check Validation Errors
//         const errors = validationResult(req);

//         if (!errors.isEmpty()) {
//             return res.status(400).json({
//                 success: false,
//                 errors: errors.array()
//             });
//         }

//         // Driver ID from JWT
//         const driverId = req.user.userId;

//         const {
//             full_name,
//             email,
//             phone,
//             profile_image,
//             license_number,
//             aadhaar_number,
//             pan_number
//         } = req.body;

//         // Execute Stored Procedure
//         const result = await pool.query(
//             `
//             CALL public.update_driver_profile(
//                 $1,  -- driver_id
//                 $2,  -- full_name
//                 $3,  -- email
//                 $4,  -- phone
//                 $5,  -- profile_image
//                 $6,  -- license_number
//                 $7,  -- aadhaar_number
//                 $8,  -- pan_number
//                 NULL
//             )
//             `,
//             [
//                 driverId,
//                 full_name,
//                 email,
//                 phone,
//                 profile_image || null,
//                 license_number,
//                 aadhaar_number || null,
//                 pan_number || null
//             ]
//         );

//         // Check Procedure Response
//         if (
//             !result.rows ||
//             result.rows.length === 0
//         ) {
//             return res.status(400).json({
//                 success: false,
//                 message: "Unable to update driver profile"
//             });
//         }

//         const response = result.rows[0].p_response;

//         // Procedure Failed
//         if (!response.success) {
//             return res.status(400).json({
//                 success: false,
//                 message: response.message
//             });
//         }

//         // Success
//         return res.status(200).json({
//             success: true,
//             message: response.message,
//             data: response.data
//         });

//     } catch (error) {

//         console.error(
//             "Update Driver Profile Error:",
//             error
//         );

//         return res.status(500).json({
//             success: false,
//             message: "Internal Server Error"
//         });

//     }
// };

const updateDriverProfile = async (req, res) => {
    try {
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
            return res.status(400).json({
                success: false,
                errors: errors.array(),
            });
        }

        const driverId = req.user.userId;

        const {
            full_name,
            email,
            phone,
            profile_image,
            license_number,
            aadhaar_number,
            pan_number,
            address,
            city,
            gender,
            dob,
        } = req.body;

        // Validate DOB if provided
        let dobValue = null;
        if (dob && String(dob).trim()) {
            const d = new Date(dob);
            if (isNaN(d.getTime())) {
                return res.status(400).json({
                    success: false,
                    message: "Invalid date of birth",
                });
            }
            dobValue = d.toISOString().slice(0, 10); // YYYY-MM-DD
        }

        const result = await pool.query(
            `UPDATE public.drivers
                SET full_name       = $1,
                    email           = $2,
                    phone           = $3,
                    profile_image   = $4,
                    license_number  = $5,
                    aadhaar_number  = $6,
                    pan_number      = $7,
                    address         = $8,
                    city            = $9,
                    gender          = $10,
                    dob             = $11,
                    updated_at      = CURRENT_TIMESTAMP
              WHERE id = $12
              RETURNING
                    id, full_name, email, phone, profile_image,
                    address, city, gender, dob,
                    license_number, aadhaar_number, pan_number,
                    is_online, is_available, is_blocked,
                    rating, total_rides, verification_status`,
            [
                full_name,
                email,
                phone,
                profile_image || null,
                license_number,
                aadhaar_number || null,
                pan_number || null,
                address || null,
                city || null,
                gender || null,
                dobValue,
                driverId,
            ]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Driver not found",
            });
        }

        return res.status(200).json({
            success: true,
            message: "Driver profile updated",
            data: result.rows[0],
        });
    } catch (error) {
        console.error("Update Driver Profile Error:", error);

        // Handle unique constraint on email/phone
        if (error.code === "23505") {
            const field = error.constraint?.includes("email") ? "email" : "phone";
            return res.status(409).json({
                success: false,
                message: `This ${field} is already in use`,
                field,
            });
        }

        return res.status(500).json({
            success: false,
            message: error.message,
        });
    }
};

const acceptRide = async (req, res) => {
    try {

        const errors = validationResult(req);

        if (!errors.isEmpty()) {
            return res.status(400).json({
                success: false,
                errors: errors.array()
            });
        }

        const {
            ride_id,
            vehicle_id
        } = req.body;

        // From JWT token
        const driver_id = req.user.userId;



        const result = await pool.query(`CALL public.accept_ride($1,$2,$3,NULL)`,
            [
                ride_id,
                driver_id,
                vehicle_id
            ]
        );

        if (
            !result.rows ||
            result.rows.length === 0
        ) {
            return res.status(400).json({
                success: false,
                message: "Unable to accept ride"
            });
        }

        const response = result.rows[0].p_response;

        if (!response.success) {
            return res.status(400).json({
                success: false,
                message: response.message
            });
        }

        emitRideAccepted(
            response.data.user_id,
            {
                ride_id,
                driver_id,
                vehicle_id
            }
        );

        // ✅ NEW: notify other drivers that this ride was taken
        try {
            const { getIO } = require("../../sockets/index.js");
            const io = getIO();
            io.emit("ride_taken", {
                rideId: Number(ride_id),
                ride_id: Number(ride_id),
                takenBy: Number(driver_id),
            });
            console.log(`📤 ride_taken broadcast for ride ${ride_id}`);
        } catch (e) {
            console.log("ride_taken emit error:", e.message);
        }

        return res.status(200).json({
            success: true,
            message: response.message
        });



    } catch (error) {

        console.error(error);

        return res.status(500).json({
            success: false,
            message: "Internal Server Error"
        });

    }
};

// const startRide = async (req, res) => {
//     try {
//         const errors = validationResult(req);
//         if (!errors.isEmpty()) {
//             return res.status(400).json({
//                 success: false,
//                 errors: errors.array()
//             });
//         }

//         const { ride_id } = req.body;
//         const result = await pool.query(
//             `
//       CALL public.start_ride(
//         $1,
//         NULL
//       )
//       `,
//             [ride_id]
//         );

//         if (
//             !result.rows ||
//             result.rows.length === 0
//         ) {
//             return res.status(400).json({
//                 success: false,
//                 message: "Unable to start ride"
//             });
//         }

//         const response = result.rows[0].p_response;

//         if (!response.success) {
//             return res.status(400).json({
//                 success: false,
//                 message: response.message
//             });
//         }

//         emitRideStarted(
//             response.data.user_id,
//             response.data
//         );


//         return res.status(200).json({
//             success: true,
//             message: response.message,
//             data: {
//                 ride_id: response.data.ride_id,
//                 ride_status: response.data.ride_status,
//                 started_at: response.data.started_at
//             }
//         });


//     } catch (error) {

//         console.error(error);

//         return res.status(500).json({
//             success: false,
//             message: error.message
//         });

//     }
// };

const startRide = async (req, res) => {
    try {
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
            return res.status(400).json({
                success: false,
                errors: errors.array()
            });
        }

        const { ride_id, otp } = req.body;
        const driver_id = req.user.userId;

        // =====================================================
        // 1. Fetch ride + verify ownership + OTP
        // =====================================================
        const rideRes = await pool.query(
            `SELECT id, user_id, driver_id, ride_status, ride_otp
       FROM public.rides
       WHERE id = $1`,
            [ride_id]
        );

        if (rideRes.rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Ride not found"
            });
        }

        const ride = rideRes.rows[0];

        // Ride must be assigned to this driver
        if (ride.driver_id !== driver_id) {
            return res.status(403).json({
                success: false,
                message: "This ride is not assigned to you"
            });
        }

        // Ride must be in ARRIVED state
        if (ride.ride_status !== "ARRIVED") {
            return res.status(400).json({
                success: false,
                message: `Cannot start ride. Current status is ${ride.ride_status}`
            });
        }

        // OTP must match
        if (!otp || String(ride.ride_otp) !== String(otp).trim()) {
            return res.status(400).json({
                success: false,
                message: "Incorrect OTP. Please check with the customer."
            });
        }

        // =====================================================
        // 2. Call the SP to actually start the ride
        // =====================================================
        const result = await pool.query(
            `CALL public.start_ride($1, NULL)`,
            [ride_id]
        );

        if (!result.rows || result.rows.length === 0) {
            return res.status(400).json({
                success: false,
                message: "Unable to start ride"
            });
        }

        const response = result.rows[0].p_response;

        if (!response.success) {
            return res.status(400).json({
                success: false,
                message: response.message
            });
        }

        // =====================================================
        // 3. Emit socket event to customer
        // =====================================================
        emitRideStarted(
            response.data.user_id,
            response.data
        );

        return res.status(200).json({
            success: true,
            message: response.message,
            data: {
                ride_id: response.data.ride_id,
                ride_status: response.data.ride_status,
                started_at: response.data.started_at
            }
        });

    } catch (error) {
        console.error(error);
        return res.status(500).json({
            success: false,
            message: error.message
        });
    }
};


// const completeRide = async (req, res) => {
//     try {
//         const errors = validationResult(req);

//         if (!errors.isEmpty()) {
//             return res.status(400).json({
//                 success: false,
//                 errors: errors.array()
//             });
//         }

//         const { ride_id } = req.body;

//         // =====================================================
//         // 1. Call SP to complete the ride
//         // =====================================================
//         const result = await pool.query(
//             `CALL public.complete_ride($1, NULL)`,
//             [ride_id]
//         );

//         if (!result.rows || result.rows.length === 0) {
//             return res.status(400).json({
//                 success: false,
//                 message: "Unable to complete ride"
//             });
//         }

//         const response = result.rows[0].p_response;

//         if (!response.success) {
//             return res.status(400).json({
//                 success: false,
//                 message: response.message
//             });
//         }

//         // =====================================================
//         // 2. ✅ If Wallet ride → debit now (inside this handler)
//         // =====================================================
//         const rideRes = await pool.query(
//             `SELECT id, user_id, driver_id, final_amount, payment_method, payment_status
//              FROM public.rides
//              WHERE id = $1`,
//             [ride_id]
//         );

//         const ride = rideRes.rows[0];

//         if (ride && ride.payment_method === "Wallet" && ride.payment_status !== "PAID") {
//             const client = await pool.connect();
//             try {
//                 await client.query("BEGIN");

//                 // Lock user row
//                 const userRes = await client.query(
//                     `SELECT wallet_balance FROM public.users WHERE id = $1 FOR UPDATE`,
//                     [ride.user_id]
//                 );

//                 const balance = Number(userRes.rows[0]?.wallet_balance || 0);
//                 const fare = Number(ride.final_amount);

//                 if (balance >= fare) {
//                     const newBalance = balance - fare;

//                     // Debit transaction
//                     await client.query(
//                         `INSERT INTO public.wallet_transactions
//                            (user_id, type, amount, description, created_at)
//                          VALUES ($1, 'DEBIT', $2, $3, CURRENT_TIMESTAMP)`,
//                         [ride.user_id, fare, `Ride #${ride.id} payment`]
//                     );

//                     // Update balance
//                     await client.query(
//                         `UPDATE public.users SET wallet_balance = $1 WHERE id = $2`,
//                         [newBalance, ride.user_id]
//                     );

//                     // Mark ride paid
//                     await client.query(
//                         `UPDATE public.rides
//                          SET payment_status = 'PAID', updated_at = NOW()
//                          WHERE id = $1`,
//                         [ride.id]
//                     );

//                     // Log in payments table
//                     await client.query(
//                         `INSERT INTO public.payments
//                            (ride_id, user_id, amount, currency,
//                             payment_gateway, payment_method,
//                             payment_status, paid_at, updated_at)
//                          VALUES ($1, $2, $3, 'INR', NULL, 'WALLET', 'CAPTURED', NOW(), NOW())`,
//                         [ride.id, ride.user_id, fare]
//                     );

//                     ride.payment_status = "PAID";
//                     console.log(`✅ Wallet debited ₹${fare} for ride ${ride.id}`);
//                 } else {
//                     // Insufficient — leave PENDING
//                     console.log(
//                         `⚠️ Wallet insufficient for ride ${ride.id}: need ₹${fare}, have ₹${balance}`
//                     );
//                 }

//                 await client.query("COMMIT");
//             } catch (walletErr) {
//                 await client.query("ROLLBACK").catch(() => { });
//                 console.error("Wallet debit error:", walletErr);
//                 // Don't fail the whole request — ride is completed
//             } finally {
//                 client.release();
//             }
//         }

//         // =====================================================
//         // 3. Emit ride_completed (as before) — with payment_status included
//         // =====================================================
//         emitRideCompleted(
//             response.data.user_id,
//             {
//                 ...response.data,
//                 payment_status: ride?.payment_status || response.data.payment_status || "PENDING",
//                 payment_method: ride?.payment_method || response.data.payment_method,
//             }
//         );

//         return res.status(200).json({
//             success: true,
//             message: response.message,
//             data: {
//                 ...response.data,
//                 payment_status: ride?.payment_status || response.data.payment_status || "PENDING",
//                 payment_method: ride?.payment_method || response.data.payment_method,
//             },
//         });

//     } catch (error) {
//         console.error(error);
//         return res.status(500).json({
//             success: false,
//             message: error.message
//         });
//     }
// };

const completeRide = async (req, res) => {
    try {
        const errors = validationResult(req);

        if (!errors.isEmpty()) {
            return res.status(400).json({
                success: false,
                errors: errors.array()
            });
        }

        const { ride_id } = req.body;

        // =====================================================
        // 1. Call SP to complete the ride
        // =====================================================
        const result = await pool.query(
            `CALL public.complete_ride($1, NULL)`,
            [ride_id]
        );

        if (!result.rows || result.rows.length === 0) {
            return res.status(400).json({
                success: false,
                message: "Unable to complete ride"
            });
        }

        const response = result.rows[0].p_response;

        if (!response.success) {
            return res.status(400).json({
                success: false,
                message: response.message
            });
        }

        // =====================================================
        // 2. ✅ Financial processing: Wallet debit/credit & Cash commission
        // =====================================================
        const rideRes = await pool.query(
            `SELECT id, user_id, driver_id, pickup_address, drop_address,
                    pickup_latitude, pickup_longitude, drop_latitude, drop_longitude,
                    distance, estimated_time,
                    fare_amount, commission_amount, net_amount, final_amount, payment_method, payment_status
             FROM public.rides
             WHERE id = $1`,
            [ride_id]
        );

        const ride = rideRes.rows[0];

        if (ride) {
            const finalAmount = Number(ride.final_amount || 0);
            let commission = Number(ride.commission_amount || 0);
            let netAmount = Number(ride.net_amount || 0);

            if (commission <= 0 || netAmount <= 0) {
                const mode = detectPricingMode(ride);
                commission = await calculateCommissionFromDb(pool, finalAmount > 0 ? finalAmount : 50, mode);
                netAmount = Math.max(0, Number((finalAmount - commission).toFixed(2)));
            }

            // Case A: Wallet Payment (Customer debited final_amount, Driver credited net_amount)
            if (ride.payment_method === "Wallet" && ride.payment_status !== "PAID") {
                const client = await pool.connect();
                try {
                    await client.query("BEGIN");

                    // Lock user row
                    const userRes = await client.query(
                        `SELECT wallet_balance FROM public.users WHERE id = $1 FOR UPDATE`,
                        [ride.user_id]
                    );

                    const balance = Number(userRes.rows[0]?.wallet_balance || 0);

                    if (balance >= finalAmount) {
                        const newBalance = balance - finalAmount;

                        // Debit user transaction
                        await client.query(
                            `INSERT INTO public.wallet_transactions
                               (user_id, type, amount, description, created_at)
                             VALUES ($1, 'DEBIT', $2, $3, CURRENT_TIMESTAMP)`,
                            [ride.user_id, finalAmount, `Ride #${ride.id} payment`]
                        );

                        // Update user balance
                        await client.query(
                            `UPDATE public.users SET wallet_balance = $1 WHERE id = $2`,
                            [newBalance, ride.user_id]
                        );

                        // Mark ride paid
                        await client.query(
                            `UPDATE public.rides
                             SET payment_status = 'PAID', updated_at = NOW()
                             WHERE id = $1`,
                            [ride.id]
                        );

                        // Log in payments table
                        await client.query(
                            `INSERT INTO public.payments
                               (ride_id, user_id, amount, currency,
                                payment_gateway, payment_method,
                                payment_status, paid_at, updated_at)
                             VALUES ($1, $2, $3, 'INR', NULL, 'WALLET', 'CAPTURED', NOW(), NOW())`,
                            [ride.id, ride.user_id, finalAmount]
                        );

                        ride.payment_status = "PAID";
                        console.log(`✅ User wallet debited ₹${finalAmount} for ride #${ride.id}`);

                        // Credit net earning to driver's wallet
                        if (ride.driver_id && netAmount > 0) {
                            const driverRes = await client.query(
                                `SELECT wallet_balance FROM public.drivers WHERE id = $1 FOR UPDATE`,
                                [ride.driver_id]
                            );
                            if (driverRes.rows.length > 0) {
                                const driverBal = Number(driverRes.rows[0].wallet_balance || 0);
                                const newDriverBal = driverBal + netAmount;
                                await client.query(
                                    `UPDATE public.drivers SET wallet_balance = $1, updated_at = NOW() WHERE id = $2`,
                                    [newDriverBal, ride.driver_id]
                                );
                                await client.query(
                                    `INSERT INTO public.driver_wallet_transactions
                                       (driver_id, type, amount, balance_after, ride_id, description, created_at)
                                     VALUES ($1, 'CREDIT', $2, $3, $4, $5, NOW())`,
                                    [
                                        ride.driver_id,
                                        netAmount,
                                        newDriverBal,
                                        ride.id,
                                        `Earnings for ride #${ride.id}`
                                    ]
                                ).catch((txErr) => console.warn("driver_wallet_transactions insert warning:", txErr.message));
                                console.log(`✅ Driver ${ride.driver_id} credited ₹${netAmount} for ride #${ride.id}`);
                            }
                        }
                    } else {
                        console.log(
                            `⚠️ Wallet insufficient for ride ${ride.id}: need ₹${finalAmount}, have ₹${balance}`
                        );
                    }

                    await client.query("COMMIT");
                } catch (walletErr) {
                    await client.query("ROLLBACK").catch(() => { });
                    console.error("Wallet debit/credit error:", walletErr);
                } finally {
                    client.release();
                }
            }

            // Case B: Cash Payment (Customer pays cash in hand, Platform debits commission from driver wallet)
            // else if (ride.payment_method === "Cash") {
            //     const client = await pool.connect();
            //     try {
            //         await client.query("BEGIN");

            //         const existingTx = await client.query(
            //             `SELECT id FROM public.driver_wallet_transactions 
            //              WHERE ride_id = $1 AND type = 'COMMISSION' LIMIT 1`,
            //             [ride.id]
            //         ).catch(() => ({ rows: [] }));

            //         if (existingTx.rows.length === 0 && ride.driver_id && commission > 0) {
            //             const driverRes = await client.query(
            //                 `SELECT wallet_balance FROM public.drivers WHERE id = $1 FOR UPDATE`,
            //                 [ride.driver_id]
            //             );
            //             if (driverRes.rows.length > 0) {
            //                 const driverBal = Number(driverRes.rows[0].wallet_balance || 0);
            //                 const newDriverBal = driverBal - commission;
            //                 await client.query(
            //                     `UPDATE public.drivers SET wallet_balance = $1, updated_at = NOW() WHERE id = $2`,
            //                     [newDriverBal, ride.driver_id]
            //                 );
            //                 await client.query(
            //                     `INSERT INTO public.driver_wallet_transactions
            //                        (driver_id, type, amount, balance_after, ride_id, description, created_at)
            //                      VALUES ($1, 'COMMISSION', $2, $3, $4, $5, NOW())`,
            //                     [
            //                         ride.driver_id,
            //                         commission,
            //                         newDriverBal,
            //                         ride.id,
            //                         `Platform commission for cash ride #${ride.id}`
            //                     ]
            //                 ).catch((txErr) => console.warn("driver_wallet_transactions insert warning:", txErr.message));
            //                 console.log(`✅ Driver ${ride.driver_id} debited ₹${commission} commission for cash ride #${ride.id}`);
            //             }
            //         }

            //         await client.query(
            //             `UPDATE public.rides SET payment_status = 'PAID', updated_at = NOW() WHERE id = $1`,
            //             [ride.id]
            //         );
            //         ride.payment_status = "PAID";

            //         await client.query("COMMIT");
            //     } catch (cashErr) {
            //         await client.query("ROLLBACK").catch(() => { });
            //         console.error("Cash ride commission debit error:", cashErr);
            //     } finally {
            //         client.release();
            //     }
            // }
        }

        // =====================================================
        // 3. Emit ride_completed (as before) — with payment_status included
        // =====================================================
        emitRideCompleted(
            response.data.user_id,
            {
                ...response.data,
                payment_status: ride?.payment_status || response.data.payment_status || "PENDING",
                payment_method: ride?.payment_method || response.data.payment_method,
            }
        );

        return res.status(200).json({
            success: true,
            message: response.message,
            data: {
                ...response.data,
                payment_status: ride?.payment_status || response.data.payment_status || "PENDING",
                payment_method: ride?.payment_method || response.data.payment_method,
            },
        });

    } catch (error) {
        console.error(error);
        return res.status(500).json({
            success: false,
            message: error.message
        });
    }
};

const updateDriverLocation = async (req, res) => {
    try {
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
            return res.status(400).json({
                success: false,
                errors: errors.array()
            });
        }
        const driver_id = req.user.userId;
        const {
            latitude,
            longitude,
            heading = 0,
            speed = 0
        } = req.body;

        const result = await pool.query(
            `
      CALL public.update_driver_location(
        $1,
        $2,
        $3,
        $4,
        $5,
        NULL
      )
      `,
            [
                driver_id,
                latitude,
                longitude,
                heading,
                speed
            ]
        );

        if (
            !result.rows ||
            result.rows.length === 0
        ) {
            return res.status(400).json({
                success: false,
                message: "Unable to update driver location"
            });
        }

        const response = result.rows[0].p_response;

        if (!response.success) {
            return res.status(400).json({
                success: false,
                message: response.message
            });
        }

        emitDriverLocation(
            response.data.user_id,
            {
                latitude,
                longitude,
                heading,
                speed
            }
        );

        return res.status(200).json({
            success: true,
            message: response.message,
            data: response.data
        });


    } catch (error) {

        console.error(error);

        return res.status(500).json({
            success: false,
            message: error.message
        });

    }
};

const getDriverEarnings = async (req, res) => {
    try {

        const driver_id = req.user.userId;

        const result = await pool.query(
            `
      CALL public.get_driver_earnings(
        $1,
        NULL
      )
      `,
            [driver_id]
        );

        if (
            !result.rows ||
            result.rows.length === 0
        ) {
            return res.status(400).json({
                success: false,
                message: "Unable to fetch earnings"
            });
        }

        const response = result.rows[0].p_response;

        if (!response.success) {
            return res.status(400).json({
                success: false,
                message: response.message
            });
        }

        return res.status(200).json({
            success: true,
            message: response.message,
            data: response.data
        });

    } catch (error) {

        console.error(error);

        return res.status(500).json({
            success: false,
            message: error.message
        });

    }
};

const verifyDriverOTP = async (req, res) => {
    try {

        // Check Validation Errors
        const errors = validationResult(req);

        if (!errors.isEmpty()) {
            return res.status(400).json({
                success: false,
                errors: errors.array()
            });
        }

        const {
            driver_id,
            otp
        } = req.body;

        // Execute Stored Procedure
        const result = await pool.query(
            `
      CALL public.verify_driver_otp(
        $1,  -- driver_id
        $2,  -- otp
        NULL
      )
      `,
            [
                driver_id,
                otp
            ]
        );

        // No response from SP
        if (!result.rows || result.rows.length === 0) {
            return res.status(400).json({
                success: false,
                message: "Unable to verify driver OTP"
            });
        }

        const response = result.rows[0].p_response;


        // SP returned failure
        if (!response.success) {
            return res.status(400).json({
                success: false,
                message: response.message
            });
        }

        // ✅ NEW: session token for OTP-login path too
        const sessionToken = crypto.randomUUID();
        const deviceLabel = String(req.headers["x-device-label"] || "").slice(0, 200) || null;

        await pool.query(
            `UPDATE public.drivers
               SET session_token = $1,
                   session_device = $2,
                   session_updated_at = CURRENT_TIMESTAMP
             WHERE id = $3`,
            [sessionToken, deviceLabel, response.data.driver_id]
        );


        // // Access Token
        const accessToken = jwt.sign(
            {
                userId: response.data.driver_id,
                fullName: response.data.full_name
            },
            process.env.JWT_ACCESS_SECRET,
            {
                expiresIn: "15m"
            }
        );
        // // Refresh Token
        const refreshToken = jwt.sign(
            {
                userId: response.data.driver_id
            },
            process.env.JWT_REFRESH_SECRET,
            {
                expiresIn: "7d"
            }
        );

        return res.status(200).json({
            success: true,
            message: "Login successful",
            data: {
                role: "DRIVER",
                response,
                accessToken,
                refreshToken,
                sessionToken
            }
        });

    } catch (error) {

        console.error("Verify Driver OTP Error:", error);

        return res.status(500).json({
            success: false,
            message: "Internal Server Error"
        });

    }
};

const uploadDriverDocument = async (req, res) => {
    try {
        // const driverId = req.user.userId;
        const driverId = req.user.userId;
        console.log("driverIddriverId", driverId);

        const { document_type } = req.body;

        if (!req.file) {
            return res.status(400).json({
                success: false,
                message: "Document file is required",
            });
        }

        const allowedDocuments = {
            DRIVER_PHOTO: "driver_photo",
            DRIVING_LICENSE: "driving_license",
            ADDRESS_PROOF: "address_proof",
            PAN_CARD: "pan_card",
            EPIC_CARD: "epic_card",
            VEHICLE_RC: "vehicle_rc",
            VEHICLE_FITNESS_CERTIFICATE: "vehicle_fitness_certificate",
            TAXI_PERMIT: "taxi_permit",
        };

        const column = allowedDocuments[document_type];

        if (!column) {
            return res.status(400).json({
                success: false,
                message: "Invalid document type",
            });
        }

        const fileUrl = `/uploads/driver-documents/${req.file.filename}`;

        const query = `
      INSERT INTO public.driver_documents
      (
        driver_id,
        ${column},
        verification_status,
        rejection_reason,
        updated_at
      )
      VALUES
      ($1, $2, 'PENDING', NULL, CURRENT_TIMESTAMP)

      ON CONFLICT (driver_id)
      DO UPDATE SET
        ${column} = EXCLUDED.${column},
        verification_status = 'PENDING',
        rejection_reason = NULL,
        verified_by = NULL,
        verified_at = NULL,
        updated_at = CURRENT_TIMESTAMP

      RETURNING *;
    `;

        const result = await pool.query(query, [
            driverId,
            fileUrl,
        ]);


        return res.status(200).json({
            success: true,
            message: "Document uploaded successfully",
            data: {
                driver_id: driverId,
                document_type,
                file_name: req.file.originalname,
                mime_type: req.file.mimetype,
                file_size: req.file.size,
                file_url: fileUrl,
                verification_status: "PENDING",
            },
        });

    } catch (error) {
        console.error("Upload Driver Document Error:", error);

        return res.status(500).json({
            success: false,
            message: "Failed to upload document",
            error: error.message,
        });
    }
};

// const getDriverDocumentStatus = async (req, res) => {
//     try {
//         const driverId = req.user.userId;

//         const query = `
//             SELECT
//                 driver_id,
//                 driver_photo,
//                 driving_license,
//                 address_proof,
//                 pan_card,
//                 epic_card,
//                 vehicle_rc,
//                 vehicle_fitness_certificate,
//                 taxi_permit,
//                 verification_status
//             FROM public.driver_documents
//             WHERE driver_id = $1
//         `;

//         const result = await pool.query(query, [driverId]);
//         // Driver has never uploaded any document
//         if (result.rows.length === 0) {

//             return res.status(200).json({
//                 success: true,
//                 documentsUploaded: false,
//                 allDocumentsUploaded: false,
//                 message: "Please upload your documents.",
//                 data: {
//                     driver_id: driverId,
//                     uploaded: [],
//                     missing: [
//                         "DRIVER_PHOTO",
//                         "DRIVING_LICENSE",
//                         "ADDRESS_PROOF",
//                         "PAN_CARD",
//                         "EPIC_CARD",
//                         "VEHICLE_RC",
//                         "VEHICLE_FITNESS_CERTIFICATE",
//                         "TAXI_PERMIT"
//                     ]
//                 }
//             });
//         }

//         const documents = result.rows[0];

//         const documentMap = {
//             DRIVER_PHOTO: documents.driver_photo,
//             DRIVING_LICENSE: documents.driving_license,
//             ADDRESS_PROOF: documents.address_proof,
//             PAN_CARD: documents.pan_card,
//             EPIC_CARD: documents.epic_card,
//             VEHICLE_RC: documents.vehicle_rc,
//             VEHICLE_FITNESS_CERTIFICATE:
//                 documents.vehicle_fitness_certificate,
//             TAXI_PERMIT: documents.taxi_permit
//         };

//         const uploaded = [];
//         const missing = [];

//         Object.entries(documentMap).forEach(([type, file]) => {
//             if (
//                 file !== null &&
//                 file !== undefined &&
//                 file !== ""
//             ) {
//                 uploaded.push(type);
//             } else {
//                 missing.push(type);
//             }
//         });


//         return res.status(200).json({
//             success: true,

//             // At least one document is uploaded
//             documentsUploaded: uploaded.length > 0,

//             // Every required document is uploaded
//             allDocumentsUploaded: missing.length === 0,

//             message:
//                 missing.length === 0
//                     ? "All documents uploaded."
//                     : "Please upload the remaining documents.",

//             data: {
//                 driver_id: driverId,
//                 uploaded,
//                 missing,
//                 verification_status:
//                     documents.verification_status
//             }
//         });

//     } catch (error) {
//         console.error(
//             "❌ Get Driver Document Status Error:",
//             error
//         );

//         return res.status(500).json({
//             success: false,
//             message: "Failed to check document status"
//         });
//     }
// };


const getDriverDocumentStatus = async (req, res) => {
    try {
        const driverId = req.user.userId;

        const query = `
      SELECT
        driver_id,
        driver_photo,
        driving_license,
        address_proof,
        pan_card,
        epic_card,
        vehicle_rc,
        vehicle_fitness_certificate,
        taxi_permit,
        verification_status,
        rejection_reason
      FROM public.driver_documents
      WHERE driver_id = $1
    `;

        const result = await pool.query(query, [driverId]);

        // ✅ Required documents (EPIC_CARD removed)
        const requiredDocs = [
            "DRIVER_PHOTO",
            "DRIVING_LICENSE",
            "ADDRESS_PROOF",
            "PAN_CARD",
            "VEHICLE_RC",
            "VEHICLE_FITNESS_CERTIFICATE",
            "TAXI_PERMIT",
        ];

        // ✅ Optional documents (tracked but not required)
        const optionalDocs = ["EPIC_CARD"];

        // Driver has never uploaded any document
        if (result.rows.length === 0) {
            return res.status(200).json({
                success: true,
                documentsUploaded: false,
                allDocumentsUploaded: false,
                message: "Please upload your documents.",
                data: {
                    driver_id: driverId,
                    uploaded: [],
                    missing: [...requiredDocs],
                    optional_missing: [...optionalDocs],
                    required: requiredDocs,
                    optional: optionalDocs,
                    documents: {},
                    rejection_reason: null,
                },
            });
        }

        const documents = result.rows[0];

        // EPIC_CARD is optional
        const requiredDocumentMap = {
            DRIVER_PHOTO: documents.driver_photo,
            DRIVING_LICENSE: documents.driving_license,
            ADDRESS_PROOF: documents.address_proof,
            PAN_CARD: documents.pan_card,
            VEHICLE_RC: documents.vehicle_rc,
            VEHICLE_FITNESS_CERTIFICATE: documents.vehicle_fitness_certificate,
            TAXI_PERMIT: documents.taxi_permit,
        };

        const allDocumentMap = {
            ...requiredDocumentMap,
            EPIC_CARD: documents.epic_card,
        };

        const uploaded = [];
        const missing = [];        // required but missing
        const optionalMissing = []; // optional but missing

        // Check required
        requiredDocs.forEach((type) => {
            const file = allDocumentMap[type];
            if (file !== null && file !== undefined && file !== "") {
                uploaded.push(type);
            } else {
                missing.push(type);
            }
        });

        // Check optional — mark as uploaded if present, but don't fail if missing
        optionalDocs.forEach((type) => {
            const file = allDocumentMap[type];
            if (file !== null && file !== undefined && file !== "") {
                uploaded.push(type);
            } else {
                optionalMissing.push(type);
            }
        });

        return res.status(200).json({
            success: true,

            // At least one document is uploaded
            documentsUploaded: uploaded.length > 0,

            // ✅ Every REQUIRED document is uploaded (EPIC card ignored)
            allDocumentsUploaded: missing.length === 0,

            message:
                missing.length === 0
                    ? "All required documents uploaded."
                    : "Please upload the remaining documents.",

            data: {
                driver_id: driverId,
                uploaded,
                missing,
                optional_missing: optionalMissing,
                required: requiredDocs,
                optional: optionalDocs,
                verification_status: documents.verification_status,
                rejection_reason: documents.rejection_reason || null,
                documents: allDocumentMap,
            },
        });
    } catch (error) {
        console.error("❌ Get Driver Document Status Error:", error);
        return res.status(500).json({
            success: false,
            message: "Failed to check document status",
        });
    }
};

const upsertVehicleDetails = async (req, res) => {
    try {
        const driverId = req.user.userId;
        const {
            vehicle_type,
            vehicle_brand,
            vehicle_model,
            vehicle_number,
            vehicle_color,
            seating_capacity,
            manufacturing_year,
        } = req.body;

        if (!vehicle_number || !vehicle_type) {
            return res.status(400).json({
                success: false,
                message: "vehicle_number and vehicle_type are required",
            });
        }

        const normalizedNumber = vehicle_number.replace(/\s+/g, "").toUpperCase();

        const query = `
      INSERT INTO public.vehicles
        (driver_id, vehicle_type, vehicle_brand, vehicle_model, vehicle_number,
         vehicle_color, seating_capacity, manufacturing_year,
         is_verified, created_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,false, CURRENT_TIMESTAMP)
      ON CONFLICT (driver_id)
      DO UPDATE SET
        vehicle_type       = EXCLUDED.vehicle_type,
        vehicle_brand      = EXCLUDED.vehicle_brand,
        vehicle_model      = EXCLUDED.vehicle_model,
        vehicle_number     = EXCLUDED.vehicle_number,
        vehicle_color      = EXCLUDED.vehicle_color,
        seating_capacity   = EXCLUDED.seating_capacity,
        manufacturing_year = EXCLUDED.manufacturing_year,
        is_verified        = false
      RETURNING *;
    `;

        const values = [
            driverId,
            vehicle_type,
            vehicle_brand || null,
            vehicle_model || null,
            normalizedNumber,
            vehicle_color || null,
            seating_capacity ? parseInt(seating_capacity, 10) : null,
            manufacturing_year ? parseInt(manufacturing_year, 10) : null,
        ];

        const result = await pool.query(query, values);

        return res.status(200).json({
            success: true,
            message: "Vehicle details saved successfully",
            data: result.rows[0],
        });
    } catch (error) {
        console.error("Upsert Vehicle Error:", error);

        if (error.code === "23505" && error.constraint?.includes("vehicle_number")) {
            return res.status(409).json({
                success: false,
                message: "This vehicle number is already registered",
            });
        }

        return res.status(500).json({
            success: false,
            message: "Failed to save vehicle details",
            error: error.message,
        });
    }
};

const getVehicleDetails = async (req, res) => {
    try {
        const driverId = req.user.userId;
        const result = await pool.query(
            `SELECT * FROM public.vehicles WHERE driver_id = $1`,
            [driverId]
        );

        if (result.rows.length === 0) {
            return res.status(200).json({
                success: true,
                data: null,
                message: "No vehicle details found",
            });
        }

        return res.status(200).json({
            success: true,
            data: result.rows[0],
        });
    } catch (error) {
        console.error("Get Vehicle Error:", error);
        return res.status(500).json({
            success: false,
            message: "Failed to fetch vehicle details",
        });
    }
};

const upsertBankDetails = async (req, res) => {
    try {
        const driverId = req.user.userId;
        const {
            account_holder_name,
            bank_name,
            account_number,
            ifsc_code,
            branch_name,
            upi_id,
        } = req.body;

        const cleanAccount = String(account_number).trim();
        const cleanIfsc = ifsc_code.trim().toUpperCase();
        const cleanUpi = upi_id && upi_id.trim() ? upi_id.trim() : null;
        const cleanBranch =
            branch_name && branch_name.trim() ? branch_name.trim() : null;

        // 1. Duplicate account number across other drivers
        const dupAccount = await pool.query(
            `SELECT driver_id FROM public.driver_bank_details
       WHERE account_number = $1 AND driver_id <> $2
       LIMIT 1`,
            [cleanAccount, driverId]
        );
        if (dupAccount.rows.length > 0) {
            return res.status(409).json({
                success: false,
                message: "This account number is already linked to another driver",
                field: "account_number",
            });
        }

        // 2. Duplicate UPI across other drivers (if provided)
        if (cleanUpi) {
            const dupUpi = await pool.query(
                `SELECT driver_id FROM public.driver_bank_details
         WHERE upi_id = $1 AND driver_id <> $2
         LIMIT 1`,
                [cleanUpi, driverId]
            );
            if (dupUpi.rows.length > 0) {
                return res.status(409).json({
                    success: false,
                    message: "This UPI ID is already linked to another driver",
                    field: "upi_id",
                });
            }
        }

        // 3. Upsert
        const query = `
      INSERT INTO public.driver_bank_details
        (driver_id, account_holder_name, bank_name, account_number,
         ifsc_code, branch_name, upi_id, verification_status,
         created_at, updated_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,'PENDING', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
      ON CONFLICT (driver_id)
      DO UPDATE SET
        account_holder_name = EXCLUDED.account_holder_name,
        bank_name           = EXCLUDED.bank_name,
        account_number      = EXCLUDED.account_number,
        ifsc_code           = EXCLUDED.ifsc_code,
        branch_name         = EXCLUDED.branch_name,
        upi_id              = EXCLUDED.upi_id,
        verification_status = 'PENDING',
        rejection_reason    = NULL,
        verified_by         = NULL,
        verified_at         = NULL,
        updated_at          = CURRENT_TIMESTAMP
      RETURNING *;
    `;

        const values = [
            driverId,
            account_holder_name.trim(),
            bank_name.trim(),
            cleanAccount,
            cleanIfsc,
            cleanBranch,
            cleanUpi,
        ];

        const result = await pool.query(query, values);

        return res.status(200).json({
            success: true,
            message: "Bank details saved successfully",
            data: result.rows[0],
        });
    } catch (error) {
        console.error("Upsert Bank Details Error:", error);

        if (error.code === "23505") {
            return res.status(409).json({
                success: false,
                message: "Bank details already exist for this driver",
            });
        }

        return res.status(500).json({
            success: false,
            message: "Failed to save bank details",
            error: error.message,
        });
    }
};

const getBankDetails = async (req, res) => {
    try {
        const driverId = req.user.userId;
        const result = await pool.query(
            `SELECT * FROM public.driver_bank_details WHERE driver_id = $1`,
            [driverId]
        );

        if (result.rows.length === 0) {
            return res.status(200).json({
                success: true,
                data: null,
                message: "No bank details found",
            });
        }

        return res.status(200).json({
            success: true,
            data: result.rows[0],
        });
    } catch (error) {
        console.error("Get Bank Details Error:", error);
        return res.status(500).json({
            success: false,
            message: "Failed to fetch bank details",
        });
    }
};

// const toggleOnline = async (req, res) => {
//     try {
//         const driver_id = req.user.userId;
//         const { is_online } = req.body;

//         if (typeof is_online !== "boolean") {
//             return res.status(400).json({
//                 success: false,
//                 message: "is_online must be a boolean",
//             });
//         }

//         const result = await pool.query(
//             `UPDATE public.drivers
//        SET is_online = $1, updated_at = CURRENT_TIMESTAMP
//        WHERE id = $2
//        RETURNING id, is_online`,
//             [is_online, driver_id]
//         );

//         if (result.rows.length === 0) {
//             return res.status(404).json({
//                 success: false,
//                 message: "Driver not found",
//             });
//         }

//         return res.status(200).json({
//             success: true,
//             message: is_online ? "You are now online" : "You are now offline",
//             data: result.rows[0],
//         });
//     } catch (error) {
//         console.error("Toggle Online Error:", error);
//         return res.status(500).json({
//             success: false,
//             message: error.message,
//         });
//     }
// };

const toggleOnline = async (req, res) => {
    try {
        const driver_id = req.user.userId;
        const { is_online } = req.body;

        if (typeof is_online !== "boolean") {
            return res.status(400).json({
                success: false,
                message: "is_online must be a boolean",
            });
        }

        // ✅ Only block going ONLINE — allow going offline anytime
        if (is_online === true) {
            // 1. Documents
            const docCheck = await pool.query(
                `SELECT
           driver_photo, driving_license, address_proof, pan_card,
           epic_card, vehicle_rc, vehicle_fitness_certificate, taxi_permit,
           verification_status
         FROM public.driver_documents
         WHERE driver_id = $1`,
                [driver_id]
            );

            const requiredDocs = [
                "driver_photo",
                "driving_license",
                "address_proof",
                "pan_card",
                // "epic_card",
                "vehicle_rc",
                "vehicle_fitness_certificate",
                "taxi_permit",
            ];

            if (docCheck.rows.length === 0) {
                return res.status(400).json({
                    success: false,
                    message: "Please upload all required documents before going online.",
                    field: "documents",
                });
            }

            const docs = docCheck.rows[0];
            const missingDocs = requiredDocs.filter((k) => !docs[k]);

            if (missingDocs.length > 0) {
                return res.status(400).json({
                    success: false,
                    message: `Please upload all documents. ${missingDocs.length} still missing.`,
                    field: "documents",
                });
            }

            if (docs.verification_status !== "APPROVED") {
                return res.status(400).json({
                    success: false,
                    message:
                        "Your documents are pending verification. You'll be notified once approved.",
                    field: "documents",
                    verification_status: docs.verification_status,
                });
            }

            // 2. Vehicle
            const vehicleCheck = await pool.query(
                `SELECT id, is_verified FROM public.vehicles
         WHERE driver_id = $1 LIMIT 1`,
                [driver_id]
            );

            if (vehicleCheck.rows.length === 0) {
                return res.status(400).json({
                    success: false,
                    message: "Please add your vehicle details before going online.",
                    field: "vehicle",
                });
            }

            if (vehicleCheck.rows[0].is_verified !== true) {
                return res.status(400).json({
                    success: false,
                    message: "Your vehicle is pending verification.",
                    field: "vehicle",
                });
            }

            // 3. Bank
        //     const bankCheck = await pool.query(
        //         `SELECT id, verification_status FROM public.driver_bank_details
        //  WHERE driver_id = $1 LIMIT 1`,
        //         [driver_id]
        //     );

            // if (bankCheck.rows.length === 0) {
            //     return res.status(400).json({
            //         success: false,
            //         message: "Please add your bank details before going online.",
            //         field: "bank",
            //     });
            // }

            // if (bankCheck.rows[0].verification_status !== "APPROVED") {
            //     return res.status(400).json({
            //         success: false,
            //         message: "Your bank details are pending verification.",
            //         field: "bank",
            //     });
            // }
        }

        // ✅ All checks passed — proceed
        const result = await pool.query(
            `UPDATE public.drivers
       SET is_online = $1,
           is_available = $1,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $2
       RETURNING id, is_online, is_available`,
            [is_online, driver_id]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, message: "Driver not found" });
        }

        return res.status(200).json({
            success: true,
            message: is_online ? "You are now online" : "You are now offline",
            data: result.rows[0],
        });
    } catch (error) {
        console.error("Toggle Online Error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

// GET /driver/current_ride

const getDriverStatus = async (req, res) => {
    try {
        const driver_id = req.user.userId;

        const result = await pool.query(
            `SELECT
                id,
                full_name,
                email,
                phone,
                profile_image,
                address,
                city,
                gender,
                dob,
                license_number,
                aadhaar_number,
                pan_number,
                is_online,
                is_available,
                is_blocked,
                rating,
                total_rides,
                current_latitude,
                current_longitude,
                verification_status
             FROM public.drivers
             WHERE id = $1`,
            [driver_id]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, message: "Driver not found" });
        }

        return res.status(200).json({ success: true, data: result.rows[0] });
    } catch (error) {
        console.error("Get Driver Status Error", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

const getCurrentRide = async (req, res) => {
    try {
        const driver_id = req.user.userId;

        const result = await pool.query(
            `CALL public.get_current_ride_for_driver($1, NULL)`,
            [driver_id]
        );

        if (!result.rows || result.rows.length === 0) {
            return res.status(400).json({ success: false, message: "Unable to fetch ride" });
        }

        const response = result.rows[0].p_response;

        if (!response.success) {
            return res.status(400).json({ success: false, message: response.message });
        }

        return res.status(200).json({
            success: true,
            data: response.data,
            message: response.message,
        });
    } catch (error) {
        console.error("Get Current Ride Error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

// POST /driver/arrived_at_pickup
const markArrived = async (req, res) => {
    try {
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
            return res.status(400).json({ success: false, errors: errors.array() });
        }

        const { ride_id } = req.body;
        const driver_id = req.user.userId;

        const result = await pool.query(
            `CALL public.arrived_at_pickup($1, $2, NULL)`,
            [ride_id, driver_id]
        );

        if (!result.rows || result.rows.length === 0) {
            return res.status(400).json({ success: false, message: "Unable to mark arrived" });
        }

        const response = result.rows[0].p_response;

        if (!response.success) {
            return res.status(400).json({ success: false, message: response.message });
        }

        // ✅ Notify customer
        emitDriverArrived(response.data.user_id, {
            ride_id: response.data.ride_id,
            driver_id: response.data.driver_id,
            ride_status: "ARRIVED",
            arrived_at: response.data.arrived_at,
        });

        return res.status(200).json({
            success: true,
            message: response.message,
            data: response.data,
        });
    } catch (error) {
        console.error("Mark Arrived Error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

// const payForRide = async (req, res) => {
//   try {
//     const userId = req.user.userId;
//     const { id } = req.params;
//     const { payment_method } = req.body;  // optional: "CASH" | "WALLET" | "UPI" | "CARD"

//     // 1. Fetch ride + verify ownership + must be COMPLETED
//     const rideRes = await pool.query(
//       `SELECT id, ride_status, payment_status, payment_method, final_amount
//        FROM public.rides
//        WHERE id = $1 AND user_id = $2
//        LIMIT 1`,
//       [id, userId]
//     );

//     if (rideRes.rows.length === 0) {
//       return res.status(404).json({ success: false, message: "Ride not found" });
//     }

//     const ride = rideRes.rows[0];

//     if (ride.ride_status !== "COMPLETED") {
//       return res.status(400).json({
//         success: false,
//         message: "Ride is not completed yet",
//       });
//     }

//     if (ride.payment_status === "PAID" || ride.payment_status === "COMPLETED") {
//       return res.status(400).json({
//         success: false,
//         message: "This ride has already been paid for",
//       });
//     }

//     // 2. Mark as paid
//     const updateRes = await pool.query(
//       `UPDATE public.rides
//        SET
//          payment_status = 'PAID',
//          payment_method = COALESCE($1, payment_method),
//          updated_at = CURRENT_TIMESTAMP
//        WHERE id = $2 AND user_id = $3
//        RETURNING id, ride_status, payment_status, payment_method, final_amount`,
//       [payment_method || null, id, userId]
//     );

//     // 3. Notify driver (optional but nice)
//     const driverRes = await pool.query(
//       `SELECT driver_id FROM public.rides WHERE id = $1`,
//       [id]
//     );

//     if (driverRes.rows[0]?.driver_id) {
//       try {
//         const { emitRidePaid } = require("../../sockets/RideSocket/ride.socket.js");
//         emitRidePaid(driverRes.rows[0].driver_id, {
//           ride_id: Number(id),
//           payment_status: "PAID",
//           final_amount: ride.final_amount,
//         });
//       } catch (emitErr) {
//         console.log("Emit ride_paid error:", emitErr.message);
//       }
//     }

//     return res.status(200).json({
//       success: true,
//       message: "Payment successful",
//       data: updateRes.rows[0],
//     });
//   } catch (error) {
//     console.error("Pay Ride Error:", error);
//     return res.status(500).json({ success: false, message: error.message });
//   }
// };

const markRidePaid = async (req, res) => {
    try {
        const driver_id = req.user.userId;
        const { id } = req.params;
        const { payment_method } = req.body; // optional

        // 1. Verify ride belongs to this driver + is COMPLETED
        const rideRes = await pool.query(
            `SELECT id, user_id, driver_id, ride_status, payment_status, final_amount, payment_method,
                    commission_amount, net_amount, pickup_address, drop_address,
                    pickup_latitude, pickup_longitude, drop_latitude, drop_longitude, distance, estimated_time
       FROM public.rides
       WHERE id = $1 AND driver_id = $2
       LIMIT 1`,
            [id, driver_id]
        );

        if (rideRes.rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Ride not found or not assigned to you",
            });
        }

        const ride = rideRes.rows[0];

        if (ride.ride_status !== "COMPLETED") {
            return res.status(400).json({
                success: false,
                message: "Ride is not completed yet",
            });
        }

        if (ride.payment_status === "PAID") {
            return res.status(400).json({
                success: false,
                message: "This ride is already marked as paid",
            });
        }

        // Deduct platform commission from driver wallet for cash rides if not already debited (or re-debit if previously refunded)
        const resolvedMethod = payment_method || ride.payment_method || "Cash";
        if (String(resolvedMethod).toLowerCase() === "cash") {
            const { commission } = await resolveRideCommissionAndNet(pool, ride);
            try {
                const { netDebited } = await getDriverRideCommissionBalance(pool, id, driver_id);
                if (netDebited <= 0 && commission > 0) {
                    const client = await pool.connect();
                    try {
                        await client.query("BEGIN");
                        await applyDriverWalletTransaction(client, {
                            driverId: driver_id,
                            type: "COMMISSION",
                            amount: commission,
                            rideId: Number(id),
                            description: `Platform commission for cash ride #${id}`,
                        });
                        await client.query("COMMIT");
                        console.log(`✅ Driver ${driver_id} debited ₹${commission} commission upon markRidePaid for ride #${id}`);
                    } catch (txErr) {
                        await client.query("ROLLBACK").catch(() => { });
                        console.error("Commission debit tx error in markRidePaid:", txErr.message);
                    } finally {
                        client.release();
                    }
                }
            } catch (err) {
                console.error("Commission debit error in markRidePaid:", err.message);
            }
        }

        // 2. Mark paid & clear any payment failure flag
        const updateRes = await pool.query(
            `UPDATE public.rides
       SET
         payment_status = 'PAID',
         payment_method = COALESCE($1, payment_method),
         payment_failure_reason = NULL,
         updated_at = CURRENT_TIMESTAMP
       WHERE id = $2
       RETURNING id, ride_status, payment_status, payment_method, final_amount`,
            [payment_method || null, id]
        );

        // 3. Notify customer via socket
        try {
            emitRidePaid(ride.user_id, {
                ride_id: Number(id),
                payment_status: "PAID",
                final_amount: ride.final_amount,
            }, "USER");
            emitPaymentCompleted(
                ride.user_id,
                driver_id,
                Number(id),
                Number(ride.final_amount || 0),
                resolvedMethod
            );
        } catch (emitErr) {
            console.log("Emit ride_paid error:", emitErr.message);
        }

        return res.status(200).json({
            success: true,
            message: "Payment marked as received",
            data: updateRes.rows[0],
        });
    } catch (error) {
        console.error("Mark Ride Paid Error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

const reportPaymentIssue = async (req, res) => {
    try {
        const driver_id = req.user.userId;
        const { id } = req.params;
        const { reason, note } = req.body;

        const validReasons = [
            "CUSTOMER_DIDNT_PAY",
            "CUSTOMER_PAID_LESS",
            "CUSTOMER_LEFT_WITHOUT_PAYING",
            "PAYMENT_APP_ISSUE",
            "OTHER",
        ];

        if (!reason || !validReasons.includes(reason)) {
            return res.status(400).json({
                success: false,
                message: "Valid reason is required",
            });
        }

        // Verify ride belongs to driver + completed
        const rideRes = await pool.query(
            `SELECT id, ride_unique_id, user_id, driver_id, ride_status, payment_status, final_amount
       FROM public.rides
       WHERE id = $1 AND driver_id = $2
       LIMIT 1`,
            [id, driver_id]
        );

        if (rideRes.rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Ride not found or not assigned to you",
            });
        }

        const ride = rideRes.rows[0];

        if (ride.ride_status !== "COMPLETED") {
            return res.status(400).json({
                success: false,
                message: "Ride is not completed",
            });
        }

        if (ride.payment_status === "PAID") {
            return res.status(400).json({
                success: false,
                message: "Ride is already paid",
            });
        }

        const client = await pool.connect();
        let updatedRide = null;
        let commissionRefunded = 0;

        try {
            await client.query("BEGIN");

            const updateRes = await client.query(
                `UPDATE public.rides
           SET
             payment_status = 'FAILED',
             payment_failure_reason = $1,
             payment_failure_note = $2,
             updated_at = CURRENT_TIMESTAMP
           WHERE id = $3
           RETURNING id, ride_unique_id, ride_status, payment_status, payment_failure_reason, payment_failure_note, final_amount`,
                [reason, note || null, id]
            );
            updatedRide = updateRes.rows[0];

            // Refund any upfront platform commission already debited for this unpaid ride
            const { netDebited } = await getDriverRideCommissionBalance(client, Number(id), driver_id);
            if (netDebited > 0) {
                const refundResult = await applyDriverWalletTransaction(client, {
                    driverId: driver_id,
                    type: "CREDIT",
                    amount: netDebited,
                    rideId: Number(id),
                    description: `Commission refund for unpaid ride #${id} (${reason})`,
                });
                if (refundResult) {
                    commissionRefunded = refundResult.amount;
                }
            }

            await client.query("COMMIT");
        } catch (txErr) {
            await client.query("ROLLBACK").catch(() => { });
            throw txErr;
        } finally {
            client.release();
        }

        // Notify customer live if they are on the RideCompleted screen
        try {
            emitPaymentIssueReported(ride.user_id, {
                ride_id: Number(id),
                ride_unique_id: ride.ride_unique_id,
                payment_status: "FAILED",
                payment_failure_reason: reason,
                payment_failure_note: note || null,
                final_amount: Number(ride.final_amount || 0),
            });
        } catch (emitErr) {
            console.log("Emit payment_issue_reported error:", emitErr.message);
        }

        return res.status(200).json({
            success: true,
            message:
                commissionRefunded > 0
                    ? `Payment issue reported and ₹${commissionRefunded.toFixed(2)} commission refunded to your wallet.`
                    : "Payment issue reported",
            data: {
                ...updatedRide,
                commission_refunded: commissionRefunded,
            },
        });
    } catch (error) {
        console.error("Report Payment Issue Error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

const getDriverRides = async (req, res) => {
    try {
        const driver_id = req.user.userId;

        const result = await pool.query(
            `CALL public.get_driver_rides($1, NULL)`,
            [driver_id]
        );

        if (!result.rows || result.rows.length === 0) {
            return res.status(400).json({
                success: false,
                message: "Unable to fetch rides",
            });
        }

        const response = result.rows[0].p_response;

        if (!response.success) {
            return res.status(400).json({
                success: false,
                message: response.message,
            });
        }

        return res.status(200).json({
            success: true,
            data: response,
        });
    } catch (error) {
        console.error("Get Driver Rides Error:", error);
        return res.status(500).json({
            success: false,
            message: error.message,
        });
    }
};

// const getDriverWallet = async (req, res) => {
//     try {
//         const driver_id = req.user.userId;

//         const result = await pool.query(
//             `CALL public.get_driver_wallet($1, NULL)`,
//             [driver_id]
//         );

//         if (!result.rows || result.rows.length === 0) {
//             return res.status(400).json({
//                 success: false,
//                 message: "Unable to fetch wallet",
//             });
//         }

//         const response = result.rows[0].p_response;

//         if (!response.success) {
//             return res.status(400).json({
//                 success: false,
//                 message: response.message,
//             });
//         }

//         return res.status(200).json({
//             success: true,
//             data: response.data,
//         });
//     } catch (error) {
//         console.error("Get Driver Wallet Error:", error);
//         return res.status(500).json({
//             success: false,
//             message: error.message,
//         });
//     }
// };

const getDriverNotifications = async (req, res) => {
    try {
        const driver_id = req.user.userId;

        const limit = Math.min(Number(req.query.limit) || 50, 100);
        const offset = Math.max(Number(req.query.offset) || 0, 0);
        const unreadOnly = req.query.unreadOnly === "true";

        const whereClause = unreadOnly
            ? "WHERE driver_id = $1 AND is_read = false"
            : "WHERE driver_id = $1";

        const result = await pool.query(
            `SELECT id, title, message, type, is_read, created_at
       FROM public.driver_notifications
       ${whereClause}
       ORDER BY created_at DESC
       LIMIT $2 OFFSET $3`,
            [driver_id, limit, offset]
        );

        const unreadRes = await pool.query(
            `SELECT COUNT(*)::int AS count
       FROM public.driver_notifications
       WHERE driver_id = $1 AND is_read = false`,
            [driver_id]
        );

        return res.status(200).json({
            success: true,
            data: {
                notifications: result.rows,
                unreadCount: unreadRes.rows[0].count,
            },
        });
    } catch (error) {
        console.error("Get Driver Notifications Error:", error);
        return res.status(500).json({
            success: false,
            message: "Failed to fetch notifications",
        });
    }
};

// ============================================================
// POST /driver/notifications/:id/read
// ============================================================
const markDriverNotificationRead = async (req, res) => {
    try {
        const driver_id = req.user.userId;
        const { id } = req.params;

        const result = await pool.query(
            `UPDATE public.driver_notifications
       SET is_read = true
       WHERE id = $1 AND driver_id = $2
       RETURNING id, is_read`,
            [id, driver_id]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Notification not found",
            });
        }

        return res.status(200).json({
            success: true,
            message: "Marked as read",
            data: result.rows[0],
        });
    } catch (error) {
        console.error("Mark Driver Notif Read Error:", error);
        return res.status(500).json({
            success: false,
            message: "Failed to mark as read",
        });
    }
};

// ============================================================
// POST /driver/notifications/read_all
// ============================================================
const markAllDriverNotificationsRead = async (req, res) => {
    try {
        const driver_id = req.user.userId;

        const result = await pool.query(
            `UPDATE public.driver_notifications
       SET is_read = true
       WHERE driver_id = $1 AND is_read = false`,
            [driver_id]
        );

        return res.status(200).json({
            success: true,
            message: "All marked as read",
            data: { updated: result.rowCount },
        });
    } catch (error) {
        console.error("Mark All Driver Notif Read Error:", error);
        return res.status(500).json({
            success: false,
            message: "Failed to mark all as read",
        });
    }
};

// ============================================================
// Internal helper — create a driver notification
// Call from other controllers when something happens
// ============================================================
const createDriverNotification = async (client, driverId, { title, message, type }) => {
    try {
        const result = await client.query(
            `INSERT INTO public.driver_notifications
         (driver_id, title, message, type, is_read, created_at)
       VALUES ($1, $2, $3, $4, false, CURRENT_TIMESTAMP)
       RETURNING *`,
            [driverId, title, message, type]
        );
        return result.rows[0];
    } catch (error) {
        console.error("Create Driver Notification Error:", error);
        return null;
    }
};

const getOnboardingStatus = async (req, res) => {
    try {
        const driver_id = req.user.userId;

        const driverRes = await pool.query(
            `SELECT verification_status, is_blocked
             FROM public.drivers
             WHERE id = $1
             LIMIT 1`,
            [driver_id]
        );
        const driverAccount = driverRes.rows[0] || {};

        // ---------- DOCUMENTS ----------
        const docRes = await pool.query(
            `SELECT
         driver_photo, driving_license, address_proof, pan_card, epic_card,
         vehicle_rc, vehicle_fitness_certificate, taxi_permit,
         verification_status, rejection_reason
       FROM public.driver_documents
       WHERE driver_id = $1`,
            [driver_id]
        );

        const requiredDocs = [
            "driver_photo",
            "driving_license",
            "address_proof",
            "pan_card",
            //   "epic_card",
            "vehicle_rc",
            "vehicle_fitness_certificate",
            "taxi_permit",
        ];

        let documentsSubmitted = false;
        let documentsPending = [...requiredDocs];
        let documentVerificationStatus = null;
        let documentRejectionReason = null;

        if (docRes.rows.length > 0) {
            const doc = docRes.rows[0];
            documentVerificationStatus = doc.verification_status;
            documentRejectionReason = doc.rejection_reason || null;
            documentsPending = requiredDocs.filter((k) => !doc[k]);
            documentsSubmitted = documentsPending.length === 0;
        }

        const documentsApproved =
            documentsSubmitted && documentVerificationStatus === "APPROVED";

        // ---------- VEHICLE ----------
        const vehicleRes = await pool.query(
            `SELECT id, vehicle_type, vehicle_number, vehicle_model, vehicle_color,
              is_verified
       FROM public.vehicles
       WHERE driver_id = $1
       LIMIT 1`,
            [driver_id]
        );

        const vehicleSubmitted = vehicleRes.rows.length > 0;
        const vehicle = vehicleSubmitted ? vehicleRes.rows[0] : null;
        const vehicleApproved = vehicleSubmitted && vehicle?.is_verified === true;

        // ---------- BANK ----------
        const bankRes = await pool.query(
            `SELECT id, account_holder_name, bank_name, account_number, ifsc_code,
              verification_status
       FROM public.driver_bank_details
       WHERE driver_id = $1
       LIMIT 1`,
            [driver_id]
        );

        const bankSubmitted = bankRes.rows.length > 0;
        const bank = bankSubmitted ? bankRes.rows[0] : null;
        const bankApproved = bankSubmitted && bank?.verification_status === "APPROVED";

        // ---------- OVERALL ----------
        const canGoOnline = documentsApproved && vehicleApproved 
        // && bankApproved;

        return res.status(200).json({
            success: true,
            data: {
                can_go_online: canGoOnline,
                driver_verification_status: driverAccount.verification_status || "PENDING",
                is_blocked: Boolean(driverAccount.is_blocked),

                documents: {
                    submitted: documentsSubmitted,
                    approved: documentsApproved,
                    pending: documentsPending,
                    pending_count: documentsPending.length,
                    verification_status: documentVerificationStatus,
                    rejection_reason: documentRejectionReason,
                },

                vehicle: {
                    submitted: vehicleSubmitted,
                    approved: vehicleApproved,
                    data: vehicle,
                },

                bank: {
                    submitted: bankSubmitted,
                    approved: bankApproved,
                    data: bank,
                },
            },
        });
    } catch (error) {
        console.error("Get Onboarding Status Error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

const getPendingPayments = async (req, res) => {
    try {
        const driver_id = req.user.userId;

        const result = await pool.query(
            `SELECT
         r.id AS ride_id,
         r.ride_unique_id,
         r.pickup_address,
         r.drop_address,
         r.distance,
         r.final_amount,
         r.payment_method,
         r.payment_status,
         r.payment_failure_reason,
         r.payment_failure_note,
         r.ride_completed_at,
         r.created_at,
         u.full_name AS customer_name,
         u.phone AS customer_phone
       FROM public.rides r
       LEFT JOIN public.users u ON u.id = r.user_id
       WHERE r.driver_id = $1
         AND r.ride_status = 'COMPLETED'
         AND r.payment_status IN ('PENDING', 'FAILED')
       ORDER BY r.ride_completed_at DESC NULLS LAST, r.created_at DESC`,
            [driver_id]
        );

        const formatRow = (r) => ({
            ride_id: r.ride_id,
            ride_unique_id: r.ride_unique_id,
            pickup_address: r.pickup_address,
            drop_address: r.drop_address,
            distance: r.distance,
            final_amount: Number(r.final_amount || 0),
            payment_method: r.payment_method,
            payment_status: r.payment_status,
            payment_failure_reason: r.payment_failure_reason || null,
            payment_failure_note: r.payment_failure_note || null,
            completed_at: r.ride_completed_at,
            created_at: r.created_at,
            customer: {
                full_name: r.customer_name,
                phone: r.customer_phone,
            },
        });

        const pendingRows = result.rows.filter((r) => r.payment_status === "PENDING");
        const reportedRows = result.rows.filter((r) => r.payment_status === "FAILED");

        const totalPending = pendingRows.reduce(
            (sum, r) => sum + Number(r.final_amount || 0),
            0
        );
        const totalReported = reportedRows.reduce(
            (sum, r) => sum + Number(r.final_amount || 0),
            0
        );

        return res.status(200).json({
            success: true,
            data: {
                count: pendingRows.length,
                total_pending: Math.round(totalPending * 100) / 100,
                rides: pendingRows.map(formatRow),
                reported_count: reportedRows.length,
                total_reported: Math.round(totalReported * 100) / 100,
                reported_rides: reportedRows.map(formatRow),
            },
        });
    } catch (error) {
        console.error("Get Pending Payments Error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

const getDriverRideById = async (req, res) => {
    try {
        const driverId = req.user.userId;   // or req.driver.id depending on your auth
        const { id } = req.params;

        if (!/^\d+$/.test(id)) {
            return res.status(400).json({ success: false, message: "Invalid ride id" });
        }

        const { rows: [ride] } = await pool.query(
            `SELECT r.id, r.user_id, r.driver_id, r.ride_unique_id, r.ride_status,
                    r.pickup_address, r.pickup_latitude, r.pickup_longitude,
                    r.drop_address, r.drop_latitude, r.drop_longitude,
                    r.distance, r.estimated_time,
                    r.fare_amount, r.discount_amount, r.tax_amount, r.final_amount,
                    r.commission_amount, r.net_amount,
                    r.payment_method, r.payment_status, r.created_at
             FROM public.rides r
             WHERE r.id = $1
               AND (
                 r.driver_id = $2
                 OR (
                   r.ride_status = 'SEARCHING'
                   AND EXISTS (
                     SELECT 1 FROM public.drivers d
                     WHERE d.id = $2
                       AND d.verification_status = 'APPROVED'
                       AND d.is_blocked = false
                   )
                 )
               )
             LIMIT 1`,
            [id, driverId]
        );

        if (!ride) {
            return res.status(404).json({ success: false, message: "Ride not found" });
        }

        return res.json({ success: true, data: ride });
    } catch (e) {
        console.error("getDriverRideById error:", e);
        return res.status(500).json({ success: false, message: e.message });
    }
};

const uploadDriverAvatar = async (req, res) => {
    try {
        const driverId = req.user?.userId;
        if (!driverId) {
            return res.status(401).json({ success: false, message: "Unauthorized" });
        }
        if (!req.file) {
            return res.status(400).json({ success: false, message: "No file uploaded" });
        }

        const relativeUrl = `/uploads/profile/${req.file.filename}`;

        const result = await pool.query(
            `UPDATE public.drivers
         SET profile_image = $1, updated_at = CURRENT_TIMESTAMP
       WHERE id = $2
       RETURNING id, profile_image`,
            [relativeUrl, driverId]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, message: "Driver not found" });
        }

        return res.status(200).json({
            success: true,
            message: "Profile picture updated",
            data: { profile_image: relativeUrl },
        });
    } catch (err) {
        console.error("uploadDriverAvatar error:", err);
        return res.status(500).json({ success: false, message: "Upload failed" });
    }
};

const savePushToken = async (req, res) => {
    try {
        const driver_id = req.user.userId;
        const { push_token } = req.body;
        if (!push_token) {
            return res.status(400).json({ success: false, message: "Push token required" });
        }
        // Clear this device token from any other driver account (e.g. account switch on same phone)
        await pool.query(
            `UPDATE public.drivers SET push_token = NULL, updated_at = NOW() WHERE push_token = $1 AND id <> $2`,
            [push_token, driver_id]
        );
        await pool.query(
            `UPDATE public.drivers SET push_token = $1, updated_at = NOW() WHERE id = $2`,
            [push_token, driver_id]
        );
        return res.json({ success: true });
    } catch (e) {
        console.error("savePushToken error:", e);
        return res.status(500).json({ success: false, message: e.message });
    }
};

const logoutDriver = async (req, res) => {
    try {
        const driver_id = req.user.userId;

        await pool.query(
            `UPDATE public.drivers
             SET is_online = false,
                 is_available = false,
                 push_token = NULL,
                 session_token = NULL,
                 updated_at = CURRENT_TIMESTAMP
             WHERE id = $1`,
            [driver_id]
        );

        try {
            const { onlineDrivers } = require("../../sockets/socketStore");
            onlineDrivers.delete(Number(driver_id));
        } catch {}

        return res.status(200).json({
            success: true,
            message: "Driver logged out and set offline",
        });
    } catch (error) {
        console.error("Logout Driver Error:", error);
        return res.status(500).json({
            success: false,
            message: "Failed to logout driver",
        });
    }
};

const getDriverWallet = async (req, res) => {
    try {
        const driver_id = req.user.userId;
        const result = await pool.query(
            `SELECT public.get_driver_wallet($1) AS resp`,
            [driver_id]
        );
        const resp = result.rows[0].resp;
        if (!resp.success) {
            return res.status(404).json(resp);
        }
        return res.status(200).json(resp);
    } catch (error) {
        console.error("Get Driver Wallet Error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

const rechargeDriverWallet = async (req, res) => {
    try {
        if (process.env.NODE_ENV === "production") {
            return res.status(403).json({
                success: false,
                message: "Direct wallet recharge is disabled in production. Use Razorpay checkout.",
            });
        }

        const driver_id = req.user.userId;
        const { amount } = req.body;

        const numericAmount = Number(amount);
        if (!Number.isFinite(numericAmount) || numericAmount <= 0 || numericAmount > 100000) {
            return res.status(400).json({
                success: false,
                message: "Amount must be between 1 and 100000",
            });
        }

        const result = await pool.query(
            `SELECT public.credit_driver_wallet($1, $2, $3) AS resp`,
            [driver_id, numericAmount, "Wallet recharge"]
        );

        const resp = result.rows[0].resp;
        if (!resp.success) {
            return res.status(400).json(resp);
        }

        return res.status(200).json(resp);
    } catch (error) {
        console.error("Recharge Driver Wallet Error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

const updateMuteStatus = async (req, res) => {
    try {
        const driverId = req.user.userId;
        const { is_muted } = req.body;

        if (typeof is_muted !== "boolean") {
            return res.status(400).json({ success: false, message: "is_muted must be a boolean" });
        }

        await pool.query(
            `UPDATE public.drivers 
       SET is_phone_muted = $1, updated_at = NOW() 
       WHERE id = $2`,
            [is_muted, driverId]
        );

        return res.status(200).json({ success: true });
    } catch (error) {
        console.error("Update Mute Status Error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};


const resendDriverOTP = async (req, res) => {
    try {
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
            return res.status(400).json({
                success: false,
                errors: errors.array(),
            });
        }

        const { driver_id } = req.body;

        const driverRes = await pool.query(
            `SELECT id, full_name, email
             FROM public.drivers
             WHERE id = $1
             LIMIT 1`,
            [driver_id]
        );

        if (driverRes.rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Driver not found",
            });
        }

        const driver = driverRes.rows[0];
        const otp = generateOTP();
        const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

        await pool.query(
            `INSERT INTO public.driver_otps (driver_id, otp, expires_at)
             VALUES ($1, $2, $3)`,
            [driver_id, otp, expiresAt]
        );

        try {
            await sendOtpEmail({
                toEmail: driver.email,
                toName: driver.full_name,
                otpCode: otp,
                purpose: "registration",
            });
        } catch (e) {
            console.error("Resend driver OTP email error:", e?.message);
        }

        return res.status(200).json({
            success: true,
            message: "OTP resent successfully",
        });
    } catch (error) {
        console.error("Resend Driver OTP Error:", error);
        return res.status(500).json({
            success: false,
            message: "Internal Server Error",
        });
    }
};

module.exports = {
    logoutDriver,
    resendDriverOTP,
    updateMuteStatus,
    uploadDriverAvatar,
    loginDriver,
    registerDriver,
    updateDriverProfile,
    acceptRide,
    startRide,
    completeRide,
    updateDriverLocation,
    getDriverEarnings,
    verifyDriverOTP,
    uploadDriverDocument,
    getDriverDocumentStatus,
    upsertVehicleDetails,
    getVehicleDetails,
    getBankDetails,
    upsertBankDetails,
    toggleOnline,
    getDriverStatus,
    getCurrentRide,
    markArrived,
    // payForRide
    markRidePaid,
    reportPaymentIssue,
    getDriverRides,
    getDriverWallet,
    getDriverNotifications,
    markDriverNotificationRead,
    markAllDriverNotificationsRead,
    createDriverNotification,
    getOnboardingStatus,
    getPendingPayments,
    getDriverRideById,
    rechargeDriverWallet,
    savePushToken,
    forgotDriverPassword,
    verifyDriverResetOtp,
    resetDriverPassword,
};