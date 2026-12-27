const pool = require("../../middleware/db.connection.js");
const jwt = require("jsonwebtoken");
const {
  checkSchema,
  body,
  validationResult
} = require("express-validator");
const crypto = require("crypto");
const { getIO } = require("../../sockets/index.js");
const { generateOTP } = require("../../middleware/otp.js")
// const { emitRideRequest } = require("../../sockets/RideSocket/ride.socket.js");
const {
  emitNewRide,
} = require("../../sockets/RideSocket/ride.socket.js");
const { getNearbyDriversForSocket } = require("../../services/driver.service.js")
const { emitRideToDrivers } = require("../../sockets/RideSocket/ride.socket.js")
const { searchPlaces } = require("../../middleware/nominatim.service.js");
const { getRoute } = require("../../middleware/osrm.service.js");
const { sendOtpEmail } = require("../../services/email.service.js");
const { reverseGeocode } = require("../../middleware/nominatim.service.js");
const {
  estimateAllVehicleFaresFromDb,
  calculateCommissionFromDb,
  detectPricingMode,
} = require("../../services/pricing.service.js");
const { createPasswordResetHandlers } = require("../../utils/passwordReset.js");
const { findCustomerUnpaidRide } = require("../../utils/ridePayment.js");

const {
  forgotPassword: forgotUserPassword,
  verifyResetOtp: verifyUserResetOtp,
  resetPassword: resetUserPassword,
} = createPasswordResetHandlers("USER");

// const loginUser = async (req, res) => {
//   try {
//     // Check Validation Errors
//     const errors = validationResult(req);
//     if (!errors.isEmpty()) {
//       return res.status(400).json({
//         success: false,
//         errors: errors.array()
//       });
//     }


//     // ✅ Normalize before hitting SP
//     const email = String(req.body.email || "").trim().toLowerCase();
//     const password = String(req.body.password || "");    // ← password NO lowercase


//     // Execute Stored Procedure
//     const result = await pool.query(
//       `CALL public.Login_User($1, $2, NULL)`,
//       [email, password]
//     );
//     // console.log("result",result);

//     if (result.rows.length === 0) {
//       return res.status(401).json({
//         success: false,
//         message: "Invalid email or password"
//       });
//     }
//     const user = result.rows[0].p_response;

//     if (!user.success) {
//       return res.status(401).json({
//         success: false,
//         message: user.message
//       });
//     }
//     // // Access Token
//     const accessToken = jwt.sign(
//       {
//         userId: user.data.user_id,
//         fullname: user.data.full_name
//       },
//       process.env.JWT_ACCESS_SECRET,
//       {
//         expiresIn: "15m"
//       }
//     );
//     // // Refresh Token
//     const refreshToken = jwt.sign(
//       {
//         userId: user.data.user_id
//       },
//       process.env.JWT_REFRESH_SECRET,
//       {
//         expiresIn: "7d"
//       }
//     );

//     if (!user.data.is_varified) {
//       const otp = generateOTP();


//       // OTP valid for 10 minutes
//       const expiresAt = new Date(
//         Date.now() + 10 * 60 * 1000
//       );

//       // Store OTP
//       await pool.query(
//         `
//             INSERT INTO public.user_otps
//             (
//                 user_id,
//                 otp,
//                 expires_at
//             )
//             VALUES
//             (
//                 $1,
//                 $2,
//                 $3
//             )
//             `,
//         [
//           user.data.user_id,
//           otp,
//           expiresAt
//         ]
//       );
//     }
//     return res.status(200).json({
//       success: true,
//       message: "Login successful",
//       role: "CUSTOMER",
//       data: {
//         user,
//         accessToken,
//         refreshToken
//       }
//     });

//   } catch (error) {
//     console.error(error);
//     return res.status(500).json({
//       success: false,
//       message: "Internal Server Error"
//     });

//   }
// };

