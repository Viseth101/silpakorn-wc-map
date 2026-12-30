const { test } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { createApp } = require("../app");

// Fake mysql2 pool: records every call, returns canned rows.
// dbErrors: error codes thrown, in order, by the next query/execute calls (like a sleeping DB).
function fakePool({ rows = [], failExecute = false, dbErrors = [] } = {}) {
    const calls = { query: [], execute: [], tx: [] };
    const pending = [...dbErrors];
    const maybeFail = () => {
        const code = pending.shift();
        if (code) throw Object.assign(new Error(`fake ${code}`), { code });
    };
    const connection = {
        beginTransaction: async () => { calls.tx.push("begin"); },
        execute: async (sql, params) => {
            calls.execute.push({ sql, params });
            maybeFail();
            if (failExecute) throw new Error("db down");
            return [{ insertId: 42 }];
        },
        commit: async () => { calls.tx.push("commit"); },
        rollback: async () => { calls.tx.push("rollback"); },
        release: () => { calls.tx.push("release"); },
    };
    const pool = {
        query: async (sql, params) => { calls.query.push({ sql, params }); maybeFail(); return [rows]; },
        getConnection: async () => connection,
    };
    return { pool, calls };
}

const TEST_CONFIG = { adminPassword: "test-pw", sessionSecret: "test-session-secret", dbRetryDelayMs: 0 };

// Fake Cloudinary: records uploads and deletes.
function fakeImages() {
    const calls = { upload: [], delete: [] };
    return {
        calls,
        uploadImage: async (buffer) => { calls.upload.push(buffer); return { url: FAKE_IMG_URL, publicId: "silpakorn_wc/fake" }; },
        deleteImage: async (publicId) => { calls.delete.push(publicId); },
    };
}
const FAKE_IMG_URL = "https://res.cloudinary.test/silpakorn_wc/fake.jpg";

function makeApp(pool, images = fakeImages(), config = TEST_CONFIG) {
    return createApp({ pool, uploadImage: images.uploadImage, deleteImage: images.deleteImage, config });
}

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);

test("GET /wc returns the public map list in the requested language", async () => {
    const { pool, calls } = fakePool({
        rows: [
            { id: 1, lat: "13.8188000", lng: "100.0402000", operating_hours: "24 Hours", access_type: "all", img_url: "https://img/1.jpg", is_pending: 0, building: "อาคาร 1", notes: "near gate" },
            { id: 2, lat: "13.8200000", lng: "100.0410000", operating_hours: null, access_type: "staff", img_url: null, is_pending: 1, building: null, notes: null },
        ],
    });

    const res = await request(makeApp(pool)).get("/wc?lang=th").expect(200);

    assert.deepEqual(calls.query[0].params, ["th"]);
    assert.deepEqual(res.body, [
        { id: 1, lat: 13.8188, lng: 100.0402, img: "https://img/1.jpg", building: "อาคาร 1", operatingHours: "24 Hours", notes: "near gate", accessType: "all", isPending: false },
        { id: 2, lat: 13.82, lng: 100.041, img: "", building: "Unknown WC", operatingHours: null, notes: "", accessType: "staff", isPending: true },
    ]);

    // Unknown languages fall back to English.
    await request(makeApp(pool)).get("/wc?lang=xx").expect(200);
    assert.deepEqual(calls.query[1].params, ["en"]);
});

test("POST /api/submit-place saves a valid on-campus place as pending", async () => {
    const { pool, calls } = fakePool();

    const res = await request(makeApp(pool))
        .post("/api/submit-place")
        .field("names", JSON.stringify({ en: "Science <WC>", th: "ห้องน้ำ", cn: "", kh: "" }))
        .field("lat", "13.8188")
        .field("lng", "100.0402")
        .field("openTime", "24 Hours")
        .field("access", "staff")
        .field("note", "2nd floor")
        .expect(200);

    assert.deepEqual(res.body, { message: "Place saved and marked as pending!" });
    assert.equal(calls.execute.length, 3); // 1 restroom + 2 non-empty names
    assert.match(calls.execute[0].sql, /INSERT INTO restrooms .* true\)/);
    assert.deepEqual(calls.execute[0].params, [13.8188, 100.0402, "24 Hours", "staff", ""]);
    assert.deepEqual(calls.execute[1].params, [42, "en", "Science &lt;WC&gt;", "2nd floor"]);
    assert.deepEqual(calls.execute[2].params, [42, "th", "ห้องน้ำ", ""]);
    assert.deepEqual(calls.tx, ["begin", "commit", "release"]);
});

