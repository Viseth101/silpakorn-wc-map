# <img src="Frontend/assets/silpakorn-icon.png" alt="Silpakorn Logo" width="45" height="45" align="top"> Silpakorn University Sanam Chan Bathroom Map

[![CI](https://github.com/Viseth101/silpakorn-wc-map/actions/workflows/ci.yml/badge.svg)](https://github.com/Viseth101/silpakorn-wc-map/actions/workflows/ci.yml)
![MySQL](https://img.shields.io/badge/mysql-%2300f.svg?style=for-the-badge&logo=mysql&logoColor=white)
![Cloudinary](https://img.shields.io/badge/Cloudinary-3448C5?style=for-the-badge&logo=Cloudinary&logoColor=white)
![JavaScript](https://img.shields.io/badge/javascript-%23323330.svg?style=for-the-badge&logo=javascript&logoColor=%23F7DF1E)
![NodeJS](https://img.shields.io/badge/node.js-6DA55F?style=for-the-badge&logo=node.js&logoColor=white)
![Express.js](https://img.shields.io/badge/express.js-%23404d59.svg?style=for-the-badge&logo=express&logoColor=%2361DAFB)
![Google Maps API](https://img.shields.io/badge/Google%20Maps-4285F4?style=for-the-badge&logo=googlemaps&logoColor=white)

A full-stack, production-ready mapping application designed to help the Silpakorn University community locate restrooms across campus. Built with a focus on accessibility and modern cloud architecture, the application features a **stateless backend**, a **relational 3NF database**, and **automated cloud image processing**.

> **Cloud‑ready architecture:** By offloading data to MySQL and images to Cloudinary, this application is entirely stateless. The server can be redeployed or restarted on platforms like Railway without any data loss.

---

## ✨ Key Features

* **🌍 Multilingual UI:** Seamlessly switch between English, Thai, Chinese, and Khmer. Features a dynamic typography engine that applies the professional 'Battambang' Google Font specifically for Khmer rendering.
* **📍 Live Tracking & Smart Directory:** Utilizes `navigator.geolocation.watchPosition()` to track users in real-time, actively updating UI distances and allowing dynamic sorting by "Nearest" (via Haversine formula) as they walk.
* **📸 Stateless Cloud Storage:** User-submitted images (JPG, PNG or WebP, up to 5 MB) are checked on the server, then resized by **Cloudinary** (max 1000px wide) and stored there, ensuring permanent availability.
* **🛡️ Secure Admin Dashboard:** A password-protected interface (signed, HttpOnly session cookie that expires after 2 hours) allowing administrators to review, edit, approve, or reject user-submitted places directly on a live map view.
* **💎 Glassmorphism Design:** A modern UI inspired by iOS/iPadOS, featuring high-blur vibrancy, deep saturation, and 0.45 opacity for maximum readability over map layers.
* **🔒 Security:** Uses `helmet` to secure the app by setting various HTTP headers and `express-rate-limit` to limit place submissions and failed admin logins (5 per 15 minutes).

---

## 🛠️ Architecture & Database Design

The application utilizes a **Third Normal Form (3NF)** relational schema to ensure academic and professional data integrity standards.

### Database Normalization (3NF)
By splitting data into two tables, the system avoids "Repeating Groups" and allows for infinite language expansion:
* **`restrooms`**: Stores universal data (lat/lng, operating hours, access type, Cloudinary image URLs).
* **`restroom_translations`**: A table linked via Foreign Key storing names and notes mapped to language codes (`en`, `th`, `cn`, `kh`).

---

## 📂 Project Structure

The project is cleanly separated into Frontend and Backend directories:

```text
Silpakorn-WC-Map/
├── Backend/
│   ├── app.js                   # Express app: routes, admin session, upload checks
│   ├── server.js                # Creates the MySQL pool & Cloudinary uploader, starts the server
│   ├── test/                    # API tests (node:test + supertest)
│   └── .env                     # Environment variables (Ignored by Git)
├── Frontend/
│   ├── index.html               # Main client-side map UI
│   ├── admin.html               # Admin Dashboard UI
│   ├── styles.css               # iOS-style Glassmorphism UI
│   ├── script.js                # Client-side map initialization and filtering
│   ├── utils.js                 # Shared logic (Role checking, distance calculations)
│   └── assets/                  # Static UI icons & logos
├── .github/workflows/ci.yml     # Runs the tests on pull requests and pushes to main
├── .env.example                 # Template for Backend/.env
└── package.json                 # Root start script (used by Railway)
```

---

## 🚀 Installation & Setup

To run this project, you will need **Node.js 22** installed and a **Google Maps API Key**.

### 1. Clone the repository
```bash
git clone https://github.com/Viseth101/silpakorn-wc-map.git
cd silpakorn-wc-map
```

### 2. Install backend dependencies
The root `package.json` includes a convenient `start` script that installs backend dependencies and starts the server in one command.

```bash
npm start
```
Alternatively, for development with live-reloading (`nodemon`):
```bash
cd Backend
npm ci
npm run dev
```
Run the tests (no database or Cloudinary account needed):
```bash
cd Backend
npm test
```

### 3. Environment Setup
Create a `.env` file inside the `/Backend` directory (see `.env.example`). Required values:
```ini
PORT=3000
GOOGLE_API_KEY=your_google_maps_api_key_here
DATABASE_URL=mysql://user:pass@host:port/database
CLOUDINARY_URL=cloudinary://api_key:api_secret@cloud_name
ADMIN_PASSWORD=your_secure_admin_password
SESSION_SECRET=your_long_random_session_secret
```
The server refuses to start if `ADMIN_PASSWORD` or `SESSION_SECRET` is missing. In production, also set `NODE_ENV=production` so the admin cookie is only sent over HTTPS.

### 4. View the app
Open your browser and navigate to `http://localhost:3000`. 
To access the admin panel, navigate to `http://localhost:3000/admin.html`.

---

## ⚙️ API Endpoints

The backend provides the following REST API endpoints. Routes marked 🔒 need an admin login and return `401` without one.

*   `GET /api/config`: Returns the Google Maps API key.
*   `POST /api/admin-login`: Checks the admin password and starts a 2-hour session cookie.
*   `POST /api/logout`: Ends the admin session.
*   `GET /wc?lang=<lang>`: Returns a list of approved and pending restrooms in the specified language.
*   🔒 `GET /api/pending`: Returns a list of all pending restrooms.
*   🔒 `GET /api/all-places`: Returns a list of all approved restrooms.
*   `POST /api/submit-place`: Submits a new restroom for admin review.
*   🔒 `POST /api/approve`: Approves a pending restroom.
*   🔒 `POST /api/reject`: Rejects a pending restroom or deletes an approved one.
*   🔒 `POST /api/edit-place`: Edits an existing restroom.
*   🔒 `POST /api/admin-add-place`: Allows an admin to add a new restroom directly.

---

## ⚙️ Technical Highlights (For Developers)

* **DRY Principles:** Shared business logic (such as identifying access roles across four languages and calculating marker colors) is extracted into `utils.js` to ensure the Client Map and Admin Dashboard behave identically.
* **Safe Uploads:** Images stay in memory until every other check passes. Only then are they uploaded to Cloudinary, and if the database save fails afterwards, the uploaded image is deleted again.
* **Transactions:** A place and its translations are written in one MySQL transaction, so a failure never leaves half a place in the database.
* **Tested:** `createApp()` takes the database pool and image uploader as arguments, so the API tests run against fakes, without a real database or Cloudinary.
* **Responsive State Management:** The frontend utilizes advanced CSS transitions, `max-height` calculations, and Javascript mutual exclusion logic to ensure floating action buttons (FABs), legend controls, and bottom-sheet drawers never overlap on mobile devices.
* **Security:** The backend uses `helmet` to secure the Express app by setting various HTTP headers and `express-rate-limit` to prevent abuse of the submission and login endpoints.

---

## 👨‍💻 Author

Developed as a Computer Science project by an international student at Silpakorn University.