const loginUser = async (req, res) => {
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

    console.log("🔍 User login:", {
      identifier,
      type: identifier.includes("@") ? "email" : "phone"
    });

    // Execute Stored Procedure
    const result = await pool.query(
      `CALL public.Login_User($1, $2, NULL)`,
      [identifier, password]
    );

    if (result.rows.length === 0) {
      return res.status(401).json({
        success: false,
        message: "Invalid email/phone or password"
      });
    }

    const user = result.rows[0].p_response;

    if (!user.success) {
      return res.status(401).json({
        success: false,
        message: user.message
      });
    }

    // ✅ NEW: generate a new session token and overwrite the old one.
    // This immediately invalidates any previously logged-in device.
    const sessionToken = crypto.randomUUID();          // Node 14.17+ has crypto.randomUUID
    // If you're on an older Node, use: crypto.randomBytes(32).toString("hex")
    const deviceLabel = String(req.headers["x-device-label"] || "").slice(0, 200) || null;

    await pool.query(
      `UPDATE public.users
         SET session_token = $1,
             session_device = $2,
             session_updated_at = CURRENT_TIMESTAMP
       WHERE id = $3`,
      [sessionToken, deviceLabel, user.data.user_id]
    );

    // Access Token
    const accessToken = jwt.sign(
      {
        userId: user.data.user_id,
        fullname: user.data.full_name
      },
      process.env.JWT_ACCESS_SECRET,
      { expiresIn: "15m" }
    );

    // Refresh Token
    const refreshToken = jwt.sign(
      { userId: user.data.user_id },
      process.env.JWT_REFRESH_SECRET,
      { expiresIn: "7d" }
    );

    if (!user.data.is_varified) {
      const otp = generateOTP();
      const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

      await pool.query(
        `INSERT INTO public.user_otps (user_id, otp, expires_at)
         VALUES ($1, $2, $3)`,
        [user.data.user_id, otp, expiresAt]
      );
    }

    return res.status(200).json({
      success: true,
      message: "Login successful",
      role: "CUSTOMER",
      data: {
        user,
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

const registerUser = async (req, res) => {
  try {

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
      gender
    } = req.body;

    const result = await pool.query(
      `
      CALL public.register_user(
        $1,  -- full_name
        $2,  -- email
        $3,  -- phone
        $4,  -- password
        $5,  -- gender
        NULL
      )
      `,
      [
        full_name,
        email,
        phone,
        password,
        gender
      ]
    );

    if (
      !result.rows ||
      result.rows.length === 0
    ) {
      return res.status(400).json({
        success: false,
        message: "Unable to register user"
      });
    }

    const response = result.rows[0].p_response;

    if (!response.success) {
      return res.status(400).json({
        success: false,
        message: response.message
      });
    }



    const user_id = response.data.user_id;
    const otp = generateOTP();


    // OTP valid for 10 minutes
    const expiresAt = new Date(
      Date.now() + 10 * 60 * 1000
    );

    // Store OTP
    await pool.query(
      `
            INSERT INTO public.user_otps
            (
                user_id,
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
        user_id,
        otp,
        expiresAt
      ]
    );

    // ✅ NEW: Send OTP via email (fire-and-forget — don't block response)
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

    return res.status(201).json({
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

const updateUserProfile = async (req, res) => {
  try {

    // VALIDATION
    const errors = validationResult(req);

    if (!errors.isEmpty()) {
      return res.status(400).json({
        success: false,
        errors: errors.array()
      });
    }

    // GET USER ID FROM JWT
    const user_id = req.user.userId;

    const {
      full_name,
      email,
      phone,
      profile_image,
      gender
    } = req.body;


    // CALL STORED PROCEDURE
    const result = await pool.query(
      `
      CALL public.update_user_profile(
        $1,  -- user_id
        $2,  -- full_name
        $3,  -- email
        $4,  -- phone
        $5,  -- profile_image
        $6,  -- gender
        NULL
      )
      `,
      [
        user_id,
        full_name,
        email,
        phone,
        profile_image,
        gender
      ]
    );


    // CHECK RESPONSE
    if (
      !result.rows ||
      result.rows.length === 0
    ) {
      return res.status(400).json({
        success: false,
        message: "Unable to update user profile"
      });
    }


    const response = result.rows[0].p_response;


    // SP ERROR
    if (!response.success) {
      return res.status(400).json({
        success: false,
        message: response.message
      });
    }


    // SUCCESS
    return res.status(200).json({
      success: true,
      message: response.message,
      data: response.data
    });

  } catch (error) {

    console.error("Update User Profile Error:", error);

    return res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// const createRide = async (req, res) => {
//   try {

//     const errors = validationResult(req);

//     if (!errors.isEmpty()) {
//       return res.status(400).json({
//         success: false,
//         errors: errors.array()
//       });
//     }

//     const user_id = req.user.userId;

//     const {
//       pickup_address,
//       pickup_latitude,
//       pickup_longitude,

//       drop_address,
//       drop_latitude,
//       drop_longitude,

//       distance,
//       estimated_time,

//       fare_amount,
//       discount_amount,
//       tax_amount,
//       final_amount,

//       payment_method
//     } = req.body;

//     const ride_unique_id =
//       `RID-${Date.now()}-${crypto.randomBytes(3)
//         .toString("hex")
//         .toUpperCase()}`;

//     const result = await pool.query(
//       `
//       CALL public.create_ride(
//         $1,  -- ride_unique_id
//         $2,  -- user_id

//         $3,  -- pickup_address
//         $4,  -- pickup_latitude
//         $5,  -- pickup_longitude

//         $6,  -- drop_address
//         $7,  -- drop_latitude
//         $8,  -- drop_longitude

//         $9,  -- distance
//         $10, -- estimated_time

//         $11, -- fare_amount
//         $12, -- discount_amount
//         $13, -- tax_amount
//         $14, -- final_amount

//         $15, -- payment_method

//         NULL
//       )
//       `,
//       [
//         ride_unique_id,
//         user_id,

//         pickup_address,
//         pickup_latitude,
//         pickup_longitude,

//         drop_address,
//         drop_latitude,
//         drop_longitude,

//         distance,
//         estimated_time,

//         fare_amount,
//         discount_amount,
//         tax_amount,
//         final_amount,

//         payment_method
//       ]
//     );

//     if (!result.rows || result.rows.length === 0) {
//       return res.status(400).json({
//         success: false,
//         message: "Unable to create ride"
//       });
//     }

//     const response = result.rows[0].p_response;

//     if (!response.success) {
//       return res.status(400).json({
//         success: false,
//         message: response.message
//       });
//     }

//     const nearbyDrivers =
//       await getNearbyDriversForSocket(
//         pickup_latitude,
//         pickup_longitude
//       );

//     emitRideToDrivers(
//       nearbyDrivers,
//       response.data
//     );

//     return res.status(201).json({
//       success: true,
//       message: response.message,
//       data: response.data
//     });

//   } catch (error) {

//     console.error(error);

//     return res.status(500).json({
//       success: false,
//       message: error.message
//     });

//   }
// };

const PLACEHOLDER_ADDRESSES = new Set([
  "",
  "current location",
  "your location",
  "unknown location",
  "unknown",
  "selected location",
]);

const resolveAddressIfPlaceholder = async (address, lat, lng) => {
  const cleaned = String(address || "").trim();
  if (!PLACEHOLDER_ADDRESSES.has(cleaned.toLowerCase())) {
    return cleaned;
  }
  const numLat = Number(lat);
  const numLng = Number(lng);
  if (!Number.isFinite(numLat) || !Number.isFinite(numLng)) {
    return cleaned || "Current Location";
  }
  try {
    const rev = await reverseGeocode(numLat, numLng);
    const desc = String(rev?.description || "").trim();
    if (desc && !PLACEHOLDER_ADDRESSES.has(desc.toLowerCase())) {
      return desc;
    }
  } catch (e) {
    console.warn("Placeholder address reverse geocode fallback:", e?.message);
  }
  return cleaned || "Current Location";
};

const createRide = async (req, res) => {
  try {
    const errors = validationResult(req);

    if (!errors.isEmpty()) {
      return res.status(400).json({
        success: false,
        errors: errors.array()
      });
    }

    const user_id = req.user.userId;

    // Block new ride booking if customer has an unresolved unpaid ride
    const unpaidRide = await findCustomerUnpaidRide(pool, user_id);
    if (unpaidRide) {
      return res.status(400).json({
        success: false,
        code: "UNPAID_RIDE_EXISTS",
        message: `You have an unpaid ride (${unpaidRide.ride_unique_id || `#${unpaidRide.id}`} for ₹${Number(unpaidRide.final_amount || 0).toFixed(2)}). Please complete that payment before booking a new ride.`,
        data: { unpaid_ride: unpaidRide },
      });
    }

    const {
      pickup_address,
      pickup_latitude,
      pickup_longitude,

      drop_address,
      drop_latitude,
      drop_longitude,

      distance,
      estimated_time,

      fare_amount,
      discount_amount,
      tax_amount,
      final_amount,

      payment_method,
      commission_amount,
      net_amount,
      vehicle_type,
      is_night,
      original_fare
    } = req.body;

    const numericDiscount = Math.max(0, Number(discount_amount || 0));
    const numericTax = Math.max(0, Number(tax_amount || 0));

    // Resolve placeholder strings like "Current Location" to exact place name from GPS coordinates
    const resolvedPickupAddress = await resolveAddressIfPlaceholder(
      pickup_address,
      pickup_latitude,
      pickup_longitude
    );
    const resolvedDropAddress = await resolveAddressIfPlaceholder(
      drop_address,
      drop_latitude,
      drop_longitude
    );

    let serverFareAmount = Number(fare_amount || 0);
    let serverFinalAmount = Number(final_amount || 0);
    let calcCommission = Number(commission_amount || 0);
    let calcNetAmount = Number(net_amount || 0);
    let resolvedPricingMode = detectPricingMode({
      pickup_address: resolvedPickupAddress,
      drop_address: resolvedDropAddress,
      pickup_latitude,
      pickup_longitude,
      drop_latitude,
      drop_longitude,
      distance_km: Number(distance) || 0,
      duration_min: Number(estimated_time) || 0,
    });

    // Server-side authoritative pricing lookup from DB rules when vehicle_type is supplied
    if (vehicle_type) {
      const serverEstimates = await estimateAllVehicleFaresFromDb(pool, {
        pickup_address: resolvedPickupAddress,
        drop_address: resolvedDropAddress,
        pickup_latitude: pickup_latitude !== undefined ? Number(pickup_latitude) : null,
        pickup_longitude: pickup_longitude !== undefined ? Number(pickup_longitude) : null,
        drop_latitude: drop_latitude !== undefined ? Number(drop_latitude) : null,
        drop_longitude: drop_longitude !== undefined ? Number(drop_longitude) : null,
        distance_km: Number(distance) || 0,
        duration_min: Number(estimated_time) || 0,
        is_night: is_night === true || is_night === "true",
        vehicle_type: String(vehicle_type).trim(),
      });

      if (serverEstimates.length > 0) {
        const matched = serverEstimates[0];
        resolvedPricingMode = matched.pricing_mode;
        serverFareAmount = Number(matched.customer_fare);
        calcCommission = Number(matched.commission);
        calcNetAmount = Number(matched.original_fare);
        const boundedDiscount = Math.min(numericDiscount, serverFareAmount);
        serverFinalAmount = Math.max(
          1,
          Math.round((serverFareAmount - boundedDiscount + numericTax) * 100) / 100
        );
      }
    } else {
      if (!Number.isFinite(serverFareAmount) || serverFareAmount <= 0 || !Number.isFinite(serverFinalAmount) || serverFinalAmount <= 0) {
        return res.status(400).json({ success: false, message: "Invalid fare amount" });
      }
      if (numericDiscount > serverFareAmount) {
        return res.status(400).json({ success: false, message: "Discount cannot exceed fare amount" });
      }
      if (serverFinalAmount < Math.max(1, serverFareAmount - numericDiscount - 1)) {
        return res.status(400).json({ success: false, message: "Invalid final fare calculation" });
      }

      const inferredBase =
        Number(original_fare) > 0
          ? Number(original_fare)
          : calcNetAmount > 0
            ? calcNetAmount
            : serverFareAmount;

      calcCommission = await calculateCommissionFromDb(pool, inferredBase, resolvedPricingMode);
      calcNetAmount =
        Number(original_fare) > 0
          ? Number(original_fare)
          : Math.max(0, Math.round((serverFinalAmount - calcCommission) * 100) / 100);
    }

    if (!Number.isFinite(serverFareAmount) || serverFareAmount <= 0 || !Number.isFinite(serverFinalAmount) || serverFinalAmount <= 0) {
      return res.status(400).json({ success: false, message: "Invalid fare amount" });
    }
    if (numericDiscount > serverFareAmount) {
      return res.status(400).json({ success: false, message: "Discount cannot exceed fare amount" });
    }

    // ✅ NEW: Validate wallet balance BEFORE creating the ride (using authoritative serverFinalAmount)
    if (payment_method === "Wallet") {
      const walletRes = await pool.query(
        `SELECT wallet_balance FROM public.users WHERE id = $1`,
        [user_id]
      );

      if (walletRes.rows.length === 0) {
        return res.status(404).json({ success: false, message: "User not found" });
      }

      const balance = Number(walletRes.rows[0].wallet_balance || 0);
      if (balance < serverFinalAmount) {
        return res.status(400).json({
          success: false,
          message: `Insufficient wallet balance. Need ₹${serverFinalAmount.toFixed(2)}, have ₹${balance.toFixed(2)}. Please add money to your wallet.`,
          field: "wallet_balance",
          required: serverFinalAmount,
          available: balance,
        });
      }
    }

    // ✅ Generate ride OTP (4-digit)
    const ride_otp = generateOTP(4);

    const ride_unique_id =
      `RID-${Date.now()}-${crypto.randomBytes(3)
        .toString("hex")
        .toUpperCase()}`;

    const result = await pool.query(
      `
      CALL public.create_ride(
        $1,  -- ride_unique_id
        $2,  -- user_id

        $3,  -- pickup_address
        $4,  -- pickup_latitude
        $5,  -- pickup_longitude

        $6,  -- drop_address
        $7,  -- drop_latitude
        $8,  -- drop_longitude

        $9,  -- distance
        $10, -- estimated_time

        $11, -- fare_amount
        $12, -- discount_amount
        $13, -- tax_amount
        $14, -- final_amount

        $15, -- payment_method
        $16, -- ride_otp

        NULL
      )
      `,
      [
        ride_unique_id,
        user_id,

        resolvedPickupAddress,
        pickup_latitude,
        pickup_longitude,

        resolvedDropAddress,
        drop_latitude,
        drop_longitude,

        distance,
        estimated_time,

        serverFareAmount,
        numericDiscount,
        numericTax,
        serverFinalAmount,

        payment_method,
        ride_otp
      ]
    );

    if (!result.rows || result.rows.length === 0) {
      return res.status(400).json({
        success: false,
        message: "Unable to create ride"
      });
    }

    const response = result.rows[0].p_response;

    if (!response.success) {
      return res.status(400).json({
        success: false,
        message: response.message
      });
    }

    // Store authoritative commission, driver net amount, and pricing_mode
    try {
      await pool.query(
        `UPDATE public.rides
         SET commission_amount = $1,
             net_amount = $2,
             pricing_mode = $3
         WHERE ride_unique_id = $4`,
        [calcCommission, calcNetAmount, resolvedPricingMode, ride_unique_id]
      );
    } catch (colErr) {
      // Fallback if pricing_mode column hasn't been added to public.rides yet
      try {
        await pool.query(
          `UPDATE public.rides
           SET commission_amount = $1,
               net_amount = $2
           WHERE ride_unique_id = $3`,
          [calcCommission, calcNetAmount, ride_unique_id]
        );
      } catch (fallbackErr) {
        console.warn("Could not set commission_amount/net_amount on rides (ensure DB migration is applied):", fallbackErr.message);
      }
    }

    if (response.data) {
      response.data.commission_amount = calcCommission;
      response.data.net_amount = calcNetAmount;
      response.data.pricing_mode = resolvedPricingMode;
    }

    const nearbyDrivers =
      await getNearbyDriversForSocket(
        pickup_latitude,
        pickup_longitude
      );

    emitRideToDrivers(
      nearbyDrivers,
      response.data
    );

    return res.status(201).json({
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

const getNearbyDrivers = async (req, res) => {
  try {

    const errors = validationResult(req);

    if (!errors.isEmpty()) {
      return res.status(400).json({
        success: false,
        errors: errors.array()
      });
    }

    const {
      latitude,
      longitude,
      radius_km = 1
    } = req.body;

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

    if (!result.rows || result.rows.length === 0) {
      return res.status(400).json({
        success: false,
        message: "Unable to fetch nearby drivers"
      });
    }

    const response = result.rows[0].p_response;

    if (!response.success) {
      return res.status(404).json({
        success: false,
        message: response.message
      });
    }

    return res.status(200).json({
      success: true,
      data: response
    });

  } catch (error) {

    console.error(error);

    return res.status(500).json({
      success: false,
      message: error.message
    });

  }
};

const getUserRides = async (req, res) => {
  try {

    const user_id = req.user.userId;
    const result = await pool.query(
      `
      CALL public.get_user_rides(
        $1,
        NULL
      )
      `,
      [user_id]
    );

    if (
      !result.rows ||
      result.rows.length === 0
    ) {
      return res.status(400).json({
        success: false,
        message: "Unable to fetch rides"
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
      data: response
    });

  } catch (error) {

    console.error(error);

    return res.status(500).json({
      success: false,
      message: error.message
    });

  }
};

// const verifyUserOTP = async (req, res) => {
//   try {

//     const errors = validationResult(req);

//     if (!errors.isEmpty()) {
//       return res.status(400).json({
//         success: false,
//         errors: errors.array()
//       });
//     }

//     const { user_id, otp } = req.body;

//     const result = await pool.query(
//       `
//             CALL public.verify_user_otp(
//                 $1,
//                 $2,
//                 NULL
//             )
//             `,
//       [
//         user_id,
//         otp
//       ]
//     );

//     if (
//       !result.rows ||
//       result.rows.length === 0
//     ) {
//       return res.status(400).json({
//         success: false,
//         message: "Unable to verify OTP"
//       });
//     }
//     const response = result.rows[0].p_response;

//     if (!response.success) {
//       return res.status(400).json({
//         success: false,
//         message: response.message
//       });
//     }

//     const response_user = response.data


//     // Access Token
//     const accessToken = jwt.sign(
//       {
//         userId: response_user.user_id,
//         fullname: response_user.full_name
//       },
//       process.env.JWT_ACCESS_SECRET,
//       {
//         expiresIn: "15m"
//       }
//     );
//     // Refresh Token
//     const refreshToken = jwt.sign(
//       {
//         userId: response_user.user_id
//       },
//       process.env.JWT_REFRESH_SECRET,
//       {
//         expiresIn: "7d"
//       }
//     );

//     return res.status(200).json({
//       success: true,
//       message: response.message,
//       role: "CUSTOMER",
//       data: {
//         response_user,
//         accessToken,
//         refreshToken
//       }
//     });

//   } catch (error) {

//     console.error(error);

//     return res.status(500).json({
//       success: false,
//       message: "Internal Server Error"
//     });
//   }
// };

const verifyUserOTP = async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({
        success: false,
        errors: errors.array(),
      });
    }

    const { user_id, otp } = req.body;

    const result = await pool.query(
      `CALL public.verify_user_otp($1, $2, NULL)`,
      [user_id, otp]
    );

    if (!result.rows || result.rows.length === 0) {
      return res.status(400).json({
        success: false,
        message: "Unable to verify OTP",
      });
    }

    const response = result.rows[0].p_response;
    if (!response.success) {
      return res.status(400).json({
        success: false,
        message: response.message,
      });
    }

    const response_user = response.data;

    // ✅ NEW: generate session token + save to DB
    const sessionToken = crypto.randomUUID();
    const deviceLabel =
      String(req.headers["x-device-label"] || "").slice(0, 200) || null;

    await pool.query(
      `UPDATE public.users
         SET session_token = $1,
             session_device = $2,
             session_updated_at = CURRENT_TIMESTAMP
       WHERE id = $3`,
      [sessionToken, deviceLabel, response_user.user_id]
    );

    // Access Token
    const accessToken = jwt.sign(
      { userId: response_user.user_id, fullname: response_user.full_name },
      process.env.JWT_ACCESS_SECRET,
      { expiresIn: "15m" }
    );

    // Refresh Token
    const refreshToken = jwt.sign(
      { userId: response_user.user_id },
      process.env.JWT_REFRESH_SECRET,
      { expiresIn: "7d" }
    );

    return res.status(200).json({
      success: true,
      message: response.message,
      role: "CUSTOMER",
      data: {
        response_user,
        accessToken,
        refreshToken,
        sessionToken,        // ✅ NEW
      },
    });
  } catch (error) {
    console.error(error);
    return res.status(500).json({
      success: false,
      message: "Internal Server Error",
    });
  }
};

const getActiveRide = async (req, res) => {
  try {
    const user_id = req.user.userId;

    const result = await pool.query(
      `CALL public.get_active_ride($1, NULL)`,
      [user_id]
    );

    if (!result.rows || result.rows.length === 0) {
      return res.status(400).json({
        success: false,
        message: "Unable to fetch active ride",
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
      data: response.data,
      message: response.message,
    });

  } catch (error) {
    console.error("Get Active Ride Error:", error);
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};


const getWallet = async (req, res) => {
  try {
    const userId = req.user.userId;

    // 1. Balance from users table
    const balanceRes = await pool.query(
      `SELECT wallet_balance FROM public.users WHERE id = $1`,
      [userId]
    );

    if (balanceRes.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    const balance = Number(balanceRes.rows[0].wallet_balance || 0);

    // 2. Recent transactions (last 50)
    const txRes = await pool.query(
      `SELECT id, type, amount, description, created_at
       FROM public.wallet_transactions
       WHERE user_id = $1
       ORDER BY created_at DESC
       LIMIT 50`,
      [userId]
    );

    return res.status(200).json({
      success: true,
      data: {
        balance,
        transactions: txRes.rows.map((row) => ({
          id: row.id,
          type: row.type,                     // "credit" | "debit"
          amount: Number(row.amount),
          description: row.description,
          created_at: row.created_at,
        })),
      },
    });
  } catch (error) {
    console.error("Get Wallet Error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch wallet",
    });
  }
};

const addMoneyToWallet = async (req, res) => {
  if (process.env.NODE_ENV === "production") {
    return res.status(403).json({
      success: false,
      message: "Direct wallet top-up is disabled in production. Use Razorpay checkout.",
    });
  }

  const client = await pool.connect();

  try {
    const userId = req.user.userId;
    const { amount } = req.body;

    // Validate amount (in rupees; multiply by 100 if using paise)
    const numericAmount = Number(amount);
    if (
      !Number.isFinite(numericAmount) ||
      numericAmount <= 0 ||
      numericAmount > 100000
    ) {
      return res.status(400).json({
        success: false,
        message: "Amount must be between 1 and 100000",
        field: "amount",
      });
    }

    await client.query("BEGIN");

    // 1. Lock user row to prevent race conditions
    const userRes = await client.query(
      `SELECT wallet_balance FROM public.users WHERE id = $1 FOR UPDATE`,
      [userId]
    );

    if (userRes.rows.length === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    const currentBalance = Number(userRes.rows[0].wallet_balance || 0);
    const newBalance = currentBalance + numericAmount;

    // 2. Insert transaction
    const txRes = await client.query(
      `INSERT INTO public.wallet_transactions
         (user_id, type, amount, description, created_at)
       VALUES ($1, 'CREDIT', $2, $3, CURRENT_TIMESTAMP)
       RETURNING *`,
      [userId, numericAmount, "Wallet Recharge"]
    );

    // 3. Update balance
    await client.query(
      `UPDATE public.users SET wallet_balance = $1 WHERE id = $2`,
      [newBalance, userId]
    );

    await client.query("COMMIT");

    return res.status(200).json({
      success: true,
      message: "Money added to wallet",
      data: {
        balance: newBalance,
        transaction: {
          id: txRes.rows[0].id,
          type: "CREDIT",
          amount: numericAmount,
          description: "Wallet Recharge",
          created_at: txRes.rows[0].created_at,
        },
      },
    });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("Add Money Error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to add money",
    });
  } finally {
    client.release();
  }
};


const debitWallet = async (client, userId, amount, description) => {
  const userRes = await client.query(
    `SELECT wallet_balance FROM public.users WHERE id = $1 FOR UPDATE`,
    [userId]
  );

  const currentBalance = Number(userRes.rows[0]?.wallet_balance || 0);

  if (currentBalance < amount) {
    throw new Error("INSUFFICIENT_BALANCE");
  }

  const newBalance = currentBalance - amount;

  await client.query(
    `INSERT INTO public.wallet_transactions
       (user_id, type, amount, description, created_at)
     VALUES ($1, 'DEBIT', $2, $3, CURRENT_TIMESTAMP)`,
    [userId, amount, description]
  );

  await client.query(
    `UPDATE public.users SET wallet_balance = $1 WHERE id = $2`,
    [newBalance, userId]
  );

  return newBalance;
};

const getNotifications = async (req, res) => {
  try {
    const userId = req.user.userId;

    const limit = Math.min(Number(req.query.limit) || 50, 100);
    const offset = Math.max(Number(req.query.offset) || 0, 0);
    const unreadOnly = req.query.unreadOnly === "true";

    const whereClause = unreadOnly
      ? "WHERE user_id = $1 AND is_read = false"
      : "WHERE user_id = $1";

    const result = await pool.query(
      `SELECT id, title, message, type, is_read, created_at
       FROM public.notifications
       ${whereClause}
       ORDER BY created_at DESC
       LIMIT $2 OFFSET $3`,
      [userId, limit, offset]
    );

    // Count total unread for badge
    const unreadRes = await pool.query(
      `SELECT COUNT(*)::int AS count
       FROM public.notifications
       WHERE user_id = $1 AND is_read = false`,
      [userId]
    );

    return res.status(200).json({
      success: true,
      data: {
        notifications: result.rows,
        unreadCount: unreadRes.rows[0].count,
      },
    });
  } catch (error) {
    console.error("Get Notifications Error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch notifications",
    });
  }
};

const markAsRead = async (req, res) => {
  try {
    const userId = req.user.userId;
    const { id } = req.params;

    const result = await pool.query(
      `UPDATE public.notifications
       SET is_read = true
       WHERE id = $1 AND user_id = $2
       RETURNING id, is_read`,
      [id, userId]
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
    console.error("Mark As Read Error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to mark as read",
    });
  }
};

const markAllAsRead = async (req, res) => {
  try {
    const userId = req.user.userId;

    const result = await pool.query(
      `UPDATE public.notifications
       SET is_read = true
       WHERE user_id = $1 AND is_read = false`,
      [userId]
    );

    return res.status(200).json({
      success: true,
      message: "All marked as read",
      data: { updated: result.rowCount },
    });
  } catch (error) {
    console.error("Mark All Read Error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to mark all as read",
    });
  }
};

// ---------------------------------------------------------
// DELETE /api/general/user/notifications/:id
// Delete one notification
// ---------------------------------------------------------
const deleteNotification = async (req, res) => {
  try {
    const userId = req.user.userId;
    const { id } = req.params;

    const result = await pool.query(
      `DELETE FROM public.notifications
       WHERE id = $1 AND user_id = $2
       RETURNING id`,
      [id, userId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Notification not found",
      });
    }

    return res.status(200).json({
      success: true,
      message: "Deleted",
    });
  } catch (error) {
    console.error("Delete Notification Error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to delete notification",
    });
  }
};

// ---------------------------------------------------------
// Internal helper — call this from other controllers to create
// a notification (e.g. on ride completion, wallet credit, etc.)
// ---------------------------------------------------------
const createNotification = async (client, userId, { title, message, type }) => {
  try {
    const result = await client.query(
      `INSERT INTO public.notifications
         (user_id, title, message, type, is_read, created_at)
       VALUES ($1, $2, $3, $4, false, CURRENT_TIMESTAMP)
       RETURNING *`,
      [userId, title, message, type]
    );
    return result.rows[0];
  } catch (error) {
    console.error("Create Notification Error:", error);
    return null;
  }
};

// ---------------------------------------------------------
// GET /api/general/user/offers
// Returns active + expired offers for the current user
// ---------------------------------------------------------
const getOffers = async (req, res) => {
  try {
    const userId = req.user.userId;

    // 1. All offers (active + expired) with user redemption counts
    const result = await pool.query(
      `SELECT
         o.*,
         COALESCE(r.used_by_user, 0)::int AS used_by_user
       FROM public.offers o
       LEFT JOIN (
         SELECT offer_id, COUNT(*) AS used_by_user
         FROM public.coupon_redemptions
         WHERE user_id = $1
         GROUP BY offer_id
       ) r ON r.offer_id = o.id
       ORDER BY o.valid_until DESC`,
      [userId]
    );

    const now = new Date();

    const active = [];
    const expired = [];

    for (const o of result.rows) {
      const isExpired =
        !o.is_active ||
        new Date(o.valid_until) < now ||
        (o.max_uses !== null && o.current_uses >= o.max_uses) ||
        (o.max_uses_per_user !== null && o.used_by_user >= o.max_uses_per_user);

      const mapped = {
        id: o.id,
        code: o.code,
        title: o.title,
        description: o.description,
        savings: o.savings_text,
        icon: o.icon || "ticket-percent",
        color: o.color || "#22C55E",
        discount_type: o.discount_type,
        discount_value: Number(o.discount_value),
        max_discount: o.max_discount ? Number(o.max_discount) : null,
        min_ride_amount: Number(o.min_ride_amount),
        valid_until: o.valid_until,
        expiry: formatExpiry(o.valid_until),
        used_by_user: o.used_by_user,
      };

      if (isExpired) expired.push(mapped);
      else active.push(mapped);
    }

    return res.status(200).json({
      success: true,
      data: { available: active, expired },
    });
  } catch (error) {
    console.error("Get Offers Error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch offers",
    });
  }
};

// ---------------------------------------------------------
// POST /api/general/user/coupons/validate
// Body: { code, ride_amount }
// Validates a coupon for the given ride amount and returns
// the discount it would apply. Does NOT redeem it.
// ---------------------------------------------------------
const validateCoupon = async (req, res) => {
  try {
    const userId = req.user.userId;
    const { code, ride_amount } = req.body;

    const rideAmount = Number(ride_amount);
    if (!Number.isFinite(rideAmount) || rideAmount <= 0) {
      return res.status(400).json({
        success: false,
        message: "Invalid ride amount",
        field: "ride_amount",
      });
    }

    const offerRes = await pool.query(
      `SELECT * FROM public.offers WHERE UPPER(code) = UPPER($1) LIMIT 1`,
      [code]
    );

    if (offerRes.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Invalid coupon code",
      });
    }

    const offer = offerRes.rows[0];
    const now = new Date();

    // Expiry / activity checks
    if (!offer.is_active) {
      return res.status(400).json({ success: false, message: "This coupon is no longer active" });
    }
    if (new Date(offer.valid_until) < now) {
      return res.status(400).json({ success: false, message: "This coupon has expired" });
    }
    if (new Date(offer.valid_from) > now) {
      return res.status(400).json({ success: false, message: "This coupon is not yet valid" });
    }

    // Global max uses
    if (offer.max_uses !== null && offer.current_uses >= offer.max_uses) {
      return res.status(400).json({ success: false, message: "This coupon is no longer available" });
    }

    // Per-user limit
    if (offer.max_uses_per_user !== null) {
      const usedRes = await pool.query(
        `SELECT COUNT(*)::int AS c
         FROM public.coupon_redemptions
         WHERE offer_id = $1 AND user_id = $2`,
        [offer.id, userId]
      );
      if (usedRes.rows[0].c >= offer.max_uses_per_user) {
        return res.status(400).json({
          success: false,
          message: "You have already used this coupon",
        });
      }
    }

    // Min ride amount
    if (rideAmount < Number(offer.min_ride_amount)) {
      return res.status(400).json({
        success: false,
        message: `Minimum ride amount for this coupon is ₹${offer.min_ride_amount}`,
      });
    }

    // Compute discount
    let discount = 0;
    if (offer.discount_type === "FLAT") {
      discount = Number(offer.discount_value);
    } else if (offer.discount_type === "PERCENT") {
      discount = (rideAmount * Number(offer.discount_value)) / 100;
      if (offer.max_discount) {
        discount = Math.min(discount, Number(offer.max_discount));
      }
    }

    // Never discount more than the ride
    discount = Math.min(discount, rideAmount);
    discount = Math.round(discount * 100) / 100;

    return res.status(200).json({
      success: true,
      data: {
        offer_id: offer.id,
        code: offer.code,
        title: offer.title,
        discount,
        original_amount: rideAmount,
        final_amount: Math.round((rideAmount - discount) * 100) / 100,
      },
    });
  } catch (error) {
    console.error("Validate Coupon Error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to validate coupon",
    });
  }
};

// ---------------------------------------------------------
// Internal helper — call from complete_ride to redeem a coupon
// Must be called inside a DB transaction
// ---------------------------------------------------------
const redeemCoupon = async (client, userId, offerId, rideId, discount) => {
  // Lock the offer row
  const offerRes = await client.query(
    `SELECT current_uses, max_uses FROM public.offers WHERE id = $1 FOR UPDATE`,
    [offerId]
  );
  if (offerRes.rows.length === 0) throw new Error("OFFER_NOT_FOUND");

  const { current_uses, max_uses } = offerRes.rows[0];
  if (max_uses !== null && current_uses >= max_uses) {
    throw new Error("OFFER_EXHAUSTED");
  }

  // Insert redemption
  await client.query(
    `INSERT INTO public.coupon_redemptions (offer_id, user_id, ride_id, discount)
     VALUES ($1, $2, $3, $4)`,
    [offerId, userId, rideId, discount]
  );

  // Increment counter
  await client.query(
    `UPDATE public.offers SET current_uses = current_uses + 1 WHERE id = $1`,
    [offerId]
  );
};

// ---------------------------------------------------------
// Helper: format expiry text like "Valid till 31 Dec 2026"
// ---------------------------------------------------------
function formatExpiry(date) {
  try {
    return `Valid till ${new Date(date).toLocaleDateString("en-IN", {
      day: "2-digit",
      month: "short",
      year: "numeric",
    })}`;
  } catch {
    return "";
  }
}

const getRewards = async (req, res) => {
  try {
    const userId = req.user.userId;

    const userRes = await pool.query(
      `SELECT reward_points FROM public.users WHERE id = $1`,
      [userId]
    );

    if (userRes.rows.length === 0) {
      return res.status(404).json({ success: false, message: "User not found" });
    }

    const points = Number(userRes.rows[0].reward_points || 0);

    const levelsRes = await pool.query(
      `SELECT name, min_points FROM public.reward_levels ORDER BY sort_order ASC`
    );

    const levels = levelsRes.rows.map((r) => ({
      name: r.name,
      min_points: Number(r.min_points),
    }));

    let currentLevel = levels[0];
    let nextLevel = null;

    for (let i = 0; i < levels.length; i++) {
      if (points >= levels[i].min_points) {
        currentLevel = levels[i];
        nextLevel = levels[i + 1] || null;
      }
    }

    const pointsNeeded = nextLevel ? Math.max(0, nextLevel.min_points - points) : 0;

    let progressPercent = 100;
    if (nextLevel) {
      const range = nextLevel.min_points - currentLevel.min_points;
      const earned = points - currentLevel.min_points;
      progressPercent = Math.min(100, Math.max(0, (earned / range) * 100));
    }

    const historyRes = await pool.query(
      `SELECT id, points, type, title, subtitle, icon, color, created_at
       FROM public.reward_transactions
       WHERE user_id = $1
       ORDER BY created_at DESC
       LIMIT 50`,
      [userId]
    );

    return res.status(200).json({
      success: true,
      data: {
        points,
        level: currentLevel.name,
        nextLevel: nextLevel?.name || null,
        pointsNeeded,
        progressPercent: Math.round(progressPercent),
        history: historyRes.rows.map((r) => ({
          id: r.id,
          points: Number(r.points),
          type: r.type,
          title: r.title,
          subtitle: r.subtitle,
          icon: r.icon || "star",
          color: r.color || "#F9C74F",
          created_at: r.created_at,
        })),
      },
    });
  } catch (error) {
    console.error("Get Rewards Error:", error);
    return res.status(500).json({ success: false, message: "Failed to fetch rewards" });
  }
};

const awardPoints = async (client, userId, { points, type, title, subtitle, icon, color, rideId, offerId }) => {
  if (!points) return null;

  const txRes = await client.query(
    `INSERT INTO public.reward_transactions
       (user_id, points, type, title, subtitle, icon, color, ride_id, offer_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     RETURNING *`,
    [userId, points, type, title, subtitle || null, icon || null, color || null, rideId || null, offerId || null]
  );

  await client.query(
    `UPDATE public.users SET reward_points = reward_points + $1 WHERE id = $2`,
    [points, userId]
  );

  return txRes.rows[0];
};

const getAddresses = async (req, res) => {
  try {
    const userId = req.user.userId;

    const result = await pool.query(
      `SELECT id, title, icon, address, latitude, longitude, is_default, created_at
       FROM public.saved_addresses
       WHERE user_id = $1
       ORDER BY is_default DESC, created_at DESC`,
      [userId]
    );

    return res.status(200).json({
      success: true,
      data: result.rows.map((r) => ({
        ...r,
        latitude: r.latitude ? Number(r.latitude) : null,
        longitude: r.longitude ? Number(r.longitude) : null,
      })),
    });
  } catch (error) {
    console.error("Get Addresses Error:", error);
    return res.status(500).json({ success: false, message: "Failed to fetch addresses" });
  }
};

const addAddress = async (req, res) => {
  const client = await pool.connect();
  try {
    const userId = req.user.userId;
    const { title, icon, address, latitude, longitude, is_default } = req.body;

    const countRes = await client.query(
      `SELECT COUNT(*)::int AS c FROM public.saved_addresses WHERE user_id = $1`,
      [userId]
    );
    if (countRes.rows[0].c >= 10) {
      return res.status(400).json({ success: false, message: "Maximum 10 addresses allowed" });
    }

    await client.query("BEGIN");

    const shouldBeDefault = is_default === true || countRes.rows[0].c === 0;

    if (shouldBeDefault) {
      await client.query(
        `UPDATE public.saved_addresses SET is_default = false WHERE user_id = $1`,
        [userId]
      );
    }

    const result = await client.query(
      `INSERT INTO public.saved_addresses
         (user_id, title, icon, address, latitude, longitude, is_default)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       RETURNING *`,
      [userId, title.trim(), icon || "map-marker", address.trim(),
        latitude || null, longitude || null, shouldBeDefault]
    );

    await client.query("COMMIT");

    return res.status(201).json({
      success: true,
      message: "Address added",
      data: result.rows[0],
    });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("Add Address Error:", error);
    return res.status(500).json({ success: false, message: "Failed to add address" });
  } finally {
    client.release();
  }
};

const updateAddress = async (req, res) => {
  const client = await pool.connect();
  try {
    const userId = req.user.userId;
    const { id } = req.params;
    const { title, icon, address, latitude, longitude, is_default } = req.body;

    await client.query("BEGIN");

    const existing = await client.query(
      `SELECT id FROM public.saved_addresses WHERE id = $1 AND user_id = $2`,
      [id, userId]
    );
    if (existing.rows.length === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ success: false, message: "Address not found" });
    }

    if (is_default === true) {
      await client.query(
        `UPDATE public.saved_addresses SET is_default = false WHERE user_id = $1`,
        [userId]
      );
    }

    const result = await client.query(
      `UPDATE public.saved_addresses
       SET title = COALESCE($1, title),
           icon = COALESCE($2, icon),
           address = COALESCE($3, address),
           latitude = COALESCE($4, latitude),
           longitude = COALESCE($5, longitude),
           is_default = COALESCE($6, is_default),
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $7 AND user_id = $8
       RETURNING *`,
      [title?.trim() || null, icon || null, address?.trim() || null,
      latitude ?? null, longitude ?? null,
      typeof is_default === "boolean" ? is_default : null,
        id, userId]
    );

    await client.query("COMMIT");

    return res.status(200).json({
      success: true,
      message: "Address updated",
      data: result.rows[0],
    });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("Update Address Error:", error);
    return res.status(500).json({ success: false, message: "Failed to update address" });
  } finally {
    client.release();
  }
};

const deleteAddress = async (req, res) => {
  const client = await pool.connect();
  try {
    const userId = req.user.userId;
    const { id } = req.params;

    await client.query("BEGIN");

    const deleted = await client.query(
      `DELETE FROM public.saved_addresses
       WHERE id = $1 AND user_id = $2
       RETURNING id, is_default`,
      [id, userId]
    );

    if (deleted.rows.length === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ success: false, message: "Address not found" });
    }

    if (deleted.rows[0].is_default) {
      await client.query(
        `UPDATE public.saved_addresses
         SET is_default = true
         WHERE id = (
           SELECT id FROM public.saved_addresses
           WHERE user_id = $1
           ORDER BY created_at DESC LIMIT 1
         )`,
        [userId]
      );
    }

    await client.query("COMMIT");

    return res.status(200).json({ success: true, message: "Address deleted" });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("Delete Address Error:", error);
    return res.status(500).json({ success: false, message: "Failed to delete address" });
  } finally {
    client.release();
  }
};

