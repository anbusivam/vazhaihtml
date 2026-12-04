# Vazhai Authentication System — Architecture Overview

## Table of Contents

1. [Overview](#overview)
2. [Flow Diagram](#flow-diagram)
3. [Step 1: Send OTP](#step-1-send-otp)
4. [Step 2: Verify OTP & Create Session](#step-2-verify-otp--create-session)
5. [Session Persistence](#session-persistence)
   - [Local Development](#local-development)
6. [Auth Check (Page Load)](#auth-check-page-load)
7. [Logout](#logout)
8. [File Map](#file-map)

---

## Overview

The login page offers password login, passkey sign-in, email-verified password reset, and signup:

1. Signup creates a normalized-email record in the Netlify Blobs `users` store.
2. The user verifies their email with the existing 6-digit OTP flow, then sets a password. A short-lived, one-use setup grant binds password creation to OTP verification.
3. Login verifies scrypt password hashes; users without a password are guided through OTP verification and password setup.
4. Users who forget their password can request a password-setup OTP from the login page, verify the code, and choose a new password. The new password replaces the stored hash.
5. Users may register and use WebAuthn passkeys. The `auth` store continues to hold profile/role data and server-side session tokens.
6. Sessions retain the existing 30-day server-side expiry. “Remember me” controls whether the browser cookie persists for 30 days or only for the browser session.

The original OTP-only session creation remains available for compatibility when `/auth/verify-otp` receives the default `login` purpose.

Existing profiles in the `auth` store that predate the `users` credential store are recognized as legacy OTP accounts. On password login, they are prompted to verify their email and set their first password; successful verification creates their `users` credential record while preserving their existing profile and roles.

---

## Flow Diagram

```mermaid
sequenceDiagram
    participant User as Browser
    participant Client as login.html / auth-ui.js
    participant Server as Netlify Functions
    participant Users as Netlify Blobs users store
    participant Auth as Netlify Blobs auth store
    participant Resend as Resend API

    User->>Client: Sign up with email
    Client->>Server: POST /auth/signup
    Server->>Users: Create users:{lowercase email}
    Client->>Server: POST /auth/send-otp { purpose: signup }
    Server->>Resend: Email OTP
    User->>Client: Submit OTP
    Client->>Server: POST /auth/verify-otp
    Server->>Users: Set emailVerified; issue one-use setup grant
    User->>Client: Set password
    Client->>Server: POST /auth/account-setup
    Server->>Users: Save salted scrypt hash
    Server->>Auth: Save session:{token}
    Server-->>Client: Set session cookie

    User->>Client: Forgot password
    Client->>Server: POST /auth/send-otp { purpose: password-setup }
    Server->>Resend: Email OTP
    User->>Client: Submit OTP and new password
    Client->>Server: POST /auth/verify-otp then /auth/account-setup
    Server->>Users: Replace scrypt password hash
    Server->>Auth: Save session:{token}
    Server-->>Client: Set session cookie

    User->>Client: Log in with password or passkey
    Client->>Server: POST /auth/login or /auth/webauthn
    Server->>Users: Verify credentials
    Server->>Auth: Save session:{token}
    Client->>Server: GET /auth/check
    Server->>Auth: Validate session
```

---

## Step 1: Send OTP

**Endpoint:** `POST /auth/send-otp`  
**File:** `netlify/functions/auth-send-otp.js`

```mermaid
flowchart LR
    A[User enters email] --> B[POST /auth/send-otp]
    B --> C{Validate email format}
    C -->|Invalid| D[Return 400 error]
    C -->|Valid| E[Generate 6-digit OTP]
    E --> F[Set expiry: now + 10 min]
    F --> G["Save to store: otp:{email}"]
    G --> H[Send via Resend API]
    H --> I{Resend success?}
    I -->|No| J[Return 500 error]
    I -->|Yes| K["Return { success: true }"]
```

**Key details:**
- OTP expires in **10 minutes**.
- Maximum **5 failed attempts** per OTP.
- OTP is deleted after successful verification (one-time use).
- In local dev, the email is still sent via Resend (requires `RESEND_API_KEY` in `.env`).
- Supported purposes are `signup`, `password-setup`, and the legacy `login` flow; the purpose is covered by the signed OTP token.

**Store key format:** `otp:{normalizedEmail}`

```json
{
  "otp": "482916",
  "purpose": "signup",
  "tokenId": "signed-reference-id",
  "expiresAt": 1780719000000,
  "attempts": 0
}
```

---

## Step 2: Verify OTP & Create Session

**Endpoint:** `POST /auth/verify-otp`  
**File:** `netlify/functions/auth-verify-otp.js`

For the current signup and password-setup flows, successful OTP verification marks the `users` record verified and returns a short-lived, one-use setup grant; it does not create a session yet. The default `login` purpose retains the legacy OTP-to-session behavior.

```mermaid
flowchart TD
    A[User enters OTP] --> B[POST /auth/verify-otp]
    B --> C["Read otp:{email} from store"]
    C --> D{OTP exists?}
    D -->|No| E[Return error: request new OTP]
    D -->|Yes| F{Expired?}
    F -->|Yes| G[Delete otp record, return error]
    F -->|No| H{Attempts >= 5?}
    H -->|Yes| I[Delete otp record, return error]
    H -->|No| J{OTP matches?}
    J -->|No| K[Increment attempts, save, return error]
    J -->|Yes| L[Delete otp record]
    L --> M[Generate random session token]
    M --> N["Save session:{token} with 30-day expiry"]
    N --> O["Upsert user:{email} record"]
    O --> P["Set-Cookie: vazhai_session={token}"]
    P --> Q["Return { token, email }"]
```

**Key details:**
- Session token is a **64-character hex string** (32 random bytes via `crypto.randomBytes`).
- Session expires in **30 days** (`SESSION_DURATION_MS = 30 * 24 * 60 * 60 * 1000`).
- The `Set-Cookie` header includes `Max-Age=2592000` (30 days in seconds) and `SameSite=Lax`.

**Store key formats:**

```
session:{token} → { email, expiresAt, createdAt }
user:{email}    → { email, firstLogin, lastLogin }
```

---

## Session Persistence

**File:** `netlify/functions/auth-store.js`

The store always uses **Netlify Blobs** — in both production and local development. There is no file-backed fallback. If blobs are unavailable, the function throws an error.

| Scenario | Storage Backend | Persistence |
|---|---|---|
| **Production (Netlify deployed)** | Netlify Blobs | ✅ Survives deploys, restarts, scaling |
| **Local `netlify dev` (with `netlify link`)** | Netlify Blobs | ✅ Survives restarts (context-based or local blob emulation) |

**Blob Store Configuration (when Netlify Blobs is used):**

| Property | Value |
|---|---|
| Storage driver | `@netlify/blobs` |
| Store names | `auth` (sessions/profiles) and `users` (passwords/passkeys) |
| Init call | `getStore(event)` or `getStore(event, 'users')` |

**Blob Key Names:**

| Key pattern | Purpose | Value shape |
|---|---|---|
| `otp:{normalizedEmail}` | Temporary OTP data (expires 10 min) | `{ otp, expiresAt, attempts }` |
| `session:{token}` in `auth` | Active session (expires 30 days) | `{ email, expiresAt, createdAt }` |
| `user:{email}` | User metadata (persistent) | `{ email, firstLogin, lastLogin }` |

The separate `users` store uses the normalized lowercase email itself as the key. It contains `{ email, emailVerified, passwordHash, webauthnCredentials, createdAt, updatedAt }`, plus short-lived `password-setup:{token}` and `webauthn-challenge:{id}` records.

> **Important:** The `context` parameter (the second argument passed to the Netlify Function handler) is **required** for Netlify Blobs to correctly scope the store to the deployment. Without it, blob operations will fail. `netlify dev` automatically injects the blob context into this parameter.

**Usage in code:**
```javascript
const { getStore } = require('./auth-store');
const store = await getStore(context);

await store.setJSON(`otp:user@example.com`, { otp, expiresAt, attempts: 0 });
const session = await store.get(`session:abc123...`, { type: 'json' });
await store.delete(`user:user@example.com`);
```

**Store implementation logic:**
```
(context)
  ├── Try: Netlify Blobs (using context parameter)
  │     └── Success → return Blobs store
  ├── Try: Netlify Blobs (explicit siteID + token from env/files)
  │     ├── NETLIFY_BLOBS_CONTEXT env var (JSON)
  │     ├── .netlify/state.json + NETLIFY_AUTH_TOKEN env var
  │     ├── .netlify/state.json (siteID only — no token, local emulation)
  │     └── Success → return Blobs store
  └── Throw error — no fallback
```
---

## Auth Check (Page Load)

**Endpoint:** `GET /auth/check`  
**File:** `netlify/functions/auth-check.js`  
**Client:** `js/common.js` (IIFE runs on all pages except login)

```mermaid
sequenceDiagram
    participant Browser
    participant commonJS as js/common.js
    participant Server as Netlify Function
    participant Store

    Note over Browser: User navigates to any page
    Browser->>commonJS: DOMContentLoaded
    commonJS->>commonJS: Skip if on login page
    commonJS->>commonJS: Browser attaches session cookie
    commonJS->>Server: GET /auth/check<br/>Cookie: vazhai_session={token}
    Server->>Server: Extract token from Cookie or Authorization header
    Server->>Store: Read session:{token}
    Store-->>Server: { email, expiresAt }
    Server->>Server: Check if expired
    alt Token valid & not expired
        Server-->>commonJS: { authenticated: true, email, expiresAt }
        commonJS->>commonJS: Hide "Login" link
        commonJS->>commonJS: Show email & "Logout" link
        commonJS->>commonJS: Attach logout handler
    else No token or expired
        Server->>Store: Delete expired session
        Server-->>commonJS: { authenticated: false }
        commonJS->>commonJS: Show "Login" link (default)
    end
```

**Where the UI updates happen** (`common-bottom.html` typically includes these elements):

| Element ID | Purpose |
|---|---|
| `page-login-link` | The "Login" link shown when logged out |
| `page-loggedin-email` | Shows the user's email when logged in |
| `page-logout-link` | The "Logout" link shown when logged in |

---

## Logout

**Endpoint:** `POST /auth/logout`  
**File:** `netlify/functions/auth-logout.js`

```mermaid
flowchart LR
    A[User clicks Logout] --> B[POST /auth/logout]
    B --> C[Extract token from Cookie or Authorization header]
    C --> D["Delete session:{token} from store"]
    D --> E["Set-Cookie: vazhai_session=; Max-Age=0"]
    E --> F[Client clears localStorage + cookie]
    F --> G[Reload page]
```

**Client-side cleanup:**
```javascript
localStorage.removeItem('vazhai_session');
document.cookie = 'vazhai_session=; Path=/; Max-Age=0; SameSite=Lax';
window.location.reload();
```

---

## File Map

| File | Purpose |
|---|---|
| `netlify/functions/auth-store.js` | Storage abstraction — Netlify Blobs (always, including local dev via `netlify dev`) |
| `netlify/functions/auth-send-otp.js` | Generates OTP, stores it, sends via Resend |
| `netlify/functions/auth-verify-otp.js` | Verifies OTP for signup/password setup and retains legacy OTP login |
| `netlify/functions/auth-signup.js` | Creates the password/passkey credential record |
| `netlify/functions/auth-login.js` | Verifies password credentials and creates a session |
| `netlify/functions/auth-account-setup.js` | Consumes an OTP setup grant and stores the password hash |
| `netlify/functions/auth-webauthn.js` | Registers and verifies WebAuthn credentials |
| `netlify/functions/auth-credentials.js` | Password hashing, session creation, and shared credential helpers |
| `netlify/functions/auth-check.js` | Validates session token on page load |
| `netlify/functions/auth-logout.js` | Deletes session from store, clears cookie |
| `js/common.js` | Client-side auth check on every page (IIFE at bottom) |
| `js/auth-ui.js` | Shared English/Tamil password, OTP, and passkey login UI |
| `login.html` | English login and signup UI |
| `ta/login.html` | Tamil-route login and signup UI |
| `netlify.toml` | Redirects `/auth/*` URLs to the corresponding Netlify functions |

---

## Environment Variables

| Variable | Required | Description |
|---|---|---|
| `RESEND_API_KEY` | Yes | API key for sending OTP emails via Resend |
| `OTP_FROM_EMAIL` | No | Sender email address (default: `do-not-reply@vazhai.in`) |
| `SITE_URL` | Local dev only | Used for local testing (e.g. `http://localhost:8888`) |
| `NETLIFY_BLOBS_CONTEXT` | No (see below) | JSON string with `{ "siteID": "...", "token": "..." }` for Netlify Blobs |
| `WEBAUTHN_RP_ID` | No | WebAuthn relying-party domain; defaults to the request host |
| `WEBAUTHN_ORIGIN` | No | Expected WebAuthn origin; defaults to the request origin when host-matched |

### Netlify Blobs: Providing `siteID` and `token`

Netlify Blobs requires `siteID` and `token` to connect. There are two ways to supply them locally (in production, Netlify injects `SITE_ID` automatically):

**1. `netlify link` (recommended)**  
Run `netlify link` in the project root and select your Netlify site. This stores the site ID in `.netlify/state.json` and `netlify dev` automatically injects the proper context into functions — Netlify Blobs works natively without any extra env vars.

**2. `NETLIFY_BLOBS_CONTEXT` env var**  
The `@netlify/blobs` package reads the `NETLIFY_BLOBS_CONTEXT` environment variable, which must be a JSON string:
```bash
NETLIFY_BLOBS_CONTEXT='{"siteID":"YOUR_SITE_ID","token":"YOUR_API_TOKEN"}'
```
- **siteID**: Found at **Netlify Dashboard → Site → Site settings → General → Site details → Site ID**, or in `.netlify/state.json` after `netlify link`.
- **token**: Generate at **Netlify Dashboard → User settings → Applications → Personal access tokens**.

Add this to your `.env` file for local development.

> **Note:** The file-backed JSON fallback (`.local-auth-store.json`) has been removed to ensure identical behavior between local and production modes. The store now requires Netlify Blobs in both environments.

---

## Summary

```mermaid
flowchart TD
    subgraph Client-Side
        A[login.html + auth-ui.js] --> |OTP + password/passkey| B[HttpOnly session cookie]
        C[js/common.js] --> |Page load check| B
        B --> D[Cookie sent with same-origin requests]
    end

    subgraph Netlify_Functions ["Netlify Functions"]
        E["/auth/signup"] --> F["/auth/send-otp"]
        F --> G["/auth/verify-otp + password setup"]
        G --> H["/auth/login or /auth/webauthn"]
        H --> I["session:{token} stored"]
        J["/auth/check"] --> |Read session| I
        K["/auth/logout"] --> |Delete session| I
    end

    subgraph Storage
        L[Netlify Blobs] --> M[(Persistent<br/>KV Store)]
    end

    I --> L
```

The key insight is: **the session token is stored server-side**, not just client-side. The browser holds an HttpOnly cookie reference. This means revoking a session on the server (e.g. via logout) truly invalidates it, and the 30-day expiry is enforced server-side regardless of the cookie's browser-session or remembered lifetime.