test("POST /api/submit-place rejects a place outside campus", async () => {
    const { pool, calls } = fakePool();

    const res = await request(makeApp(pool))
        .post("/api/submit-place")
        .field("names", JSON.stringify({ en: "Bangkok WC" }))
        .field("lat", "13.7563") // central Bangkok, well south of campus
        .field("lng", "100.5018")
        .expect(500);

    assert.deepEqual(res.body, { error: "Invalid or out of bounds coordinates." });
    assert.equal(calls.execute.length, 0);
    assert.deepEqual(calls.tx, [], "validation runs before any DB connection");
});

// ==========================================
// Admin auth: the behaviour we want (expected to fail until fixed)
// ==========================================

test("admin lists return 401 without a login", async (t) => {
    for (const route of ["/api/pending", "/api/all-places"]) {
        await t.test(`GET ${route}`, async () => {
            const { pool, calls } = fakePool();
            await request(makeApp(pool)).get(route).expect(401);
            assert.equal(calls.query.length, 0, "must not touch the database");
        });
    }
});

test("admin write routes return 401 without a login", async (t) => {
    const jsonRoutes = ["/api/approve", "/api/reject"];
    const multipartRoutes = ["/api/edit-place", "/api/admin-add-place"];

    for (const route of [...jsonRoutes, ...multipartRoutes]) {
        await t.test(`POST ${route} with no body`, async () => {
            const { pool, calls } = fakePool();
            await request(makeApp(pool)).post(route).expect(401);
            assert.equal(calls.execute.length, 0);
            assert.equal(calls.tx.length, 0);
        });
    }
    for (const route of jsonRoutes) {
        await t.test(`POST ${route} with a body but no password`, async () => {
            const { pool, calls } = fakePool();
            await request(makeApp(pool)).post(route).send({ id: 1 }).expect(401);
            assert.equal(calls.execute.length, 0);
        });
    }
    for (const route of multipartRoutes) {
        await t.test(`POST ${route} with a form but no password`, async () => {
            const { pool, calls } = fakePool();
            await request(makeApp(pool)).post(route)
                .field("id", "1").field("names", JSON.stringify({ en: "X" }))
                .field("lat", "13.8188").field("lng", "100.0402")
                .expect(401);
            assert.equal(calls.execute.length, 0);
            assert.equal(calls.tx.length, 0);
        });
    }
});

test("a request without a login never uploads an image", async (t) => {
    for (const route of ["/api/edit-place", "/api/admin-add-place"]) {
        await t.test(`POST ${route}`, async () => {
            const { pool } = fakePool();
            const images = fakeImages();
            await request(makeApp(pool, images)).post(route)
                .field("id", "1").field("names", JSON.stringify({ en: "X" }))
                .field("lat", "13.8188").field("lng", "100.0402")
                .attach("image", JPEG, "photo.jpg")
                .expect(401);
            assert.equal(images.calls.upload.length, 0, "image uploaded before the login check");
        });
    }
});

test("too many wrong admin passwords returns 429", async () => {
    const agent = request(makeApp(fakePool().pool));
    for (let i = 1; i <= 5; i++) {
        await agent.post("/api/admin-login").send({ password: `wrong-${i}` }).expect(401);
    }
    await agent.post("/api/admin-login").send({ password: "wrong-6" }).expect(429);
});

test("createApp refuses to start without ADMIN_PASSWORD or SESSION_SECRET", async (t) => {
    const { pool } = fakePool();
    const cases = {
        "adminPassword missing": { sessionSecret: "s" },
        "adminPassword empty": { adminPassword: "", sessionSecret: "s" },
        "sessionSecret missing": { adminPassword: "p" },
        "sessionSecret empty": { adminPassword: "p", sessionSecret: "" },
    };
    for (const [name, config] of Object.entries(cases)) {
        await t.test(name, () => {
            assert.throws(() => createApp({ pool, ...fakeImages(), config }));
        });
    }
});

// ==========================================
// Admin session
// ==========================================