const setDefaultAddress = async (req, res) => {
  const client = await pool.connect();
  try {
    const userId = req.user.userId;
    const { id } = req.params;

    await client.query("BEGIN");

    const existing = await client.query(
      `SELECT id FROM public.saved_addresses WHERE id = $1 AND user_id = $2`,
      [id, userId]
    );
    if (existing.rows.length === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ success: false, message: "Address not found" });
    }

    await client.query(
      `UPDATE public.saved_addresses SET is_default = false WHERE user_id = $1`,
      [userId]
    );

    await client.query(
      `UPDATE public.saved_addresses SET is_default = true WHERE id = $1 AND user_id = $2`,
      [id, userId]
    );

    await client.query("COMMIT");

    return res.status(200).json({ success: true, message: "Default updated" });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("Set Default Error:", error);
    return res.status(500).json({ success: false, message: "Failed to set default" });
  } finally {
    client.release();
  }
};


const getReferralInfo = async (req, res) => {
  try {
    const userId = req.user.userId;

    const userRes = await pool.query(
      `SELECT referral_code FROM public.users WHERE id = $1`,
      [userId]
    );

    if (userRes.rows.length === 0) {
      return res.status(404).json({ success: false, message: "User not found" });
    }

    const referralCode = userRes.rows[0].referral_code;

    const statsRes = await pool.query(
      `SELECT
         COUNT(*) FILTER (WHERE status = 'COMPLETED')::int AS completed_count,
         COUNT(*)::int AS total_count,
         COALESCE(SUM(reward_amount) FILTER (WHERE status = 'COMPLETED'), 0) AS total_earned
       FROM public.referrals
       WHERE referrer_id = $1`,
      [userId]
    );

    const historyRes = await pool.query(
      `SELECT
         r.id, r.status, r.reward_amount, r.completed_at, r.created_at,
         u.full_name AS referee_name
       FROM public.referrals r
       JOIN public.users u ON u.id = r.referee_id
       WHERE r.referrer_id = $1
       ORDER BY r.created_at DESC
       LIMIT 50`,
      [userId]
    );

    return res.status(200).json({
      success: true,
      data: {
        referralCode,
        totalEarned: Number(statsRes.rows[0].total_earned),
        completedCount: statsRes.rows[0].completed_count,
        totalCount: statsRes.rows[0].total_count,
        history: historyRes.rows.map((r) => ({
          id: r.id,
          name: r.referee_name,
          status: r.status === "COMPLETED" ? "Completed" : "Pending",
          reward: `₹${Number(r.reward_amount)}`,
        })),
      },
    });
  } catch (error) {
    console.error("Get Referral Info Error:", error);
    return res.status(500).json({ success: false, message: "Failed to fetch referral info" });
  }
};

