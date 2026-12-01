# Backend Notifications Module

All backend notification delivery, persistence, and status/test endpoints live in this folder:

- `pushNotification.service.js` — Central notification engine:
  - **Closed-app delivery (Android / iOS / Web):** Sends high-priority FCM pushes (`android.priority = 'high'`, `webpush.headers.Urgency = 'high'`) to `fcm_tokens` and Web Push (`push_subscriptions`).
  - **Technician job alerts:** `notifyEligibleTechniciansForJob(booking)` notifies all eligible online technicians for the booking's service & locality using channel `shazuone_partner_jobs`.
  - **Booking & chat updates:** `sendPushToPhone(...)` and `sendPushToBookingParty(...)` deliver via FCM + SSE (`emitRealtime`) and save into `user_notifications` so every notification appears on the Notifications page.
- `notifications.routes.js` — REST + SSE endpoints:
  - `GET /api/v1/notifications/stream` — Real-time SSE stream when the app is open
  - `GET /api/v1/notifications/status` — Checks `fcm_tokens` & `push_subscriptions` registration
  - `POST /api/v1/notifications/test` — Sends a real test push notification
  - `POST /api/v1/notifications/fcm/register` & `/subscribe` — Token registration
  - `GET /api/v1/notifications/history` & `/read-all` — Notification inbox history
- `index.js` — Unified barrel export (`{ pushService, notificationsRoutes }`).