async function loginCookies(app) {
    const res = await request(app).post("/api/admin-login").send({ password: TEST_CONFIG.adminPassword }).expect(200);
    return res.headers["set-cookie"];
}

test("login sets an HttpOnly, SameSite=Strict session cookie and unlocks admin routes", async () => {
    const app = makeApp(fakePool().pool);
    const cookies = await loginCookies(app);

    const session = cookies.find((c) => c.startsWith("admin_session="));
    assert.ok(session, "session cookie set");
    assert.match(session, /httponly/i);
    assert.match(session, /samesite=strict/i);
    assert.doesNotMatch(session, /secure/i, "not Secure outside production");

    await request(app).get("/api/pending").set("Cookie", cookies).expect(200);
});

test("Secure cookie when secureCookies is on (production behind Railway's HTTPS proxy)", async () => {
    const app = makeApp(fakePool().pool, fakeImages(), { ...TEST_CONFIG, secureCookies: true });
    const res = await request(app).post("/api/admin-login")
        .set("X-Forwarded-Proto", "https")
        .send({ password: TEST_CONFIG.adminPassword })
        .expect(200);
    assert.match(res.headers["set-cookie"].find((c) => c.startsWith("admin_session=")), /secure/i);
});

test("a wrong password does not create a session", async () => {
    const app = makeApp(fakePool().pool);
    const res = await request(app).post("/api/admin-login").send({ password: "nope" }).expect(401);
    assert.equal(res.headers["set-cookie"], undefined);
});

test("the server rejects a session older than 2 hours, even if the cookie is resent", async (t) => {
    const app = makeApp(fakePool().pool);
    const cookies = await loginCookies(app);

    const now = Date.now();
    t.mock.method(Date, "now", () => now + 2 * 60 * 60 * 1000 + 1000);
    await request(app).get("/api/pending").set("Cookie", cookies).expect(401);
});

test("logout ends the session", async () => {
    const agent = request.agent(makeApp(fakePool().pool));
    await agent.post("/api/admin-login").send({ password: TEST_CONFIG.adminPassword }).expect(200);
    await agent.get("/api/pending").expect(200);
    await agent.post("/api/logout").expect(200);
    await agent.get("/api/pending").expect(401);
});

// ==========================================
// Image uploads
// ==========================================

function submitForm(app, { lat = "13.8188", lng = "100.0402" } = {}) {
    return request(app).post("/api/submit-place")
        .field("names", JSON.stringify({ en: "Science WC" }))
        .field("lat", lat).field("lng", lng);
}

test("a valid image is uploaded once and its URL saved", async () => {
    const { pool, calls } = fakePool();
    const images = fakeImages();
    await submitForm(makeApp(pool, images)).attach("image", JPEG, "photo.jpg").expect(200);

    assert.equal(images.calls.upload.length, 1);
    assert.ok(images.calls.upload[0].equals(JPEG), "uploads the received bytes");
    assert.equal(calls.execute[0].params[4], FAKE_IMG_URL);
    assert.deepEqual(images.calls.delete, []);
});

test("PNG and WebP are accepted too", async (t) => {
    const files = {
        "photo.png": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]),
        "photo.webp": Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBPVP8 ")]),
    };
    for (const [name, bytes] of Object.entries(files)) {
        await t.test(name, async () => {
            const images = fakeImages();
            await submitForm(makeApp(fakePool().pool, images)).attach("image", bytes, name).expect(200);
            assert.equal(images.calls.upload.length, 1);
        });
    }
});

test("a file that is not really an image is rejected with 400 and never uploaded", async () => {
    const { pool, calls } = fakePool();
    const images = fakeImages();
    const res = await submitForm(makeApp(pool, images))
        .attach("image", Buffer.from("<script>alert(1)</script>"), { filename: "photo.jpg", contentType: "image/jpeg" })
        .expect(400);

    assert.match(res.body.error, /JPG, PNG or WebP/);
    assert.equal(images.calls.upload.length, 0);
    assert.deepEqual(calls.tx, []);
});

test("an image over 5 MB is rejected with 400 and never uploaded", async () => {
    const images = fakeImages();
    const big = Buffer.concat([JPEG, Buffer.alloc(5 * 1024 * 1024)]);
    const res = await submitForm(makeApp(fakePool().pool, images)).attach("image", big, "big.jpg").expect(400);

    assert.match(res.body.error, /under 5 MB/);
    assert.equal(images.calls.upload.length, 0);
});