const applyReferralCode = async (req, res) => {
  const client = await pool.connect();
  try {
    const userId = req.user.userId;
    const { code } = req.body;

    const codeUpper = code.trim().toUpperCase();

    const selfRes = await client.query(
      `SELECT id FROM public.users WHERE id = $1 AND referral_code = $2`,
      [userId, codeUpper]
    );
    if (selfRes.rows.length > 0) {
      return res.status(400).json({ success: false, message: "You cannot use your own referral code" });
    }

    const referrerRes = await client.query(
      `SELECT id FROM public.users WHERE referral_code = $1`,
      [codeUpper]
    );
    if (referrerRes.rows.length === 0) {
      return res.status(404).json({ success: false, message: "Invalid referral code" });
    }

    const referrerId = referrerRes.rows[0].id;

    await client.query("BEGIN");

    const existing = await client.query(
      `SELECT id FROM public.referrals WHERE referee_id = $1`,
      [userId]
    );
    if (existing.rows.length > 0) {
      await client.query("ROLLBACK");
      return res.status(400).json({ success: false, message: "Referral already applied" });
    }

    await client.query(
      `INSERT INTO public.referrals (referrer_id, referee_id, status, reward_amount)
       VALUES ($1, $2, 'PENDING', 100)`,
      [referrerId, userId]
    );

    await client.query(
      `UPDATE public.users SET referred_by = $1 WHERE id = $2`,
      [referrerId, userId]
    );

    await client.query("COMMIT");

    return res.status(200).json({ success: true, message: "Referral code applied" });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("Apply Referral Error:", error);
    return res.status(500).json({ success: false, message: "Failed to apply referral code" });
  } finally {
    client.release();
  }
};

