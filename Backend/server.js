// === Imports & Configuration ===
require("dotenv").config();
const multer = require("multer");
const path = require("path");

// 🌟 NEW: Cloudinary & MySQL packages
const cloudinary = require("cloudinary").v2;
const { CloudinaryStorage } = require("multer-storage-cloudinary");
const mysql = require("mysql2/promise");

const { createApp } = require("./app");

// === Database Connection Pool ===
// A "Pool" keeps the connection alive and handles multiple users simultaneously!
if (!process.env.DATABASE_URL) {
    console.warn("DATABASE_URL is not set. Backend cannot connect to MySQL.");
}
const pool = mysql.createPool({
    uri: process.env.DATABASE_URL,
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0
});

// === Cloudinary Setup ===
// Cloudinary automatically uses the CLOUDINARY_URL in your .env file
const storage = new CloudinaryStorage({
    cloudinary: cloudinary,
    params: {
        folder: "silpakorn_wc", // Creates a folder in your Cloudinary account
        allowed_formats: ["jpg", "jpeg", "png", "webp"],
        transformation: [{ width: 1000, crop: "limit" }] // Automatically optimizes huge photos!
    },
});
const upload = multer({
    storage: storage,
    limits: { fileSize: 5 * 1024 * 1024 } // 5MB Limit
});

const app = createApp({
    pool,
    uploadImage: upload.single('image'),
    config: {
        adminPassword: process.env.ADMIN_PASSWORD,
        sessionSecret: process.env.SESSION_SECRET,
        secureCookies: process.env.NODE_ENV === "production",
        mapsApiKey: process.env.GOOGLE_API_KEY,
        frontendPath: process.env.FRONTEND_PATH ? path.resolve(process.env.FRONTEND_PATH) : path.join(__dirname, "..", "Frontend"),
    },
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => { console.log(`Server is running on port ${PORT}`); });
