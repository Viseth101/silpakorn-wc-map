const { test } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const multer = require("multer");
const { createApp } = require("../app");

// Fake mysql2 pool: records every call, returns canned rows.
function fakePool({ rows = [] } = {}) {
    const calls = { query: [], execute: [], tx: [] };
    const connection = {
        beginTransaction: async () => { calls.tx.push("begin"); },
        execute: async (sql, params) => { calls.execute.push({ sql, params }); return [{ insertId: 42 }]; },
        commit: async () => { calls.tx.push("commit"); },
        rollback: async () => { calls.tx.push("rollback"); },
        release: () => { calls.tx.push("release"); },
    };
    const pool = {
        query: async (sql, params) => { calls.query.push({ sql, params }); return [rows]; },
        getConnection: async () => connection,
    };
    return { pool, calls };
}

function makeApp(pool) {
    // Memory storage instead of Cloudinary; still parses the multipart body like the real one.
    return createApp({ pool, uploadImage: multer().single("image"), config: { adminPassword: "test-pw" } });
}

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
    assert.deepEqual(calls.tx, ["begin", "rollback", "release"]);
});