const completeReferral = async (client, refereeId) => {
  const refRes = await client.query(
    `SELECT id, referrer_id, reward_amount
     FROM public.referrals
     WHERE referee_id = $1 AND status = 'PENDING'
     LIMIT 1`,
    [refereeId]
  );

  if (refRes.rows.length === 0) return null;

  const { id, referrer_id, reward_amount } = refRes.rows[0];

  await client.query(
    `UPDATE public.referrals
     SET status = 'COMPLETED', completed_at = CURRENT_TIMESTAMP
     WHERE id = $1`,
    [id]
  );

  await client.query(
    `UPDATE public.users
     SET wallet_balance = wallet_balance + $1
     WHERE id = $2`,
    [reward_amount, referrer_id]
  );

  await client.query(
    `INSERT INTO public.wallet_transactions (user_id, type, amount, description)
     VALUES ($1, 'CREDIT', $2, $3)`,
    [referrer_id, reward_amount, "Referral bonus"]
  );

  return { referrer_id, reward_amount };
};


const searchPlacesController = async (req, res) => {
  try {
    const { q, lat, lng } = req.query;

    if (!q || String(q).trim().length < 3) {
      return res.status(200).json({
        success: true,
        data: [],
        message: "Query too short",
      });
    }

    const results = await searchPlaces(String(q), {
      lat: lat ? parseFloat(String(lat)) : null,
      lng: lng ? parseFloat(String(lng)) : null,
      limit: 10,
    });

    return res.status(200).json({
      success: true,
      data: results,
    });
  } catch (error) {
    console.error("Search Places Error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to search places",
    });
  }
};
const getRouteController = async (req, res) => {
  try {
    const { fromLat, fromLng, toLat, toLng } = req.query;

    if (!fromLat || !fromLng || !toLat || !toLng) {
      return res.status(400).json({
        success: false,
        message: "fromLat, fromLng, toLat, toLng are required",
      });
    }

    const route = await getRoute(
      parseFloat(String(fromLat)),
      parseFloat(String(fromLng)),
      parseFloat(String(toLat)),
      parseFloat(String(toLng))
    );

    return res.status(200).json({ success: true, data: route });
  } catch (error) {
    console.error("Get Route Error:", error);
    return res.status(500).json({
      success: false,
      message: error.message || "Failed to fetch route",
    });
  }
};

