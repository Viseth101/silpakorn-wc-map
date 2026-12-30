// === Imports & Configuration ===
require("dotenv").config();
const path = require("path");

// 🌟 NEW: Cloudinary & MySQL packages
const cloudinary = require("cloudinary").v2;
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
    queueLimit: 0,
    // Railway's MySQL uses a self-signed certificate: the connection is encrypted, but the certificate is not verified.
    ssl: { rejectUnauthorized: false }
});

// === Cloudinary Setup ===
// Cloudinary automatically uses the CLOUDINARY_URL in your .env file
function uploadImage(buffer) {
    return new Promise((resolve, reject) => {
        cloudinary.uploader.upload_stream({
            folder: "silpakorn_wc", // Creates a folder in your Cloudinary account
            allowed_formats: ["jpg", "jpeg", "png", "webp"],
            transformation: [{ width: 1000, crop: "limit" }] // Automatically optimizes huge photos!
        }, (err, result) => err ? reject(err) : resolve({ url: result.secure_url, publicId: result.public_id }))
            .end(buffer);
    });
}
const deleteImage = (publicId) => cloudinary.uploader.destroy(publicId);

const app = createApp({
    pool,
    uploadImage,
    deleteImage,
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
