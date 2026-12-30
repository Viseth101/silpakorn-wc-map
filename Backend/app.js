// === Imports ===
const express = require("express");
const helmet = require("helmet");
const fsSync = require("fs");
const crypto = require("crypto");
const rateLimit = require("express-rate-limit");
const cookieSession = require("cookie-session");
const multer = require("multer");

const SESSION_MAX_AGE_MS = 2 * 60 * 60 * 1000; // 2 hours

// Hash first so both buffers have the same length (timingSafeEqual requires it).
function passwordMatches(given, expected) {
    if (typeof given !== "string") return false;
    const hash = (s) => crypto.createHash("sha256").update(s).digest();
    return crypto.timingSafeEqual(hash(given), hash(expected));
}

// === Utility Helpers ===
const CAMPUS_BOUNDS = { south: 13.812, north: 13.835, west: 100.020, east: 100.060 };

function isWithinCampus(lat, lng) {
    return (lat >= CAMPUS_BOUNDS.south && lat <= CAMPUS_BOUNDS.north && lng >= CAMPUS_BOUNDS.west && lng <= CAMPUS_BOUNDS.east);
}

function sanitizeInput(str) {
    if (!str || typeof str !== 'string') return typeof str === 'number' ? str.toString() : "";
    return str.replace(/[&<>'"]/g, (tag) => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;"})[tag]);
}

function checkAccessRole(accessText) {
    if (!accessText) return "all";
    const text = accessText.toLowerCase();
    if (text.includes("staff")) return "staff";
    if (text.includes("student")) return "student";
    return "all";
}

// === Image Uploads ===
const BAD_IMAGE = "Image must be a JPG, PNG or WebP file under 5 MB.";
const imageParser = multer({
    storage: multer.memoryStorage(), // nothing leaves the server until the route's checks pass
    limits: { fileSize: 5 * 1024 * 1024, files: 1 }
}).single("image");

// Trust the file's bytes, not its name or the browser's claimed type.
function isImage(buf) {
    const jpeg = buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
    const png = buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const webp = buf.subarray(0, 4).toString("latin1") === "RIFF" && buf.subarray(8, 12).toString("latin1") === "WEBP";
    return jpeg || png || webp;
}

function parseImage(req, res, next) {
    imageParser(req, res, (err) => {
        if (err instanceof multer.MulterError) return res.status(400).json({ error: BAD_IMAGE });
        if (err) return next(err);
        if (req.file && !isImage(req.file.buffer)) return res.status(400).json({ error: BAD_IMAGE });
        next();
    });
}

// === Database Read Retry ===
// The database sleeps when idle, so the first query after a pause can lose or be refused its connection.
const RETRYABLE_DB_ERRORS = new Set(["PROTOCOL_CONNECTION_LOST", "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT"]);
const DB_READ_RETRIES = 4;

function createApp({ pool, uploadImage, deleteImage, config }) {
    if (!config.adminPassword) throw new Error("ADMIN_PASSWORD is not set. Refusing to start.");
    if (!config.sessionSecret) throw new Error("SESSION_SECRET is not set. Refusing to start.");

    const app = express();
    const ADMIN_PASSWORD = config.adminPassword;
    const dbRetryDelayMs = config.dbRetryDelayMs ?? 2000;

    // Reads only. Never use this for writes: a retried write could save a place twice.
    async function readWithRetry(sql, params) {
        for (let attempt = 0; ; attempt++) {
            try {
                return await pool.query(sql, params);
            } catch (err) {
                if (attempt >= DB_READ_RETRIES || !RETRYABLE_DB_ERRORS.has(err.code)) throw err;
                console.warn(`DB read failed (${err.code}), retry ${attempt + 1}/${DB_READ_RETRIES} in ${dbRetryDelayMs}ms`);
                await new Promise((resolve) => setTimeout(resolve, dbRetryDelayMs));
            }
        }
    }

    // Railway puts exactly one proxy in front of the app: trust that hop for client IP and HTTPS.
    app.set("trust proxy", 1);

    // === Rate Limiting ===
    const submitLimiter = rateLimit({
        windowMs: 15 * 60 * 1000,
        max: 10,
        message: { error: "Too many submissions. Please try again later." }
    });
    const loginLimiter = rateLimit({
        windowMs: 15 * 60 * 1000,
        max: 5,
        skipSuccessfulRequests: true, // only failed logins count
        message: { success: false, error: "Too many failed logins. Please try again later." }
    });

    // === Middleware ===
    app.use(helmet({ contentSecurityPolicy: false, crossOriginEmbedderPolicy: false }));
    app.use(express.json());
    app.use(cookieSession({
        name: "admin_session",
        secret: config.sessionSecret,
        maxAge: SESSION_MAX_AGE_MS,
        httpOnly: true,
        sameSite: "strict",
        secure: Boolean(config.secureCookies),
    }));

    // Cookie maxAge is only a hint to the browser; enforce the 2h limit on the server too.
    function requireAdmin(req, res, next) {
        const session = req.session;
        if (session && session.admin && typeof session.loginAt === "number" && Date.now() - session.loginAt < SESSION_MAX_AGE_MS) {
            return next();
        }
        req.session = null;
        res.status(401).json({ error: "Unauthorized" });
    }

    // Call only after all request checks pass. Uploads the image, then runs `save` in a
    // transaction; if the DB work fails, the uploaded image is deleted again.
    async function saveWithImage(file, save) {
        const image = file ? await uploadImage(file.buffer) : null;
        let connection;
        try {
            connection = await pool.getConnection();
            await connection.beginTransaction();
            await save(connection, image ? image.url : "");
            await connection.commit();
        } catch (err) {
            if (connection) await connection.rollback().catch((e) => console.error("Rollback failed:", e));
            if (image) await deleteImage(image.publicId).catch((e) => console.error("Failed to delete orphan image:", image.publicId, e));
            throw err;
        } finally {
            if (connection) connection.release();
        }
    }

    if (config.frontendPath && fsSync.existsSync(config.frontendPath)) {
        app.use(express.static(config.frontendPath));
    }

    // ==========================================
    // API ENDPOINTS
    // ==========================================

    app.get("/api/config", (req, res) => { 
        res.json({ mapsApiKey: config.mapsApiKey }); 
    });

    app.post("/api/admin-login", loginLimiter, (req, res) => {
        if (passwordMatches(req.body?.password, ADMIN_PASSWORD)) {
            req.session = { admin: true, loginAt: Date.now() };
            res.json({ success: true });
        } else {
            res.status(401).json({ success: false, error: "Incorrect password" });
        }
    });

    app.post("/api/logout", (req, res) => {
        req.session = null;
        res.json({ success: true });
    });

    // 🌟 1. GET ALL PLACES FOR THE CLIENT MAP
    app.get("/wc", async (req, res) => {
        try {
            const lang = req.query.lang || "en";
            const safeLang = ["en", "cn", "kh", "th"].includes(lang) ? lang : "en";

            // SQL Magic: Joins the main table with the translations table, falling back to English if the requested language is missing!
            const query = `
                SELECT r.id, r.lat, r.lng, r.operating_hours, r.access_type, r.img_url, r.is_pending,
                       COALESCE(t1.name, t2.name) AS building,
                       COALESCE(t1.note, t2.note) AS notes
                FROM restrooms r
                LEFT JOIN restroom_translations t1 ON r.id = t1.restroom_id AND t1.language_code = ?
                LEFT JOIN restroom_translations t2 ON r.id = t2.restroom_id AND t2.language_code = 'en'
            `;
        
            const [rows] = await readWithRetry(query, [safeLang]);

            // Map it to match what your frontend script.js expects
            const mappedData = rows.map(row => ({
                id: row.id,
                lat: parseFloat(row.lat),
                lng: parseFloat(row.lng),
                img: row.img_url || "",
                building: row.building || "Unknown WC",
                operatingHours: row.operating_hours,
                notes: row.notes || "",
                accessType: row.access_type,
                isPending: row.is_pending === 1
            }));

            res.json(mappedData);
        } catch (err) {
            console.error("Error fetching map data:", err);
            res.status(500).json({ error: "Server error fetching map data." });
        }
    });

    // 🌟 HELPER: Fetch grouped places for Admin Dashboard
    async function fetchAdminPlaces(isPendingStatus) {
        const query = `
            SELECT r.id, r.lat, r.lng, r.operating_hours, r.access_type, r.img_url, 
                   t.language_code, t.name, t.note
            FROM restrooms r
            LEFT JOIN restroom_translations t ON r.id = t.restroom_id
            WHERE r.is_pending = ?
        `;
        const [rows] = await readWithRetry(query, [isPendingStatus]);

        // Group the flat SQL rows back into nice JSON objects for the admin UI
        const placesMap = {};
        rows.forEach(row => {
            if (!placesMap[row.id]) {
                placesMap[row.id] = {
                    id: row.id, lat: parseFloat(row.lat), lng: parseFloat(row.lng),
                    operatingHours: row.operating_hours, accessType: row.access_type, img: row.img_url || "",
                    names: {}, note: "" // We will use the English note for the admin display
                };
            }
            if (row.language_code) {
                placesMap[row.id].names[row.language_code] = row.name;
                if (row.language_code === 'en') placesMap[row.id].note = row.note;
            }
        });
        return Object.values(placesMap);
    }

    app.get("/api/pending", requireAdmin, async (req, res) => {
        try { 
            res.json(await fetchAdminPlaces(true)); 
        } 
        catch (err) { 
            console.error("Failed to fetch pending places:", err);
            res.status(500).json({ error: "Failed to fetch pending places." }); 
        }
    });

    app.get("/api/all-places", requireAdmin, async (req, res) => {
        try { 
            res.json(await fetchAdminPlaces(false)); 
        } 
        catch (err) { 
            console.error("Failed to fetch all places:", err);
            res.status(500).json({ error: "Failed to fetch all places." }); 
        }
    });

    // 🌟 2. SUBMIT NEW PLACE (With Cloudinary!)
    app.post("/api/submit-place", submitLimiter, parseImage, async (req, res) => {
        try {
            let { lat, lng } = req.body;
            lat = parseFloat(lat); lng = parseFloat(lng);
            if (isNaN(lat) || isNaN(lng) || !isWithinCampus(lat, lng)) {
                throw new Error("Invalid or out of bounds coordinates.");
            }

            const openTime = sanitizeInput(req.body.openTime);
            const accessType = checkAccessRole(req.body.access);
            const note = sanitizeInput(req.body.note);

            let namesObj;
            try {
                namesObj = req.body.names ? JSON.parse(req.body.names) : { en: req.body.title || "Unnamed" };
            } catch (parseErr) {
                throw new Error("Invalid names payload.");
            }
            if (!namesObj || typeof namesObj !== "object") throw new Error("Invalid names payload.");

            await saveWithImage(req.file, async (connection, imgUrl) => {
                // 1. Insert into Main Table
                const [result] = await connection.execute(
                    `INSERT INTO restrooms (lat, lng, operating_hours, access_type, img_url, is_pending) VALUES (?, ?, ?, ?, ?, true)`,
                    [lat, lng, openTime, accessType, imgUrl]
                );
                const newId = result.insertId;

                // 2. Insert Translations
                for (const [lang, name] of Object.entries(namesObj)) {
                    if (name && name.trim() !== "") {
                        const langNote = (lang === 'en') ? note : ""; // Attach note to English row for simplicity
                        await connection.execute(
                            `INSERT INTO restroom_translations (restroom_id, language_code, name, note) VALUES (?, ?, ?, ?)`,
                            [newId, lang, sanitizeInput(name), langNote]
                        );
                    }
                }
            });
            res.status(200).json({ message: "Place saved and marked as pending!" });
        } catch (err) {
            res.status(500).json({ error: err.message || "Failed to submit place" });
        }
    });

    // 🌟 3. ADMIN ENDPOINTS
    app.post("/api/approve", requireAdmin, async (req, res) => {
        try {
            await pool.execute(`UPDATE restrooms SET is_pending = false WHERE id = ?`, [req.body.id]);
            res.status(200).json({ message: "Approved!" });
        } catch (err) { res.status(500).json({ error: "Server error during approval." }); }
    });

    app.post("/api/reject", requireAdmin, async (req, res) => {
        try {
            // Because we set ON DELETE CASCADE in the DB, this safely deletes the translations too!
            await pool.execute(`DELETE FROM restrooms WHERE id = ?`, [req.body.id]);
            res.status(200).json({ message: "Place successfully deleted." });
        } catch (err) { res.status(500).json({ error: "Server error during deletion." }); }
    });

    app.post("/api/edit-place", requireAdmin, parseImage, async (req, res) => {
        try {
            const { id, names, operatingHours, access, note, lat, lng } = req.body;

            let updateQuery = `UPDATE restrooms SET operating_hours=?, access_type=?`;
            let params = [sanitizeInput(operatingHours), checkAccessRole(access)];

            if (lat !== undefined && lng !== undefined) {
                const parsedLat = parseFloat(lat);
                const parsedLng = parseFloat(lng);
                if (Number.isNaN(parsedLat) || Number.isNaN(parsedLng) || !isWithinCampus(parsedLat, parsedLng)) {
                    throw new Error("Invalid or out of bounds coordinates.");
                }
                updateQuery += `, lat=?, lng=?`;
                params.push(parsedLat, parsedLng);
            }

            const namesObj = typeof names === 'string' ? JSON.parse(names) : names;
            if (!namesObj || typeof namesObj !== "object") throw new Error("Invalid names payload.");

            await saveWithImage(req.file, async (connection, imgUrl) => {
                // 1. Update Core Details
                if (imgUrl) {
                    updateQuery += `, img_url=?`;
                    params.push(imgUrl); // Save new Cloudinary URL
                }
                updateQuery += ` WHERE id=?`;
                params.push(id);
                await connection.execute(updateQuery, params);

                // 2. Wipe old translations and insert updated ones
                await connection.execute(`DELETE FROM restroom_translations WHERE restroom_id=?`, [id]);
                for (const [lang, name] of Object.entries(namesObj)) {
                    if (name && name.trim() !== "") {
                        const langNote = (lang === 'en') ? sanitizeInput(note) : "";
                        await connection.execute(
                            `INSERT INTO restroom_translations (restroom_id, language_code, name, note) VALUES (?, ?, ?, ?)`,
                            [id, lang, sanitizeInput(name), langNote]
                        );
                    }
                }
            });
            res.status(200).json({ message: "Place updated successfully." });
        } catch (err) {
            res.status(500).json({ error: "Server error during edit." });
        }
    });

    app.post("/api/admin-add-place", requireAdmin, parseImage, async (req, res) => {
        try {
            let { lat, lng } = req.body;
            lat = parseFloat(lat);
            lng = parseFloat(lng);
            if (Number.isNaN(lat) || Number.isNaN(lng) || !isWithinCampus(lat, lng)) {
                throw new Error("Invalid or out of bounds coordinates.");
            }
            const openTime = sanitizeInput(req.body.operatingHours);
            const accessType = checkAccessRole(req.body.access);
            const note = sanitizeInput(req.body.note);
            const namesObj = typeof req.body.names === 'string' ? JSON.parse(req.body.names) : req.body.names;
            if (!namesObj || typeof namesObj !== "object") throw new Error("Invalid names payload.");

            await saveWithImage(req.file, async (connection, imgUrl) => {
                const [result] = await connection.execute(
                    `INSERT INTO restrooms (lat, lng, operating_hours, access_type, img_url, is_pending) VALUES (?, ?, ?, ?, ?, false)`,
                    [lat, lng, openTime, accessType, imgUrl]
                );
                for (const [lang, name] of Object.entries(namesObj)) {
                    if (name && name.trim() !== "") {
                        const langNote = (lang === 'en') ? note : "";
                        await connection.execute(
                            `INSERT INTO restroom_translations (restroom_id, language_code, name, note) VALUES (?, ?, ?, ?)`,
                            [result.insertId, lang, sanitizeInput(name), langNote]
                        );
                    }
                }
            });
            res.status(200).json({ message: "Place added to database!" });
        } catch (err) {
            res.status(500).json({ error: "Server error adding place." });
        }
    });

    return app;
}

module.exports = { createApp };