const estimateFares = async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({
        success: false,
        errors: errors.array(),
      });
    }

    const {
      distance_km,
      duration_min,
      is_night,
      vehicle_type,
      pickup_address,
      drop_address,
      pickup_latitude,
      pickup_longitude,
      drop_latitude,
      drop_longitude,
    } = req.body;

    const [resolvedPickupAddress, resolvedDropAddress] = await Promise.all([
      resolveAddressIfPlaceholder(pickup_address, pickup_latitude, pickup_longitude),
      resolveAddressIfPlaceholder(drop_address, drop_latitude, drop_longitude),
    ]);

    // Calculate fares from DB fare_rules + commission_rules (with Kohima Checkpoint local pricing)
    const vehicles = await estimateAllVehicleFaresFromDb(pool, {
      pickup_address: resolvedPickupAddress,
      drop_address: resolvedDropAddress,
      pickup_latitude: pickup_latitude !== undefined ? Number(pickup_latitude) : null,
      pickup_longitude: pickup_longitude !== undefined ? Number(pickup_longitude) : null,
      drop_latitude: drop_latitude !== undefined ? Number(drop_latitude) : null,
      drop_longitude: drop_longitude !== undefined ? Number(drop_longitude) : null,
      distance_km: Number(distance_km) || 0,
      duration_min: Number(duration_min) || 0,
      is_night: is_night === true,
      vehicle_type: vehicle_type || null,
    });


    // const result = await pool.query(
    //   `CALL public.estimate_fares($1, $2, $3, $4, NULL)`,
    //   [
    //     distance_km,
    //     duration_min,
    //     is_night === true,
    //     vehicle_type || null,
    //   ]
    // );

    // if (!result.rows || result.rows.length === 0) {
    //   return res.status(400).json({
    //     success: false,
    //     message: "Unable to estimate fares",
    //   });
    // }

    // const response = result.rows[0].p_response;

    // if (!response.success) {
    //   return res.status(400).json({
    //     success: false,
    //     message: response.message,
    //   });
    // }

    return res.status(200).json({
      success: true,
      data: {
        vehicles,
      },
    });
  } catch (error) {
    console.error("Estimate Fares Error:", error);
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

const getRideById = async (req, res) => {
  try {
    const userId = req.user.userId;
    const { id } = req.params;

    const result = await pool.query(
      `SELECT
         r.id, r.ride_unique_id, r.user_id, r.driver_id, r.vehicle_id,
         r.pickup_address, r.pickup_latitude, r.pickup_longitude,
         r.drop_address, r.drop_latitude, r.drop_longitude,
         r.distance, r.estimated_time, r.actual_time,
         r.ride_status, r.fare_amount, r.discount_amount, r.tax_amount,
         r.final_amount, r.payment_method, r.payment_status,
         r.ride_otp,
         r.ride_started_at, r.ride_completed_at, r.created_at,
         d.full_name  AS driver_name,
         d.phone      AS driver_phone,
         d.profile_image AS driver_image,
         d.rating     AS driver_avg_rating,
         d.current_latitude  AS driver_current_lat,     -- ✅ from drivers
         d.current_longitude AS driver_current_lng,     -- ✅ from drivers
         v.vehicle_type, v.vehicle_number, v.vehicle_model, v.vehicle_color,
         dbd.upi_id   AS driver_upi_id 
       FROM public.rides r
       LEFT JOIN public.drivers  d ON d.id = r.driver_id
       LEFT JOIN public.vehicles v ON v.id = r.vehicle_id
              LEFT JOIN public.driver_bank_details dbd ON dbd.driver_id = d.id  -- ✅ NEW

       WHERE r.id = $1 AND r.user_id = $2
       LIMIT 1`,
      [id, userId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, message: "Ride not found" });
    }

    const r = result.rows[0];
    const driver = r.driver_id
      ? {
        driver_id: r.driver_id,
        full_name: r.driver_name,
        phone: r.driver_phone,
        profile_image: r.driver_image,
        rating: r.driver_avg_rating,
        vehicle_type: r.vehicle_type,
        vehicle_number: r.vehicle_number,
        vehicle_model: r.vehicle_model,
        vehicle_color: r.vehicle_color,
        upi_id: r.driver_upi_id, 
      }
      : null;

    return res.status(200).json({
      success: true,
      data: {
        id: r.id,
        ride_unique_id: r.ride_unique_id,
        user_id: r.user_id,
        driver_id: r.driver_id,
        vehicle_id: r.vehicle_id,
        pickup_address: r.pickup_address,
        pickup_latitude: r.pickup_latitude,
        pickup_longitude: r.pickup_longitude,
        drop_address: r.drop_address,
        drop_latitude: r.drop_latitude,
        drop_longitude: r.drop_longitude,
        distance: r.distance,
        estimated_time: r.estimated_time,
        actual_time: r.actual_time,
        ride_status: r.ride_status,
        fare_amount: r.fare_amount,
        discount_amount: r.discount_amount,
        tax_amount: r.tax_amount,
        final_amount: r.final_amount,
        payment_method: r.payment_method,
        payment_status: r.payment_status,
        ride_otp: r.ride_otp,
        ride_started_at: r.ride_started_at,
        ride_completed_at: r.ride_completed_at,
        created_at: r.created_at,
        driver,
        driver_current_lat: r.driver_current_lat,
        driver_current_lng: r.driver_current_lng,
      },
    });
  } catch (error) {
    console.error("Get Ride By Id Error:", error);
    return res.status(500).json({ success: false, message: "Failed to fetch ride" });
  }
};