test("an image is not uploaded when other checks fail", async () => {
    const images = fakeImages();
    await submitForm(makeApp(fakePool().pool, images), { lat: "13.7563", lng: "100.5018" })
        .attach("image", JPEG, "photo.jpg")
        .expect(500);
    assert.equal(images.calls.upload.length, 0);
});

test("the uploaded image is deleted again if saving to the database fails", async () => {
    const { pool, calls } = fakePool({ failExecute: true });
    const images = fakeImages();
    await submitForm(makeApp(pool, images)).attach("image", JPEG, "photo.jpg").expect(500);

    assert.equal(images.calls.upload.length, 1);
    assert.deepEqual(images.calls.delete, ["silpakorn_wc/fake"]);
    assert.deepEqual(calls.tx, ["begin", "rollback", "release"]);
});

test("logged-in admin uploads: add-place saves the image, edit-place skips upload on bad coordinates", async () => {
    const { pool, calls } = fakePool();
    const images = fakeImages();
    const agent = request.agent(makeApp(pool, images));
    await agent.post("/api/admin-login").send({ password: TEST_CONFIG.adminPassword }).expect(200);

    await agent.post("/api/admin-add-place")
        .field("names", JSON.stringify({ en: "Admin WC" }))
        .field("lat", "13.8188").field("lng", "100.0402")
        .attach("image", JPEG, "photo.jpg")
        .expect(200);
    assert.equal(images.calls.upload.length, 1);
    assert.equal(calls.execute[0].params[4], FAKE_IMG_URL);

    await agent.post("/api/edit-place")
        .field("id", "1").field("names", JSON.stringify({ en: "Admin WC" }))
        .field("lat", "0").field("lng", "0")
        .attach("image", JPEG, "photo.jpg")
        .expect(500);
    assert.equal(images.calls.upload.length, 1, "no second upload");
});

// ==========================================
// Sleeping database: retry reads, never writes
// ==========================================

test("GET /wc works after one lost connection", async (t) => {
    t.mock.method(console, "warn", () => {});
    const { pool, calls } = fakePool({ rows: [], dbErrors: ["PROTOCOL_CONNECTION_LOST"] });
    await request(makeApp(pool)).get("/wc").expect(200);
    assert.equal(calls.query.length, 2);
});

test("admin reads retry connection errors too", async (t) => {
    t.mock.method(console, "warn", () => {});
    for (const route of ["/api/pending", "/api/all-places"]) {
        await t.test(route, async () => {
            const { pool, calls } = fakePool({ dbErrors: ["ECONNREFUSED"] }); // login never queries the DB
            const agent = request.agent(makeApp(pool));
            await agent.post("/api/admin-login").send({ password: TEST_CONFIG.adminPassword }).expect(200);
            await agent.get(route).expect(200);
            assert.equal(calls.query.length, 2);
        });
    }
});

test("reads give up after 4 retries", async (t) => {
    t.mock.method(console, "warn", () => {});
    t.mock.method(console, "error", () => {});
    const { pool, calls } = fakePool({ dbErrors: Array(10).fill("ECONNRESET") });
    await request(makeApp(pool)).get("/wc").expect(500);
    assert.equal(calls.query.length, 5, "1 try + 4 retries");
});

test("reads do not retry SQL errors", async (t) => {
    t.mock.method(console, "error", () => {});
    const { pool, calls } = fakePool({ dbErrors: ["ER_PARSE_ERROR"] });
    await request(makeApp(pool)).get("/wc").expect(500);
    assert.equal(calls.query.length, 1);
});

test("a write is not retried after a lost connection", async () => {
    const { pool, calls } = fakePool({ dbErrors: ["PROTOCOL_CONNECTION_LOST"] });
    await request(makeApp(pool)).post("/api/submit-place")
        .field("names", JSON.stringify({ en: "Science WC" }))
        .field("lat", "13.8188").field("lng", "100.0402")
        .expect(500);
    assert.equal(calls.execute.length, 1, "INSERT attempted exactly once");
    assert.deepEqual(calls.tx, ["begin", "rollback", "release"]);
});
