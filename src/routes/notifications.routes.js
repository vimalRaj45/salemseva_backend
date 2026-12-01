const pushService = require('../services/pushNotification.service');

async function notificationsRoutes(fastify, options) {
  // 0. Real-Time Server-Sent Events (SSE) stream for instant in-app push notifications
  fastify.get('/notifications/stream', async (req, reply) => {
    const { phone = '', role = '', bookingId = '' } = req.query || {};

    reply.hijack();
    const res = reply.raw;
    const origin = req.headers.origin;
    const headers = {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no'
    };
    if (origin) {
      headers['Access-Control-Allow-Origin'] = origin;
      headers['Vary'] = 'Origin';
    } else {
      headers['Access-Control-Allow-Origin'] = '*';
    }

    res.writeHead(200, headers);
    res.write(': connected\n\n');

    const unregister = pushService.registerSseClient({
      res,
      phone,
      role,
      bookingId: bookingId || null
    });

    const heartbeat = setInterval(() => {
      try {
        if (!res.writableEnded) {
          res.write(': ping\n\n');
        }
      } catch (_) {}
    }, 25000);

    req.raw.on('close', () => {
      clearInterval(heartbeat);
      unregister();
    });
  });

  // 0b. Get Notification History & Unread Count for Customer or Technician
  fastify.get('/notifications/history', async (req, reply) => {
    try {
      const { phone = '', role = '', limit = 50 } = req.query || {};
      const data = await pushService.getNotificationHistory({ phone, role, limit });
      return { success: true, ...data };
    } catch (err) {
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // 0c. Mark Notification(s) as Read
  fastify.post('/notifications/mark-read', async (req, reply) => {
    try {
      const { id = null, phone = '', role = '', markAll = false } = req.body || {};
      await pushService.markNotificationsRead({ id, phone, role, markAll });
      return { success: true };
    } catch (err) {
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // 1. Get VAPID Public Key for Web Push Manager subscription
  fastify.get('/notifications/vapid-public-key', async (req, reply) => {
    return {
      success: true,
      publicKey: pushService.publicKey
    };
  });

  // 2. Save Client Push Subscription (Web Push VAPID and/or Firebase FCM token)
  fastify.post('/notifications/subscribe', async (req, reply) => {
    try {
      const { subscription, fcmToken = null, phone, role = 'customer', bookingId = null } = req.body || {};

      if ((!subscription || !subscription.endpoint || !subscription.keys) && !fcmToken) {
        return reply.status(400).send({
          success: false,
          error: 'Valid push subscription object or fcmToken is required'
        });
      }

      let record = null;
      if (subscription && subscription.endpoint && subscription.keys) {
        record = await pushService.saveSubscription({
          phone,
          role,
          bookingId,
          endpoint: subscription.endpoint,
          p256dh: subscription.keys.p256dh,
          auth: subscription.keys.auth
        });
      }

      let fcmRecord = null;
      if (fcmToken) {
        fcmRecord = await pushService.saveFcmToken({
          phone,
          role,
          bookingId,
          token: fcmToken
        });
      }

      return {
        success: true,
        message: 'Push subscription registered successfully',
        subscriptionId: record?.id || null,
        fcmTokenId: fcmRecord?.id || null
      };
    } catch (err) {
      req.log.error('Subscription error:', err);
      return reply.status(500).send({
        success: false,
        error: err.message || 'Failed to save push subscription'
      });
    }
  });

  // 3. Unsubscribe / Remove Push Subscription
  fastify.post('/notifications/unsubscribe', async (req, reply) => {
    try {
      const { endpoint } = req.body || {};
      if (endpoint) {
        await pushService.removeSubscription(endpoint);
      }
      return { success: true, message: 'Unsubscribed successfully' };
    } catch (err) {
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // 4. Notification Registration Status (Customer & Technician)
  fastify.get('/notifications/status', async (req, reply) => {
    try {
      const { phone = '', role = 'customer' } = req.query || {};
      const status = await pushService.getSubscriptionStatus({ phone, role });
      return { success: true, ...status };
    } catch (err) {
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // 5. Test Push Notification (supports optional delaySeconds for app-closed verification)
  const handleTestPush = async (req, reply) => {
    try {
      const { phone, role = 'customer', title, body, delaySeconds = 0 } = req.body || {};
      if (!phone) {
        return reply.status(400).send({ success: false, error: 'Phone number is required' });
      }

      const safeDelay = Math.min(15, Math.max(0, parseInt(delaySeconds, 10) || 0));
      const normalizedRole = String(role || 'customer').toLowerCase() === 'technician' ? 'technician' : 'customer';
      const testPayload = {
        title: title || (normalizedRole === 'technician' ? 'New Work Alert Test — Shazu One' : 'Booking Alert Test — Shazu One'),
        body: body || (normalizedRole === 'technician'
          ? 'Your device is ready to receive new job alerts even when the app is closed.'
          : 'Your device is ready to receive live technician arrival & booking updates.'),
        tag: `test-${normalizedRole}-${Date.now()}`,
        type: normalizedRole === 'technician' ? 'new_job' : 'info',
        role: normalizedRole,
        url: normalizedRole === 'technician' ? '/partner' : '/notifications'
      };

      if (safeDelay > 0) {
        setTimeout(() => {
          pushService.sendPushToPhone({
            phone,
            role: normalizedRole,
            payload: testPayload,
            options: { urgency: 'high', TTL: 1800 }
          }).catch(() => {});
        }, safeDelay * 1000);

        return {
          success: true,
          scheduled: true,
          delaySeconds: safeDelay,
          message: `Test notification scheduled in ${safeDelay} seconds. Close or minimize the app now.`
        };
      }

      const results = await pushService.sendPushToPhone({
        phone,
        role: normalizedRole,
        payload: testPayload,
        options: { urgency: 'high', TTL: 1800 }
      });

      return {
        success: true,
        sentCount: results.length,
        results
      };
    } catch (err) {
      return reply.status(500).send({ success: false, error: err.message });
    }
  };

  fastify.post('/notifications/test', handleTestPush);
  fastify.post('/notifications/test-push', handleTestPush);
}

module.exports = notificationsRoutes;