const rateRide = async (req, res) => {
  const client = await pool.connect();
  try {
    const userId = req.user.userId;
    const { id } = req.params;
    const { rating, review } = req.body;

    const r = Number(rating);
    if (!Number.isFinite(r) || r < 1 || r > 5) {
      return res.status(400).json({ success: false, message: "Rating must be 1–5" });
    }

    await client.query("BEGIN");

    // Fetch the ride to validate + get driver_id
    const rideRes = await client.query(
      `SELECT id, user_id, driver_id, ride_status
       FROM public.rides
       WHERE id = $1 AND user_id = $2
       LIMIT 1`,
      [id, userId]
    );

    if (rideRes.rows.length === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ success: false, message: "Ride not found" });
    }

    const ride = rideRes.rows[0];

    if (ride.ride_status !== "COMPLETED") {
      await client.query("ROLLBACK");
      return res.status(400).json({ success: false, message: "Ride is not completed yet" });
    }

    if (!ride.driver_id) {
      await client.query("ROLLBACK");
      return res.status(400).json({ success: false, message: "No driver to rate" });
    }

    // ✅ Insert into public.reviews
    const insertRes = await client.query(
      `INSERT INTO public.reviews (ride_id, user_id, driver_id, rating, review)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, rating, review, created_at`,
      [ride.id, userId, ride.driver_id, r, review?.trim() || null]
    );

    await client.query("COMMIT");

    return res.status(200).json({
      success: true,
      message: "Rating saved",
      data: insertRes.rows[0],
    });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("Rate Ride Error:", error);

    // Handle duplicate rating (if you add a unique constraint on ride_id)
    if (error.code === "23505") {
      return res.status(409).json({
        success: false,
        message: "You have already rated this ride",
      });
    }

    return res.status(500).json({ success: false, message: "Failed to save rating" });
  } finally {
    client.release();
  }
};

