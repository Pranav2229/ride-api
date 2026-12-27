const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const rfs = require("rotating-file-stream");
const morgan = require("morgan");
const { rateLimit, ipKeyGenerator } = require("express-rate-limit");
const compression = require("compression");
const cookieParser = require('cookie-parser')
const fs = require("fs");
const path = require("path");
const pool = require("./middleware/db.connection")
const razorpayWebhook = require("./controllers/UserAuthentication/Payment.Controller.js")
require("dotenv").config();
// const errorHandler = require("./middleware/ErrorHandler.js");
// const sqlInjectionProtection = require("./middleware/sqlInjectionProtection.js");
const app = express();

// Middlewares
app.use(cors({
    origin: "*", // Allow multiple domains
    credentials: true,
    methods: "GET,HEAD,PUT,PATCH,POST,DELETE",
    allowedHeaders: "Content-Type, Authorization"
}));

app.use(helmet({
    contentSecurityPolicy: {
        directives: {
            defaultSrc: ["'self'"],
            scriptSrc: ["'self'", "https://trusted-scripts.com"],
            styleSrc: ["'self'", "https://trusted-styles.com"],
            imgSrc: ["'self'", "data:", "https://trusted-images.com"],
        }
    },
    hsts: {
        maxAge: 31536000, // 1 year
        includeSubDomains: true,
        preload: true
    }
}));
app.use(express.json()); // Body parsing
app.use(compression()); // Response compression
app.use(morgan("dev")); // Logging
app.use(express.urlencoded({ extended: true }))
app.use('/public', express.static(path.join(__dirname, 'public'), {
    dotfiles: 'deny', // Prevents access to hidden files
    extensions: ['html', 'css', 'js'], // Restrict file types
}));
app.use(cookieParser(process.env.COOKIE_SECRET, {
    httpOnly: true, // Prevents client-side JS access
    secure: process.env.NODE_ENV === 'production', // Only HTTPS in production
    sameSite: "strict", // Prevents CSRF attacks
}));

//Sql Injuction 
// app.use(sqlInjectionProtection);


// Rate Limiting (Prevent DDoS Attacks)
const limiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 1000,
    keyGenerator: (req) => ipKeyGenerator(req),
});
app.use(limiter);

// Cache-Control
// app.use((req, res, next) => {
//     res.setHeader("Cache-Control", "public, max-age=3600, immutable"); // Cache for 1 hour
//     next();
// });

require("./services/rideScheduler.js")(pool);


// app.use(
//     "/public",
//     express.static(path.join(__dirname, "public"), {
//         dotfiles: "deny",
//         extensions: ["html", "css", "js"],
//         maxAge: "1h",           // ✅ cache static for 1 hour
//         immutable: true,
//     })
// );

app.use(
    "/uploads",
    (req, res, next) => {
        // Allow any origin to load images
        res.setHeader("Access-Control-Allow-Origin", "*");
        res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
        // Remove any blocking headers set by middleware above
        res.removeHeader("Cross-Origin-Embedder-Policy");
        next();
    },
    express.static(path.join(__dirname, "uploads"), {
        setHeaders: (res) => {
            res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
        },
    })
);

// app.use(
//     "/uploads",
//     express.static(path.join(__dirname, "uploads"))
// );
app.use(
    "/public",
    express.static(path.join(__dirname, "public"), {
        dotfiles: "deny",
        extensions: ["html", "css", "js"],
        maxAge: "1h",           // ✅ cache static for 1 hour
        immutable: true,
    })
);

// app.post(
//     "/api/webhooks/razorpay",
//     express.raw({ type: "application/json" }),
//     razorpayWebhook
// );


// 2. Everything else (APIs) = no cache
app.use((req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
});

const logFormat = process.env.NODE_ENV === "production" ? "combined" : "dev";

const accessLogStream = rfs.createStream("access.log", {
    interval: "1d", // Rotate daily
    path: path.join(__dirname, "logs")
});

app.use(morgan(logFormat, { stream: accessLogStream }));

const Userrouter = require('./routes/UserRoutes/User.routes.js')
const Driverrouter = require('./routes/DriverRoutes/Driver.routes.js')
const Commonrouter = require('./routes/UserDriverRoutes/User_Driver.routes.js')
const Paymentrouter = require('./routes/UserRoutes/Payment.routes.js')
const Adminrouter = require('./routes/AdminRoutes/Admin.routes.js')


// User Routes
app.use(`${process.env.BASE_NAVIGATE}user`, Userrouter)


// Driver Routes
app.use(`${process.env.BASE_NAVIGATE}driver`, Driverrouter)

// Common Routes
app.use(`${process.env.BASE_NAVIGATE}user_driver`, Commonrouter)

app.use(`${process.env.BASE_NAVIGATE}user/payment`, Paymentrouter)

app.use(`${process.env.BASE_NAVIGATE}admin`, Adminrouter)


app.get('/delete-account', (req, res) => {
  res.send(`
    <!DOCTYPE html>
    <html>
    <head><title>Account Deletion - BuddyRide</title></head>
    <body style="font-family: sans-serif; max-width: 600px; margin: 40px auto; padding: 20px;">
      <h1>Account and Data Deletion Request</h1>
      <p><strong>App Name:</strong> BuddyRide</p>

      <h2>How to Request Deletion</h2>
      <p>Send an email to <strong>supportbuddyride@gmail.com</strong> with the subject "Account Deletion Request".</p>
      <p>Include the phone number or email address you registered with so we can locate your account.</p>

      <h2>Data We Delete</h2>
      <ul>
        <li>Your account profile (name, phone number, email)</li>
        <li>Saved addresses and preferences</li>
        <li>App usage data</li>
      </ul>

      <h2>Data We Retain (and Why)</h2>
      <ul>
        <li>Ride history and payment records: retained for 8 years as required by tax and accounting regulations.</li>
        <li>Data related to unresolved disputes or fraud prevention: retained until the matter is resolved.</li>
      </ul>

      <p>We will process your request within 7 business days.</p>
    </body>
    </html>
  `);
});
app.get('/', (req, res) => {
    res.status(200).json({
        status: "success",
        message: "Ride API is running smoothly! 🚀"
    });
});

// 404 Route Handler
app.use((req, res, next) => {
    res.status(404).json({ status: "error", message: "Route not found" });
});

// Global Error Handler (Always at the end)
// app.use(errorHandler);
module.exports = { app }; // Export only the app