const getUnpaidRides = async (req, res) => {
  try {
    const userId = req.user.userId;
    const unpaidRide = await findCustomerUnpaidRide(pool, userId);

    return res.json({
      success: true,
      data: unpaidRide,
    });
  } catch (e) {
    console.error("getUnpaidRides error:", e);
    return res.status(500).json({ success: false, message: e.message });
  }
};

const uploadUserAvatar = async (req, res) => {
  try {
    const userId = req.user?.userId;
    if (!userId) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }
    if (!req.file) {
      return res.status(400).json({ success: false, message: "No file uploaded" });
    }

    // Relative path served by app.use("/uploads", static)
    const relativeUrl = `/uploads/profile/${req.file.filename}`;

    // Update DB
    const result = await pool.query(
      `UPDATE public.users
         SET profile_image = $1, updated_at = CURRENT_TIMESTAMP
       WHERE id = $2
       RETURNING id, profile_image`,
      [relativeUrl, userId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, message: "User not found" });
    }

    return res.status(200).json({
      success: true,
      message: "Profile picture updated",
      data: { profile_image: relativeUrl },
    });
  } catch (err) {
    console.error("uploadUserAvatar error:", err);
    return res.status(500).json({ success: false, message: "Upload failed" });
  }
};

const reverseGeocodeController = async (req, res) => {
  try {
    const { lat, lng } = req.query;

    const latitude = parseFloat(String(lat));
    const longitude = parseFloat(String(lng));

    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
      return res.status(400).json({
        success: false,
        message: "lat and lng are required and must be numbers",
      });
    }

    if (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
      return res.status(400).json({
        success: false,
        message: "Invalid coordinates",
      });
    }

    const result = await reverseGeocode(latitude, longitude);

    return res.status(200).json({
      success: true,
      data: result,
    });
  } catch (error) {
    console.error("Reverse Geocode Controller Error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to reverse geocode",
    });
  }
};

const boostRideFare = async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({
        success: false,
        errors: errors.array(),
        message: errors.array()[0]?.msg || "Invalid extra amount",
      });
    }

    const userId = req.user.userId;
    const rideId = Number(req.params.id);
    const extra = Math.round(Number(req.body.extra_amount) * 100) / 100;

    if (!Number.isFinite(rideId) || rideId <= 0) {
      return res.status(400).json({ success: false, message: "Invalid ride ID" });
    }
    if (!Number.isFinite(extra) || extra < 1 || extra > 5000) {
      return res.status(400).json({
        success: false,
        message: "Extra amount must be between ₹1 and ₹5,000",
      });
    }

    const rideRes = await pool.query(
      `SELECT id, user_id, ride_unique_id, ride_status,
              pickup_address, pickup_latitude, pickup_longitude,
              drop_address, drop_latitude, drop_longitude,
              distance, estimated_time,
              fare_amount, discount_amount, tax_amount, final_amount,
              commission_amount, net_amount, payment_method, created_at
       FROM public.rides
       WHERE id = $1 AND user_id = $2
       LIMIT 1`,
      [rideId, userId]
    );

    if (rideRes.rows.length === 0) {
      return res.status(404).json({ success: false, message: "Ride not found" });
    }

    const ride = rideRes.rows[0];

    if (ride.ride_status !== "SEARCHING") {
      return res.status(400).json({
        success: false,
        message: "Extra fare can only be added while searching for a driver.",
      });
    }

    const currentFare = Number(ride.fare_amount || ride.final_amount || 0);
    const currentFinal = Number(ride.final_amount || 0);

    const newFareAmount = Number((currentFare + extra).toFixed(2));
    const newFinalAmount = Number((currentFinal + extra).toFixed(2));

    // Recalculate commission using DB rules matching ride region (Kohima vs Outside Nagaland)
    const pricingMode = detectPricingMode(ride);
    const newCommission = await calculateCommissionFromDb(pool, newFareAmount, pricingMode);
    const newNetAmount = Math.max(0, Number((newFareAmount - newCommission).toFixed(2)));

    // Validate wallet balance if customer is paying via Wallet
    if (ride.payment_method === "Wallet") {
      const walletRes = await pool.query(
        `SELECT wallet_balance FROM public.users WHERE id = $1 LIMIT 1`,
        [userId]
      );
      const balance = Number(walletRes.rows[0]?.wallet_balance || 0);
      if (balance < newFinalAmount) {
        return res.status(400).json({
          success: false,
          field: "wallet_balance",
          message: `Insufficient wallet balance for boosted fare. Need ₹${newFinalAmount.toFixed(2)}, have ₹${balance.toFixed(2)}.`,
          required: newFinalAmount,
          available: balance,
        });
      }
    }

    const updateRes = await pool.query(
      `UPDATE public.rides
       SET fare_amount = $1,
           final_amount = $2,
           commission_amount = $3,
           net_amount = $4,
           updated_at = NOW()
       WHERE id = $5 AND user_id = $6 AND ride_status = 'SEARCHING'
       RETURNING id, user_id, ride_unique_id, ride_status,
                 pickup_address, pickup_latitude, pickup_longitude,
                 drop_address, drop_latitude, drop_longitude,
                 distance, estimated_time,
                 fare_amount, discount_amount, tax_amount, final_amount,
                 commission_amount, net_amount, payment_method, created_at`,
      [newFareAmount, newFinalAmount, newCommission, newNetAmount, rideId, userId]
    );

    if (updateRes.rows.length === 0) {
      return res.status(400).json({
        success: false,
        message: "Ride is no longer searching for a driver.",
      });
    }

    const updatedRide = updateRes.rows[0];

    // Immediately notify nearby drivers with the boosted fare
    try {
      const nearbyDrivers = await getNearbyDriversForSocket(
        updatedRide.pickup_latitude,
        updatedRide.pickup_longitude
      );
      if (nearbyDrivers.length > 0) {
        emitRideToDrivers(
          nearbyDrivers,
          {
            ...updatedRide,
            fare_boosted: true,
            boost_added: extra,
          },
          { isBoost: true }
        );
      }
    } catch (broadcastErr) {
      console.warn("Boost fare broadcast warning:", broadcastErr.message);
    }

    return res.status(200).json({
      success: true,
      message: `Added ₹${extra} extra. New fare is ₹${newFinalAmount}.`,
      data: {
        ...updatedRide,
        extra_added: extra,
      },
    });
  } catch (error) {
    console.error("Boost Ride Fare Error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to boost ride fare",
    });
  }
};

module.exports = {
  boostRideFare,
  searchPlacesController,
  getRouteController,
  loginUser,
  registerUser,
  updateUserProfile,
  createRide,
  getNearbyDrivers,
  getUserRides,
  verifyUserOTP,
  getActiveRide,
  getWallet,
  addMoneyToWallet,
  debitWallet,
  getNotifications,
  markAsRead,
  markAllAsRead,
  deleteNotification,
  createNotification,
  getOffers,
  validateCoupon,
  redeemCoupon,
  getRewards,
  awardPoints,
  getAddresses,
  addAddress,
  updateAddress,
  deleteAddress,
  setDefaultAddress,
  getReferralInfo,
  applyReferralCode,
  completeReferral,
  estimateFares,
  rateRide,
  getRideById,
  getUnpaidRides,
  uploadUserAvatar,
  reverseGeocodeController,
  forgotUserPassword,
  verifyUserResetOtp,
  resetUserPassword,
};