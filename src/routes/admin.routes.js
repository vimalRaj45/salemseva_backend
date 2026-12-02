const { query } = require('../db/db');
const pushService = require('../services/pushNotification.service');
const jwtService = require('../services/jwt.service');
const {
  getPlatformCommissionPercent,
  calculateCommissionSplit,
  getLiveFeeSettings,
  getCustomerPlatformFeePercent,
  getPaymentGatewayFeePercent,
  calculateDualCommissionInvoice
} = require('../services/commission.service');

async function adminRoutes(fastify, options) {
  // Enforce Admin/Ops Manager JWT authentication on all /admin/* endpoints
  fastify.addHook('preHandler', async (req, reply) => {
    await jwtService.authenticateUser(req, reply);
    if (reply.sent) return;
    const role = String(req.user?.role || '').toLowerCase();
    if (role !== 'admin' && role !== 'ops_manager') {
      return reply.status(403).send({
        success: false,
        error: 'Forbidden: Administrator role required.',
        code: 'ROLE_FORBIDDEN'
      });
    }
  });

  // 1. Central Ops Dashboard Overview
  fastify.get('/admin/overview', async (req, reply) => {
    try {
      const [bookingsCount, onlineTechs, paymentsSum, reviewsCount, recentBookings, techsList] = await Promise.all([
        query(`SELECT status, count(*) as count FROM bookings GROUP BY status`),
        query(`SELECT count(*) as count FROM technicians WHERE is_online = TRUE`),
        query(`
          SELECT
            COALESCE(SUM(p.amount_total), 0) as total_revenue,
            COALESCE(SUM(p.tech_payout_amount), 0) as total_payouts,
            COALESCE(SUM(p.platform_commission), 0) as total_commission
          FROM payments p
          LEFT JOIN bookings b ON p.booking_id = b.id
          WHERE p.status::text NOT IN ('failed', 'refunded')
            AND COALESCE(p.payment_method, '') != 'WALLET_CREDIT'
            AND COALESCE(b.refund_status, '') != 'REFUNDED_TO_WALLET'
            AND COALESCE(b.refund_method, '') != 'wallet'
        `),
        query(`SELECT count(*) as count FROM reviews WHERE is_below_3_star = TRUE`),
        query(`
          SELECT 
            b.*,
            t.full_name as technician_name,
            t.phone as technician_phone,
            COALESCE(NULLIF(t.rating_avg, 0), 5.0) as technician_rating,
            t.primary_trade as technician_trade
          FROM bookings b
          LEFT JOIN technicians t ON b.technician_id = t.id
          ORDER BY b.created_at DESC
          LIMIT 250
        `),
        query(`
          SELECT 
            t.id, t.full_name, t.phone, t.primary_trade, t.secondary_trades, t.years_experience,
            COALESCE(NULLIF(t.rating_avg, 0), 5.0) as rating_avg,
            COALESCE(t.rating_count, 0) as rating_count,
            COALESCE(t.jobs_completed_count, 0) as jobs_completed_count,
            t.is_online, 
            t.is_kyc_verified, t.current_lat, t.current_lng, t.star_points,
            t.aadhaar_card_url, t.aadhaar_uploaded_at, t.aadhaar_number, t.upi_vpa,
            t.assigned_localities, t.created_at,
            t.is_blocked, t.block_reason, t.blocked_at,
            COALESCE(act.active_cnt, 0) as active_job_count
          FROM technicians t 
          LEFT JOIN (
            SELECT technician_id, count(*)::int as active_cnt
            FROM bookings
            WHERE status IN ('accepted', 'en_route', 'arrived', 'in_progress', 'quote_presented')
            GROUP BY technician_id
          ) act ON act.technician_id = t.id
          ORDER BY (CASE WHEN t.is_kyc_verified = FALSE THEN 0 ELSE 1 END), t.created_at DESC NULLS LAST, t.is_online DESC, t.rating_avg DESC
        `)
      ]);

      const statusMap = {};
      bookingsCount.rows.forEach(r => {
        statusMap[r.status] = parseInt(r.count, 10);
      });

      return {
        success: true,
        metrics: {
          activeBookings: (statusMap['matching'] || 0) + (statusMap['accepted'] || 0) + (statusMap['in_progress'] || 0) + (statusMap['arrived'] || 0) + (statusMap['en_route'] || 0) + (statusMap['quote_presented'] || 0),
          totalCompleted: statusMap['completed'] || 0,
          onlineTechnicians: parseInt(onlineTechs.rows[0]?.count || 0, 10),
          disputesPending: parseInt(reviewsCount.rows[0]?.count || 0, 10),
          financials: {
            totalRevenue: parseFloat(paymentsSum.rows[0]?.total_revenue || 0),
            techPayouts: parseFloat(paymentsSum.rows[0]?.total_payouts || 0),
            platformCommission: parseFloat(paymentsSum.rows[0]?.total_commission || 0)
          }
        },
        recentBookings: recentBookings.rows,
        technicians: techsList.rows
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // 2. Technicians list with advanced filtering
  fastify.get('/admin/technicians', async (req, reply) => {
    try {
      const { trade, status, is_kyc } = req.query;
      let sql = `
        SELECT 
          t.*,
          COALESCE(
            NULLIF(ROUND((SELECT AVG(r.rating)::numeric FROM reviews r WHERE r.technician_id = t.id), 1), 0),
            NULLIF(t.rating_avg, 0),
            CASE WHEN (SELECT count(*)::int FROM bookings b WHERE b.technician_id = t.id AND b.status IN ('completed', 'inspection_only')) > 0 THEN 5.0 ELSE 0 END
          ) as rating_avg,
          GREATEST(
            COALESCE(t.rating_count, 0),
            (SELECT count(*)::int FROM reviews r WHERE r.technician_id = t.id)
          ) as rating_count,
          GREATEST(
            COALESCE(t.jobs_completed_count, 0),
            (SELECT count(*)::int FROM bookings b WHERE b.technician_id = t.id AND b.status IN ('completed', 'inspection_only'))
          ) as jobs_completed_count,
          (
            SELECT count(*) 
            FROM bookings b 
            WHERE b.technician_id = t.id 
              AND b.status IN ('accepted', 'en_route', 'arrived', 'in_progress', 'quote_presented')
          ) as active_job_count,
          COALESCE(t.daily_job_capacity, 4) as daily_job_capacity,
          (
            SELECT count(*)::int 
            FROM bookings b 
            WHERE b.technician_id = t.id 
              AND (b.created_at >= CURRENT_DATE OR b.scheduled_slot LIKE '%' || TO_CHAR(CURRENT_DATE, 'YYYY-MM-DD') || '%')
              AND b.status != 'cancelled'
          ) as today_jobs_count
        FROM technicians t
        WHERE 1=1
      `;
      const params = [];

      if (trade && trade !== 'all') {
        params.push(trade);
        sql += ` AND (t.primary_trade = $${params.length} OR (t.secondary_trades IS NOT NULL AND $${params.length} = ANY(t.secondary_trades)))`;
      }
      if (status === 'online') {
        sql += ` AND t.is_online = TRUE`;
      } else if (status === 'offline') {
        sql += ` AND t.is_online = FALSE`;
      }
      if (is_kyc === 'true') {
        sql += ` AND t.is_kyc_verified = TRUE`;
      } else if (is_kyc === 'false') {
        sql += ` AND t.is_kyc_verified = FALSE`;
      }

      sql += ` ORDER BY (CASE WHEN t.is_kyc_verified = FALSE THEN 0 ELSE 1 END), t.created_at DESC NULLS LAST, t.is_online DESC, t.rating_avg DESC`;

      const result = await query(sql, params);
      return { success: true, count: result.rows.length, technicians: result.rows };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // 3. Toggle Technician Online/Offline Status (Admin override)
  fastify.post('/admin/technicians/:id/toggle-online', async (req, reply) => {
    try {
      const { id } = req.params;
      const res = await query(`
        UPDATE technicians 
        SET is_online = NOT is_online 
        WHERE id = $1 
        RETURNING *
      `, [id]);

      if (res.rows.length === 0) {
        return reply.status(404).send({ success: false, error: 'Technician not found' });
      }

      return { success: true, technician: res.rows[0] };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // 4. Verify / Approve or Reject Technician KYC
  fastify.post('/admin/technicians/:id/verify-kyc', async (req, reply) => {
    try {
      const { id } = req.params;
      const { action = 'approve', reason = '' } = req.body || {};
      const isApproved = action === 'approve';

      const res = await query(`
        UPDATE technicians 
        SET is_kyc_verified = $1,
            kyc_verified_at = CASE WHEN $1 = TRUE THEN NOW() ELSE NULL END
        WHERE id = $2 
        RETURNING *
      `, [isApproved, id]);

      if (res.rows.length === 0) {
        return reply.status(404).send({ success: false, error: 'Technician not found' });
      }

      const tech = res.rows[0];

      // Audit Log
      try {
        await query(`
          INSERT INTO audit_logs (booking_id, event_type, actor_id, actor_type, metadata)
          VALUES ('TECH-KYC-' || $1, $2, 'admin_hq', 'admin', $3)
        `, [
          tech.phone || id,
          isApproved ? 'TECH_KYC_APPROVED' : 'TECH_KYC_REJECTED',
          JSON.stringify({
            technicianId: id,
            technicianName: tech.full_name,
            action,
            reason: reason || (isApproved ? 'Aadhaar document verified by Shazu One Central Ops' : 'Aadhaar document rejected / resubmission requested'),
            timestamp: new Date().toISOString()
          })
        ]);
      } catch (auditErr) { }

      return {
        success: true,
        message: isApproved
          ? `KYC verified for ${tech.full_name}. Partner is now certified to accept doorstep jobs.`
          : `KYC rejected for ${tech.full_name}. Partner duty access remains locked until re-verification.`,
        technician: tech
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // 4b. Toggle Block/Unblock for Technician
  fastify.post('/admin/technicians/:id/toggle-block', async (req, reply) => {
    try {
      const { id } = req.params;
      const { isBlocked = true, reason = '' } = req.body || {};

      const res = await query(`
        UPDATE technicians 
        SET is_blocked = $1,
            block_reason = CASE WHEN $1 = TRUE THEN $2 ELSE NULL END,
            blocked_at = CASE WHEN $1 = TRUE THEN NOW() ELSE NULL END,
            is_online = CASE WHEN $1 = TRUE THEN FALSE ELSE is_online END
        WHERE id = $3 
        RETURNING *
      `, [isBlocked, reason || 'Administrative block by Shazu One Central Operations', id]);

      if (res.rows.length === 0) {
        return reply.status(404).send({ success: false, error: 'Technician not found' });
      }

      const tech = res.rows[0];

      // Audit Log
      try {
        await query(`
          INSERT INTO audit_logs (booking_id, event_type, actor_id, actor_type, metadata)
          VALUES ('TECH-BLOCK-' || $1, $2, 'admin_hq', 'admin', $3)
        `, [
          tech.phone || id,
          isBlocked ? 'TECHNICIAN_BLOCKED' : 'TECHNICIAN_UNBLOCKED',
          JSON.stringify({
            technicianId: id,
            technicianName: tech.full_name,
            reason: reason || (isBlocked ? 'Account blocked by admin' : 'Account restored by admin'),
            timestamp: new Date().toISOString()
          })
        ]);
      } catch (auditErr) { }

      return {
        success: true,
        message: isBlocked
          ? `Technician ${tech.full_name} has been suspended. They cannot go online or receive bookings.`
          : `Technician ${tech.full_name} has been unblocked.`,
        technician: tech
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // 4c. Toggle Block/Unblock for Customer
  fastify.post('/admin/customers/:phone/toggle-block', async (req, reply) => {
    try {
      const { phone } = req.params;
      const { isBlocked = true, reason = '' } = req.body || {};
      const cleanPhone = (phone.startsWith('+91') ? phone : `+91${phone}`).replace(/[\s\-]/g, '');

      let res = await query(`
        UPDATE users 
        SET is_blocked = $1::boolean,
            block_reason = CASE WHEN $1::boolean = TRUE THEN $2::text ELSE NULL END,
            blocked_at = CASE WHEN $1::boolean = TRUE THEN NOW() ELSE NULL END
        WHERE RIGHT(REGEXP_REPLACE(phone, '\\D', '', 'g'), 10) = RIGHT(REGEXP_REPLACE($3::text, '\\D', '', 'g'), 10)
        RETURNING *
      `, [Boolean(isBlocked), reason || 'Administrative block by Shazu One Central Operations', cleanPhone]);

      if (res.rows.length === 0) {
        res = await query(`
          INSERT INTO users (phone, full_name, role, is_blocked, block_reason, blocked_at)
          VALUES ($1::text, 'Customer ' || RIGHT($1::text, 4), 'customer', $2::boolean, $3::text, NOW())
          ON CONFLICT (phone) DO UPDATE 
          SET is_blocked = EXCLUDED.is_blocked, block_reason = EXCLUDED.block_reason, blocked_at = EXCLUDED.blocked_at
          RETURNING *
        `, [cleanPhone, Boolean(isBlocked), reason]);
      }

      const user = res.rows[0];

      // Audit Log
      try {
        await query(`
          INSERT INTO audit_logs (booking_id, event_type, actor_id, actor_type, metadata)
          VALUES ('USER-BLOCK-' || $1, $2, 'admin_hq', 'admin', $3)
        `, [
          cleanPhone,
          isBlocked ? 'CUSTOMER_BLOCKED' : 'CUSTOMER_UNBLOCKED',
          JSON.stringify({
            phone: cleanPhone,
            reason: reason || (isBlocked ? 'Account blocked by admin' : 'Account restored by admin'),
            timestamp: new Date().toISOString()
          })
        ]);
      } catch (auditErr) { }

      return {
        success: true,
        message: isBlocked
          ? `Customer (${cleanPhone}) has been blocked. They cannot place new bookings.`
          : `Customer (${cleanPhone}) has been unblocked.`,
        customer: user
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // 5. Customer 360 Analytics & Directory
  fastify.get('/admin/customers', async (req, reply) => {
    try {
      const result = await query(`
        WITH people AS (
          SELECT
            RIGHT(REGEXP_REPLACE(u.phone, '\\D', '', 'g'), 10) as phone_key,
            MAX(u.phone) as phone,
            MAX(u.full_name) as full_name,
            MAX(u.locality) as locality,
            BOOL_OR(COALESCE(u.is_blocked, FALSE)) as is_blocked,
            MAX(u.block_reason) as block_reason,
            MAX(u.blocked_at) as blocked_at
          FROM users u
          WHERE LOWER(COALESCE(u.role::text, 'customer')) = 'customer'
            AND NOT EXISTS (
              SELECT 1 FROM technicians t
              WHERE RIGHT(REGEXP_REPLACE(t.phone, '\\D', '', 'g'), 10) = RIGHT(REGEXP_REPLACE(u.phone, '\\D', '', 'g'), 10)
            )
          GROUP BY 1
        ),
        orders AS (
          SELECT
            RIGHT(REGEXP_REPLACE(customer_phone, '\\D', '', 'g'), 10) as phone_key,
            MAX(customer_name) as customer_name,
            MAX(locality) as locality,
            MAX(service_address) as latest_address,
            COUNT(*) as total_orders,
            COALESCE(SUM(final_amount), 0) as total_spent,
            MAX(created_at) as last_order_date,
            COUNT(CASE WHEN status = 'completed' THEN 1 END) as completed_orders,
            COUNT(CASE WHEN status IN ('matching', 'accepted', 'en_route', 'arrived', 'in_progress', 'quote_presented') THEN 1 END) as active_orders
          FROM bookings
          WHERE RIGHT(REGEXP_REPLACE(customer_phone, '\\D', '', 'g'), 10) <> ''
          GROUP BY 1
        )
        SELECT
          COALESCE(p.phone, o.phone_key) as customer_phone,
          COALESCE(o.customer_name, p.full_name, 'Salem Customer') as customer_name,
          COALESCE(o.locality, p.locality, 'Fairlands') as locality,
          o.latest_address,
          COALESCE(o.total_orders, 0) as total_orders,
          COALESCE(o.total_spent, 0) as total_spent,
          o.last_order_date,
          COALESCE(o.completed_orders, 0) as completed_orders,
          COALESCE(o.active_orders, 0) as active_orders,
          COALESCE(p.is_blocked, FALSE) as is_blocked,
          p.block_reason,
          p.blocked_at
        FROM people p
        FULL OUTER JOIN orders o ON p.phone_key = o.phone_key
        WHERE COALESCE(p.phone_key, o.phone_key) <> ''
        ORDER BY total_orders DESC, last_order_date DESC NULLS LAST
      `);

      return {
        success: true,
        count: result.rows.length,
        customers: result.rows
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // 6. Specific Customer Order History & Service Timeline
  fastify.get('/admin/customers/:phone/history', async (req, reply) => {
    try {
      const { phone } = req.params;
      const result = await query(`
        SELECT 
          b.*,
          t.full_name as technician_name,
          t.phone as technician_phone,
          t.primary_trade,
          t.rating_avg as technician_rating
        FROM bookings b
        LEFT JOIN technicians t ON b.technician_id = t.id
        WHERE RIGHT(REGEXP_REPLACE(b.customer_phone, '\\D', '', 'g'), 10) = RIGHT(REGEXP_REPLACE($1, '\\D', '', 'g'), 10)
        ORDER BY b.created_at DESC
      `, [phone]);

      return {
        success: true,
        count: result.rows.length,
        history: result.rows
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // 7. Specific Technician Service History & Performance Dossier
  fastify.get('/admin/technicians/:id/dossier', async (req, reply) => {
    try {
      const { id } = req.params;
      const feeConfig = await getLiveFeeSettings();
      const techPayoutRate = (100 - feeConfig.partnerCommPercent) / 100.0;
      const [techRes, jobsRes, earningsRes, reviewsRes] = await Promise.all([
        query(`
          SELECT 
            t.*,
            COALESCE(
              NULLIF(ROUND((SELECT AVG(r.rating)::numeric FROM reviews r WHERE r.technician_id = t.id), 1), 0),
              NULLIF(t.rating_avg, 0),
              CASE WHEN (SELECT count(*)::int FROM bookings b WHERE b.technician_id = t.id AND b.status IN ('completed', 'inspection_only')) > 0 THEN 5.0 ELSE 0 END
            ) as rating_avg,
            GREATEST(
              COALESCE(t.rating_count, 0),
              (SELECT count(*)::int FROM reviews r WHERE r.technician_id = t.id)
            ) as rating_count,
            GREATEST(
              COALESCE(t.jobs_completed_count, 0),
              (SELECT count(*)::int FROM bookings b WHERE b.technician_id = t.id AND b.status IN ('completed', 'inspection_only'))
            ) as jobs_completed_count
          FROM technicians t
          WHERE t.id = $1
        `, [id]),
        query(`
          SELECT 
            b.*,
            COALESCE(p.tech_payout_amount, 0) as tech_payout_amount,
            p.payment_status,
            p.payment_amount_total,
            p.payout_utr
          FROM bookings b
          LEFT JOIN LATERAL (
            SELECT 
              COALESCE(SUM(tech_payout_amount) FILTER (WHERE status::text NOT IN ('failed', 'refunded') AND COALESCE(payment_method, '') != 'WALLET_CREDIT'), 0) as tech_payout_amount,
              COALESCE(SUM(amount_total) FILTER (WHERE status::text NOT IN ('failed', 'refunded') AND COALESCE(payment_method, '') != 'WALLET_CREDIT'), 0) as payment_amount_total,
              MAX(status::text) as payment_status,
              MAX(payout_utr) as payout_utr
            FROM payments 
            WHERE booking_id = b.id
          ) p ON true
          WHERE b.technician_id = $1
          ORDER BY b.created_at DESC
        `, [id]),
        query(`
          SELECT 
            COALESCE(SUM(
              CASE 
                WHEN b.status IN ('completed', 'inspection_only') THEN 
                  COALESCE(
                    NULLIF(p.tech_payout_amount, 0), 
                    b.final_amount * $2::numeric, 
                    0
                  ) 
                ELSE 0 
              END
            ), 0) as lifetime_earnings,
            COALESCE(SUM(
              COALESCE(
                NULLIF(p.payment_amount_total, 0),
                b.final_amount, 
                0
              )
            ), 0) as gross_job_volume
          FROM bookings b
          LEFT JOIN LATERAL (
            SELECT 
              COALESCE(SUM(tech_payout_amount) FILTER (WHERE status::text NOT IN ('failed', 'refunded') AND COALESCE(payment_method, '') != 'WALLET_CREDIT'), 0) as tech_payout_amount,
              COALESCE(SUM(amount_total) FILTER (WHERE status::text NOT IN ('failed', 'refunded') AND COALESCE(payment_method, '') != 'WALLET_CREDIT'), 0) as payment_amount_total
            FROM payments 
            WHERE booking_id = b.id
          ) p ON true
          WHERE b.technician_id = $1
        `, [id, techPayoutRate]),
        query(`
          SELECT 
            r.*,
            b.locality,
            b.service_id,
            b.customer_name
          FROM reviews r
          LEFT JOIN bookings b ON r.booking_id = b.id
          WHERE r.technician_id = $1
          ORDER BY r.created_at DESC
        `, [id])
      ]);

      if (techRes.rows.length === 0) {
        return reply.status(404).send({ success: false, error: 'Technician not found' });
      }

      return {
        success: true,
        technician: techRes.rows[0],
        jobs: jobsRes.rows,
        reviews: reviewsRes.rows || [],
        financials: {
          lifetimeEarnings: parseFloat(earningsRes.rows[0]?.lifetime_earnings || 0),
          grossJobVolume: parseFloat(earningsRes.rows[0]?.gross_job_volume || 0)
        }
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // 8. Audit Logs & Traceability
  fastify.get('/admin/traceability', async (req, reply) => {
    try {
      const result = await query(`
        SELECT * FROM audit_logs 
        ORDER BY created_at DESC 
        LIMIT 50
      `);

      return {
        success: true,
        count: result.rows.length,
        logs: result.rows
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // 9. Settlements Ledger & Razorpay Payouts
  fastify.get('/admin/settlements', async (req, reply) => {
    try {
      const result = await query(`
        SELECT p.*, b.customer_name, b.service_id, b.locality, t.full_name as technician_name, t.upi_vpa
        FROM payments p
        LEFT JOIN bookings b ON p.booking_id = b.id
        LEFT JOIN technicians t ON b.technician_id = t.id
        ORDER BY p.created_at DESC
        LIMIT 50
      `);

      return {
        success: true,
        count: result.rows.length,
        settlements: result.rows
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // 9.1 End-to-End Financial Ledger & Revenue Tracking with Region & Date Filters
  fastify.get('/admin/financials/ledger', async (req, reply) => {
    try {
      const { locality, startDate, endDate, serviceId, status } = req.query || {};

      let whereConditions = [];
      let params = [];

      if (locality && locality !== 'all') {
        params.push(`%${locality}%`);
        whereConditions.push(`(b.locality ILIKE $${params.length} OR b.service_address ILIKE $${params.length})`);
      }

      if (serviceId && serviceId !== 'all') {
        params.push(serviceId);
        whereConditions.push(`b.service_id = $${params.length}`);
      }

      if (startDate) {
        params.push(startDate);
        whereConditions.push(`b.created_at >= $${params.length}::timestamp`);
      }

      if (endDate) {
        params.push(`${endDate} 23:59:59`);
        whereConditions.push(`b.created_at <= $${params.length}::timestamp`);
      }

      if (status && status !== 'all') {
        params.push(status);
        whereConditions.push(`b.status = $${params.length}`);
      }

      const whereClause = whereConditions.length > 0 ? `WHERE ${whereConditions.join(' AND ')}` : '';

      const sql = `
        SELECT 
          b.id as booking_id,
          b.created_at,
          b.status as booking_status,
          b.customer_name,
          b.customer_phone,
          b.locality,
          b.service_id,
          b.final_amount,
          b.visit_fee,
          b.quote_subtotal,
          b.advance_amount_paid,
          b.coupon_discount,
          b.booking_type,
          b.scheduled_slot,
          b.cancelled_at,
          b.cancellation_reason,
          b.refund_amount,
          b.refund_platform_fee,
          b.refund_gateway_fee,
          b.refund_status,
          t.full_name as technician_name,
          t.phone as technician_phone,
          t.primary_trade as technician_trade,
          t.upi_vpa as technician_upi,
          p.payment_id,
          p.razorpay_payment_id,
          p.payment_method,
          p.payment_status,
          p.verified_inflow,
          p.pending_inflow,
          p.refund_outflow,
          p.payment_tech_payout,
          p.payment_platform_commission,
          p.payout_utr,
          p.customer_utr,
          p.settled_at,
          p.verified_payments_count,
          p.pending_payments_count,
          p.failed_payments_count,
          p.failed_payments_amount
        FROM bookings b
        LEFT JOIN technicians t ON b.technician_id = t.id
        LEFT JOIN LATERAL (
          SELECT 
            -- Verified customer inflows (money actually verified into platform account)
            COALESCE(SUM(amount_total) FILTER (
              WHERE status::text NOT IN ('failed', 'refunded') 
                AND (verification_status = 'verified' OR (verification_status IS NULL AND (payment_method IS NULL OR payment_method NOT ILIKE '%qr%')))
            ), 0) as verified_inflow,

            -- Pending / unverified incoming payments (QR submitted by customer, waiting for admin check)
            COALESCE(SUM(amount_total) FILTER (
              WHERE status::text NOT IN ('failed', 'refunded') 
                AND verification_status = 'pending'
            ), 0) as pending_inflow,

            -- Refund records (recorded when refund was processed or initiated)
            COALESCE(SUM(amount_total) FILTER (WHERE status::text = 'refunded'), 0) as refund_outflow,

            COALESCE(SUM(tech_payout_amount) FILTER (WHERE status::text NOT IN ('failed', 'refunded')), 0) as payment_tech_payout,
            COALESCE(SUM(platform_commission) FILTER (WHERE status::text NOT IN ('failed', 'refunded')), 0) as payment_platform_commission,
            MAX(id::text) as payment_id,
            MAX(razorpay_payment_id) as razorpay_payment_id,
            MAX(payment_method) as payment_method,
            MAX(status::text) as payment_status,
            MAX(verification_status) as verification_status,
            MAX(payout_utr) as payout_utr,
            MAX(customer_utr) as customer_utr,
            MAX(settled_at) as settled_at,
            COUNT(*) FILTER (
              WHERE status::text NOT IN ('failed', 'refunded') 
                AND (verification_status = 'verified' OR (verification_status IS NULL AND (payment_method IS NULL OR payment_method NOT ILIKE '%qr%')))
            ) as verified_payments_count,
            COUNT(*) FILTER (
              WHERE status::text NOT IN ('failed', 'refunded') 
                AND verification_status = 'pending'
            ) as pending_payments_count,
            COUNT(*) FILTER (WHERE status::text = 'failed') as failed_payments_count,
            COALESCE(SUM(amount_total) FILTER (WHERE status::text = 'failed'), 0) as failed_payments_amount
          FROM payments WHERE booking_id = b.id
        ) p ON true
        ${whereClause}
        ORDER BY b.created_at DESC
        LIMIT 200
      `;

      const result = await query(sql, params);
      const rows = result.rows || [];

      const [walletSumRes, walletHoldersRes] = await Promise.all([
        query(`
          SELECT
            COALESCE(SUM(wallet_balance), 0) AS total_customer_wallet_balance,
            COUNT(*) FILTER (WHERE COALESCE(wallet_balance, 0) > 0)::int AS wallet_holders_count
          FROM users
        `).catch(() => ({ rows: [{ total_customer_wallet_balance: 0, wallet_holders_count: 0 }] })),
        query(`
          SELECT id, full_name, phone, COALESCE(wallet_balance, 0)::numeric(10,2) AS wallet_balance
          FROM users
          WHERE COALESCE(wallet_balance, 0) > 0
          ORDER BY wallet_balance DESC, updated_at DESC
          LIMIT 100
        `).catch(() => ({ rows: [] }))
      ]);
      const totalCustomerWalletBalance = parseFloat(walletSumRes.rows[0]?.total_customer_wallet_balance || 0);
      const walletHoldersCount = parseInt(walletSumRes.rows[0]?.wallet_holders_count || 0, 10);
      const walletHolders = (walletHoldersRes.rows || []).map(w => ({
        id: w.id,
        fullName: w.full_name || 'Customer',
        phone: w.phone || '',
        walletBalance: parseFloat(w.wallet_balance || 0)
      }));

      // Calculate end-to-end financial aggregations (strictly non-failed, confirmed funds)
      let totalGross = 0;
      let totalCustomerPlatformFees = 0;
      let totalGatewayFees = 0;
      let totalPartnerCommissionCut = 0;
      let totalTechPayout = 0;
      let totalPlatformCut = 0;
      let totalCustomerRefunds = 0;
      let totalFailedPaymentsAmount = 0;
      let totalFailedPaymentsCount = 0;
      let completedCount = 0;

      const regionMap = {};
      const dailyMap = {};
      const feeConfig = await getLiveFeeSettings();
      const customerFeePercent = feeConfig.customerFeePercent ?? 2.0;
      const gatewayFeePercent = feeConfig.gatewayFeePercent ?? 1.0;
      const partnerCommPercent = feeConfig.partnerCommPercent ?? 5.0;
      const partnerPayoutRate = Math.max(0, (100 - partnerCommPercent) / 100.0);
      const platformCommRate = partnerCommPercent / 100.0;

      const transactions = rows.map(r => {
        const isCancelled = r.booking_status === 'cancelled';
        const isCompleted = r.booking_status === 'completed';
        const isCreated = r.booking_status === 'created';

        const verifiedInflow = parseFloat(r.verified_inflow || 0.00);
        const pendingInflow = parseFloat(r.pending_inflow || 0.00);
        const refundOutflow = parseFloat(r.refund_outflow || 0.00);
        const failedAmountForRow = parseFloat(r.failed_payments_amount || 0.00);
        const failedCountForRow = parseInt(r.failed_payments_count || 0, 10);
        totalFailedPaymentsAmount += failedAmountForRow;
        totalFailedPaymentsCount += failedCountForRow;

        // Strictly count ONLY verified funds in Gross Inflow. If unverified or failed, gross is 0.00
        let gross = 0.00;
        if (verifiedInflow > 0) {
          gross = verifiedInflow;
        } else if (isCompleted) {
          const visitFee = parseFloat(r.visit_fee) || 49.00;
          const quoteSubtotal = parseFloat(r.quote_subtotal) || 0.00;
          gross = quoteSubtotal > 0 ? quoteSubtotal : visitFee;
        }

        // Customer and Technician cutoff calculations via Central Dual-Commission Engine
        let customerPlatformCut = 0.00;
        let gatewayFee = 0.00;
        let techCommissionCut = 0.00;
        let techPayout = 0.00;
        let platformCut = 0.00;
        let refund = 0.00;

        const quoteSubtotal = parseFloat(r.quote_subtotal) || 0.00;
        const advanceAmount = parseFloat(r.advance_amount_paid !== null && r.advance_amount_paid !== undefined
          ? r.advance_amount_paid
          : Math.max(0, parseFloat(r.visit_fee || 99) - parseFloat(r.coupon_discount || 0)));

        if (isCancelled) {
          const isWalletRefund = r.refund_status === 'REFUNDED_TO_WALLET' || r.refund_method === 'wallet';
          if (isWalletRefund) {
            // Customer wallet refund belongs to the customer — exclude from platform gross & revenue totals
            const calculatedRefund = r.refund_amount != null ? parseFloat(r.refund_amount) : verifiedInflow;
            refund = parseFloat(calculatedRefund.toFixed(2));
            gross = 0.00;
            platformCut = 0.00;
            techPayout = 0.00;
          } else if (verifiedInflow > 0) {
            // Money was actually received in platform bank account before cancellation
            const calculatedRefund = r.refund_amount != null ? parseFloat(r.refund_amount) : Math.max(0, verifiedInflow - parseFloat(r.refund_platform_fee || 0));
            refund = parseFloat(calculatedRefund.toFixed(2));
            platformCut = parseFloat((r.refund_platform_fee != null ? parseFloat(r.refund_platform_fee) : Math.max(0, verifiedInflow - refund)).toFixed(2));
            if (r.technician_name && !r.technician_name.includes('Pre-Dispatch')) {
              techPayout = parseFloat(Math.max(0, verifiedInflow - refund - platformCut).toFixed(2));
            }
            if (r.refund_status === 'REFUNDED') {
              gross = 0.00;
            }
          } else {
            // Cancelled when payment was never received/verified -> ₹0 revenue, ₹0 refund due
            gross = 0.00;
            refund = 0.00;
            platformCut = 0.00;
            techPayout = 0.00;
          }
        } else if (isCompleted && quoteSubtotal > 0) {
          const inv = calculateDualCommissionInvoice({
            totalJobAmount: quoteSubtotal,
            actualAdvancePaid: advanceAmount,
            customerFeePercent,
            gatewayFeePercent,
            partnerCommPercent,
            paymentMethod: r.payment_method || 'online'
          });

          customerPlatformCut = inv.customerPlatformFee;
          gatewayFee = inv.paymentGatewayFee;
          techCommissionCut = inv.partnerCommissionAmount;
          techPayout = parseFloat(r.payment_tech_payout) || inv.partnerDirectRouteTransfer;
          platformCut = inv.platformTotalRetained;
        } else if (gross > 0) {
          customerPlatformCut = parseFloat(((gross * customerFeePercent) / 100).toFixed(2));
          gatewayFee = parseFloat(((gross * gatewayFeePercent) / 100).toFixed(2));
          techCommissionCut = parseFloat(((gross * platformCommRate)).toFixed(2));
          techPayout = parseFloat((gross - techCommissionCut).toFixed(2));
          platformCut = parseFloat((customerPlatformCut + techCommissionCut).toFixed(2));
        }

        // Granular transaction status for unambiguous admin understanding
        let txStatus = 'UNPAID';
        if (isCancelled) {
          if (verifiedInflow <= 0 && pendingInflow <= 0) {
            txStatus = 'CANCELLED_UNPAID';
          } else if (verifiedInflow <= 0 && pendingInflow > 0) {
            txStatus = 'UNVERIFIED';
          } else {
            txStatus = (r.refund_status === 'REFUNDED' || r.refund_status === 'REFUNDED_TO_WALLET' || r.refund_method === 'wallet' || r.payout_utr) ? 'REFUNDED' : 'REFUND_PENDING';
          }
        } else if (isCompleted) {
          txStatus = r.payout_utr ? 'SETTLED' : 'escrow_held';
        } else if (verifiedInflow > 0) {
          txStatus = 'escrow_held';
        } else if (pendingInflow > 0) {
          txStatus = 'UNVERIFIED';
        } else {
          txStatus = 'UNPAID';
        }

        // Update overall summary with strictly confirmed amounts
        if (gross > 0) {
          totalGross += gross;
          totalCustomerPlatformFees += customerPlatformCut;
          totalGatewayFees += gatewayFee;
          totalPartnerCommissionCut += techCommissionCut;
          totalTechPayout += techPayout;
          totalPlatformCut += platformCut;
        } else if (isCancelled && platformCut > 0) {
          totalPlatformCut += platformCut;
        }
        totalCustomerRefunds += refund;
        if (isCompleted) completedCount++;

        // Region Breakdown
        const loc = r.locality || 'Fairlands';
        if (!regionMap[loc]) {
          regionMap[loc] = { locality: loc, gross: 0, orders: 0, techPayout: 0, platformCut: 0 };
        }
        regionMap[loc].gross += gross;
        regionMap[loc].orders += (gross > 0 || isCompleted) ? 1 : 0;
        regionMap[loc].techPayout += techPayout;
        regionMap[loc].platformCut += platformCut;

        // Daily Breakdown
        const dateKey = r.created_at ? new Date(r.created_at).toISOString().split('T')[0] : new Date().toISOString().split('T')[0];
        if (!dailyMap[dateKey]) {
          dailyMap[dateKey] = { date: dateKey, gross: 0, techPayout: 0, razorpayFee: 0, platformCut: 0, orders: 0 };
        }
        dailyMap[dateKey].gross += gross;
        dailyMap[dateKey].techPayout += techPayout;
        dailyMap[dateKey].razorpayFee += gatewayFee;
        dailyMap[dateKey].platformCut += platformCut;
        dailyMap[dateKey].orders += (gross > 0 || isCompleted) ? 1 : 0;

        return {
          id: r.payment_id || `txn_${r.booking_id}`,
          bookingId: r.booking_id,
          createdAt: r.created_at,
          bookingStatus: r.booking_status,
          customerName: r.customer_name || 'Customer',
          customerPhone: r.customer_phone || '',
          locality: r.locality || 'Fairlands',
          serviceId: r.service_id || 'ac',
          technicianName: r.technician_name || (isCancelled ? 'None (Pre-Dispatch)' : 'Pending Allocation'),
          technicianTrade: r.technician_trade || '',
          technicianPhone: r.technician_phone || '',
          technicianUpi: r.technician_upi || '',
          payoutUtr: r.payout_utr || '',
          customerUtr: r.customer_utr || '',
          settledAt: r.settled_at || null,
          grossAmount: parseFloat(gross.toFixed(2)),
          customerGross: parseFloat(gross.toFixed(2)),
          customerPlatformFee: parseFloat(customerPlatformCut.toFixed(2)),
          customerFeePercent: customerFeePercent,
          gatewayFee: parseFloat(gatewayFee.toFixed(2)),
          razorpayFee: parseFloat(gatewayFee.toFixed(2)),
          gatewayFeePercent: gatewayFeePercent,
          techCommissionCut: parseFloat(techCommissionCut.toFixed(2)),
          techCommissionPercent: partnerCommPercent,
          techPayout: parseFloat(techPayout.toFixed(2)),
          platformCut: parseFloat(platformCut.toFixed(2)),
          customerRefund: parseFloat(refund.toFixed(2)),
          failedAmount: failedAmountForRow,
          failedCount: failedCountForRow,
          paymentMethod: r.payment_method || 'UPI (Direct Business QR)',
          razorpayPaymentId: r.razorpay_payment_id || `pay_${String(r.booking_id || '').substring(0, 8)}`,
          status: txStatus
        };
      });

      const regionBreakdown = Object.values(regionMap).map(rm => ({
        ...rm,
        gross: parseFloat(rm.gross.toFixed(2)),
        techPayout: parseFloat(rm.techPayout.toFixed(2)),
        platformCut: parseFloat(rm.platformCut.toFixed(2)),
        pctShare: totalGross > 0 ? parseFloat(((rm.gross / totalGross) * 100).toFixed(1)) : 0
      })).sort((a, b) => b.gross - a.gross);

      const dailyBreakdown = Object.values(dailyMap).map(dm => ({
        ...dm,
        gross: parseFloat(dm.gross.toFixed(2)),
        techPayout: parseFloat(dm.techPayout.toFixed(2)),
        razorpayFee: parseFloat(dm.razorpayFee.toFixed(2)),
        platformCut: parseFloat(dm.platformCut.toFixed(2))
      })).sort((a, b) => a.date.localeCompare(b.date));

      const confirmedOrdersCount = transactions.filter(t => t.grossAmount > 0 || t.bookingStatus === 'completed').length;

      const responsePayload = {
        summary: {
          totalGross: parseFloat(totalGross.toFixed(2)),
          totalCustomerPlatformFees: parseFloat(totalCustomerPlatformFees.toFixed(2)),
          customerFeePercent: customerFeePercent,
          totalGatewayFees: parseFloat(totalGatewayFees.toFixed(2)),
          gatewayFeePercent: gatewayFeePercent,
          totalPartnerCommissionCut: parseFloat(totalPartnerCommissionCut.toFixed(2)),
          partnerCommPercent: partnerCommPercent,
          totalTechPayout: parseFloat(totalTechPayout.toFixed(2)),
          totalPlatformCut: parseFloat(totalPlatformCut.toFixed(2)),
          totalCustomerRefunds: parseFloat(totalCustomerRefunds.toFixed(2)),
          netPlatformEarnings: parseFloat((totalPlatformCut - totalGatewayFees).toFixed(2)),
          totalFailedPaymentsAmount: parseFloat(totalFailedPaymentsAmount.toFixed(2)),
          totalFailedPaymentsCount: totalFailedPaymentsCount,
          totalCustomerWalletBalance: parseFloat(totalCustomerWalletBalance.toFixed(2)),
          walletHoldersCount,
          walletHolders,
          totalTransactions: confirmedOrdersCount,
          completedOrders: completedCount
        },
        regionBreakdown,
        dailyBreakdown,
        transactions
      };

      return {
        success: true,
        data: responsePayload,
        ...responsePayload
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // 9b. Update Manual Payout Transaction ID (UTR) for Technician Settlement
  fastify.post('/admin/settlements/:bookingId/manual-payout-utr', async (req, reply) => {
    try {
      const { bookingId } = req.params;
      const { utr, notes } = req.body || {};

      if (!utr || !String(utr).trim()) {
        return reply.status(400).send({ success: false, error: 'Valid Transaction ID / UTR is required' });
      }

      const cleanUtr = String(utr).trim().toUpperCase();

      // 1. Fetch booking & technician info
      const bRes = await query(`
        SELECT b.*, t.phone as tech_phone, t.upi_vpa as tech_upi, t.full_name as tech_name
        FROM bookings b
        LEFT JOIN technicians t ON b.technician_id = t.id
        WHERE b.id = $1
      `, [bookingId]);

      if (bRes.rows.length === 0) {
        return reply.status(404).send({ success: false, error: 'Booking not found' });
      }
      const booking = bRes.rows[0];

      // 2. Update payments table
      await query(`
        UPDATE payments
        SET payout_utr = $1,
            status = CASE WHEN status = 'escrow_held' THEN 'settled' ELSE status END,
            settled_at = COALESCE(settled_at, NOW())
        WHERE booking_id = $2
      `, [cleanUtr, bookingId]);

      // 3. Update or Insert into technician_payouts table
      const tpRes = await query(`
        UPDATE technician_payouts
        SET utr_ref = $1,
            status = 'DISBURSED_100%'
        WHERE (description LIKE '%' || $2 || '%' OR (technician_id = $3 AND technician_id IS NOT NULL))
          AND created_at >= NOW() - INTERVAL '30 days'
        RETURNING *;
      `, [cleanUtr, bookingId, booking.technician_id]);

      if (tpRes.rowCount === 0 && booking.technician_id) {
        const feeSettings = await getLiveFeeSettings();
        const gross = parseFloat(booking.quote_subtotal || booking.final_amount || 300);
        const actualAdvance = parseFloat(booking.advance_amount_paid ?? (Math.max(0, parseFloat(booking.visit_fee || 99) - parseFloat(booking.coupon_discount || 0))));
        const inv = calculateDualCommissionInvoice({
          totalJobAmount: gross,
          actualAdvancePaid: actualAdvance,
          customerFeePercent: feeSettings.customerFeePercent,
          gatewayFeePercent: feeSettings.gatewayFeePercent,
          partnerCommPercent: feeSettings.partnerCommPercent,
          paymentMethod: booking.payment_method || 'online'
        });
        const techPayout = inv.partnerDirectRouteTransfer;

        await query(`
          INSERT INTO technician_payouts (
            technician_phone, technician_id, amount, upi_id, status, utr_ref, description, created_at
          ) VALUES ($1, $2, $3, $4, 'DISBURSED_100%', $5, $6, NOW())
        `, [
          booking.tech_phone || '',
          booking.technician_id,
          techPayout,
          booking.tech_upi || '',
          cleanUtr,
          `Manual settlement payout for #${bookingId}`
        ]);
      }

      // 4. Audit log
      await query(`
        INSERT INTO audit_logs (booking_id, event_type, actor_id, actor_type, metadata)
        VALUES ($1, 'MANUAL_PAYOUT_UTR_RECORDED', 'admin', 'admin', $2)
      `, [bookingId, JSON.stringify({ utr: cleanUtr, notes: notes || 'Admin recorded manual transaction ID' })]);

      // 5. Notify Technician of Disbursal
      try {
        pushService.sendPushToBookingParty({
          bookingId,
          targetRole: 'technician',
          payload: {
            title: 'Settlement Disbursed to Bank',
            body: `Admin confirmed payout for #${bookingId}. Bank Ref / UTR: ${cleanUtr}. Funds credited to your UPI.`,
            tag: `payout-${bookingId}`,
            type: 'payout_settled',
            status: 'settled',
            bookingId
          }
        });
      } catch (pushErr) {
        fastify.log.warn('Could not send technician payout push: ' + pushErr.message);
      }

      return {
        success: true,
        message: 'Manual Transaction ID recorded and technician payout settled.',
        bookingId,
        utr: cleanUtr
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // 9c. Get All Cancellation Refunds Needing Settlement
  fastify.get('/admin/settlements/cancellation-refunds', async (req, reply) => {
    try {
      const liveSettings = await getLiveFeeSettings();
      const custFeeRate = liveSettings.customerFeePercent;

      const sql = `
        SELECT 
          b.id as booking_id,
          b.customer_name,
          b.customer_phone,
          b.customer_refund_upi,
          b.refund_method,
          b.refund_utr as direct_refund_utr,
          b.advance_amount_paid,
          b.locality,
          b.service_id,
          b.final_amount,
          b.visit_fee,
          b.cancelled_at,
          b.cancelled_by,
          b.cancellation_reason,
          b.cancellation_details,
          b.refund_amount,
          b.refund_platform_fee,
          b.refund_gateway_fee,
          b.refund_status,
          b.refunded_at,
          p_in.id as payment_id,
          p_in.payment_method,
          p_in.amount_total as paid_amount,
          p_in.customer_utr,
          p_in.verification_status,
          COALESCE(b.refund_utr, p_out.payout_utr, '') as refund_utr
        FROM bookings b
        LEFT JOIN LATERAL (
          SELECT * FROM payments 
          WHERE booking_id = b.id AND status NOT IN ('failed', 'refunded') 
          ORDER BY created_at DESC LIMIT 1
        ) p_in ON true
        LEFT JOIN LATERAL (
          SELECT * FROM payments 
          WHERE booking_id = b.id AND status = 'refunded' 
          ORDER BY created_at DESC LIMIT 1
        ) p_out ON true
        WHERE b.status = 'cancelled'
        ORDER BY b.cancelled_at DESC NULLS LAST, b.created_at DESC
        LIMIT 200
      `;

      const result = await query(sql);
      const refunds = (result.rows || []).map(r => {
        const originalPaid = parseFloat(r.paid_amount || r.advance_amount_paid || r.final_amount || r.visit_fee || 0);
        const gatewayRetention = parseFloat(r.refund_gateway_fee != null ? r.refund_gateway_fee : (originalPaid * 0.02).toFixed(2));
        const platformRetention = parseFloat(r.refund_platform_fee != null ? r.refund_platform_fee : 0.00);
        const finalRefund = r.refund_amount != null ? parseFloat(r.refund_amount) : parseFloat(Math.max(0, originalPaid - gatewayRetention).toFixed(2));
        
        const isWalletRefund = r.refund_status === 'REFUNDED_TO_WALLET' || r.refund_method === 'wallet';
        const isRefunded = r.refund_status === 'REFUNDED' && Boolean(r.direct_refund_utr || (r.refund_utr && !r.refund_utr.includes('T') && r.refund_utr !== 'WALLET'));

        let derivedRefundStatus = 'PENDING_DISBURSAL';
        if (isWalletRefund) {
          derivedRefundStatus = 'REFUNDED_TO_WALLET';
        } else if (r.refund_status === 'REFUNDED') {
          derivedRefundStatus = 'REFUNDED';
        } else {
          derivedRefundStatus = 'PENDING_DISBURSAL';
        }

        return {
          bookingId: r.booking_id,
          customerName: r.customer_name || 'Customer',
          customerPhone: r.customer_phone || '',
          customerRefundUpi: r.customer_refund_upi || r.customer_phone || '',
          refundMethod: r.refund_method || 'bank_upi',
          locality: r.locality || 'Fairlands',
          serviceId: r.service_id || 'home_service',
          originalPaid,
          hasVerifiedPayment: true,
          platformRetention,
          gatewayRetention,
          refundAmount: finalRefund,
          cancelledAt: r.cancelled_at || null,
          cancelledBy: r.cancelled_by || 'customer',
          cancellationReason: r.cancellation_reason || 'Customer requested cancellation',
          cancellationDetails: r.cancellation_details || '',
          refundStatus: derivedRefundStatus,
          refundUtr: isWalletRefund ? 'WALLET' : (r.direct_refund_utr || (r.refund_utr && !r.refund_utr.includes('T') ? r.refund_utr : '')),
          refundedAt: r.refunded_at || null,
          customerUtr: r.customer_utr || '',
          paymentMethod: r.payment_method || 'UPI QR'
        };
      });

      return {
        success: true,
        count: refunds.length,
        refunds
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // 9d. Process and Record Customer Cancellation Refund UTR
  fastify.post('/admin/settlements/:bookingId/process-refund', async (req, reply) => {
    try {
      const { bookingId } = req.params;
      const { refundUtr, refundNotes, refundAmount } = req.body || {};

      if (!refundUtr || !String(refundUtr).trim() || String(refundUtr).trim().length < 6) {
        return reply.status(400).send({ success: false, error: 'Please enter a valid bank/UPI transaction UTR (at least 6 characters)' });
      }

      const cleanUtr = String(refundUtr).trim().toUpperCase();

      const bRes = await query('SELECT * FROM bookings WHERE id = $1', [bookingId]);
      if (bRes.rows.length === 0) {
        return reply.status(404).send({ success: false, error: `Booking #${bookingId} not found` });
      }
      const booking = bRes.rows[0];

      const originalPaid = parseFloat(booking.advance_amount_paid || booking.final_amount || booking.visit_fee || 99.00);
      const gatewayFee = parseFloat(booking.refund_gateway_fee != null ? booking.refund_gateway_fee : (originalPaid * 0.02).toFixed(2));
      const finalRefundAmt = refundAmount != null ? parseFloat(refundAmount) : parseFloat(Math.max(0, originalPaid - gatewayFee).toFixed(2));

      await query(`
        UPDATE bookings
        SET refund_status = 'REFUNDED',
            refund_utr = $1,
            refund_amount = $2,
            refund_gateway_fee = $3,
            refund_platform_fee = 0.00,
            refunded_at = NOW()
        WHERE id = $4
      `, [cleanUtr, finalRefundAmt, gatewayFee, bookingId]);

      const pRes = await query(`
        UPDATE payments
        SET payout_utr = $1,
            status = 'refunded',
            settled_at = NOW()
        WHERE booking_id = $2
        RETURNING id
      `, [cleanUtr, bookingId]);

      if (pRes.rowCount === 0 && originalPaid > 0) {
        await query(`
          INSERT INTO payments (
            booking_id, amount_total, pg_fee, tech_payout_amount, platform_commission, status, payment_method, payout_utr, settled_at
          ) VALUES ($1, $2, $3, 0.00, 0.00, 'refunded', 'upi', $4, NOW())
        `, [bookingId, originalPaid, gatewayFee, cleanUtr]);
      }

      await query(`
        INSERT INTO audit_logs (booking_id, event_type, actor_id, actor_type, metadata)
        VALUES ($1, 'CUSTOMER_CANCELLATION_REFUND_PROCESSED', 'admin', 'admin', $2)
      `, [bookingId, JSON.stringify({
        refundUtr: cleanUtr,
        refundAmount: finalRefundAmt,
        platformFeeRetained: 0,
        notes: refundNotes || 'Customer refund processed via UPI/Netbanking'
      })]);

      return {
        success: true,
        message: `Customer refund of ₹${finalRefundAmt} successfully recorded for #${bookingId}.`,
        bookingId,
        refundUtr: cleanUtr,
        refundAmount: finalRefundAmt
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // 9e. Get All Technician Referral Incentives
  fastify.get('/admin/settlements/referral-incentives', async (req, reply) => {
    try {
      const liveSettings = await getLiveFeeSettings();
      const standardIncentive = liveSettings.partnerReferralIncentive || 100.00;

      const sql = `
        SELECT 
          t.id as referee_id,
          t.full_name as referee_name,
          t.phone as referee_phone,
          t.primary_trade as referee_trade,
          t.jobs_completed_count as referee_jobs_count,
          t.referral_incentive_paid,
          t.created_at as referee_joined_at,
          r.id as referrer_id,
          r.full_name as referrer_name,
          r.phone as referrer_phone,
          r.upi_vpa as referrer_upi
        FROM technicians t
        INNER JOIN technicians r ON t.referred_by_tech_id = r.id
        WHERE t.referred_by_tech_id IS NOT NULL
        ORDER BY t.jobs_completed_count DESC, t.created_at DESC
      `;

      const result = await query(sql);
      const rows = result.rows || [];

      const incentives = rows.map(row => {
        const isQualified = parseInt(row.referee_jobs_count || 0, 10) >= 1;
        const isPaid = Boolean(row.referral_incentive_paid);

        return {
          refereeId: row.referee_id,
          refereeName: row.referee_name,
          refereePhone: row.referee_phone,
          refereeTrade: (row.referee_trade || 'Tech').toUpperCase(),
          refereeJobsCount: parseInt(row.referee_jobs_count || 0, 10),
          refereeJoinedAt: row.referee_joined_at,
          referrerId: row.referrer_id,
          referrerName: row.referrer_name,
          referrerPhone: row.referrer_phone,
          referrerUpi: row.referrer_upi || '',
          incentiveAmount: standardIncentive,
          isQualified,
          isPaid,
          status: isPaid ? 'PAID' : (isQualified ? 'PENDING_DISBURSAL' : 'IN_PROGRESS')
        };
      });

      return {
        success: true,
        count: incentives.length,
        standardIncentive,
        incentives
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // 9f. Disburse & Record Technician Referral Incentive UTR
  fastify.post('/admin/settlements/referrals/:refereeTechId/disburse-incentive', async (req, reply) => {
    try {
      const { refereeTechId } = req.params;
      const { utr, notes } = req.body || {};

      if (!utr || !String(utr).trim()) {
        return reply.status(400).send({ success: false, error: 'Transaction ID / UTR is required' });
      }

      const cleanUtr = String(utr).trim().toUpperCase();
      const liveSettings = await getLiveFeeSettings();
      const incentiveAmt = liveSettings.partnerReferralIncentive || 100.00;

      const techRes = await query(`
        SELECT t.*, r.full_name as referrer_name, r.phone as referrer_phone, r.upi_vpa as referrer_upi
        FROM technicians t
        LEFT JOIN technicians r ON t.referred_by_tech_id = r.id
        WHERE t.id = $1::uuid
      `, [refereeTechId]);

      if (techRes.rows.length === 0) {
        return reply.status(404).send({ success: false, error: 'Technician record not found' });
      }
      const tech = techRes.rows[0];

      if (!tech.referred_by_tech_id) {
        return reply.status(400).send({ success: false, error: 'This technician has no referring technician' });
      }

      await query(`
        UPDATE technicians
        SET referral_incentive_paid = TRUE
        WHERE id = $1::uuid
      `, [refereeTechId]);

      const payoutUpdateRes = await query(`
        UPDATE technician_payouts
        SET utr_ref = $1,
            status = 'DISBURSED_100%'
        WHERE technician_id = $2
          AND status IN ('PENDING_DISBURSAL', 'PENDING_APPROVAL')
          AND description LIKE $3
        RETURNING id
      `, [cleanUtr, tech.referred_by_tech_id, `%[referee:${refereeTechId}]%`]);

      if (!payoutUpdateRes.rows || payoutUpdateRes.rows.length === 0) {
        await query(`
          INSERT INTO technician_payouts (technician_phone, technician_id, amount, upi_id, status, utr_ref, description, created_at)
          VALUES ($1, $2, $3, $4, 'DISBURSED_100%', $5, $6, NOW())
        `, [
          tech.referrer_phone || '',
          tech.referred_by_tech_id,
          incentiveAmt,
          tech.referrer_upi || '',
          cleanUtr,
          `Partner Referral Incentive: ${tech.full_name} completed first service job! [referee:${refereeTechId}]`
        ]);
      }

      if (tech.referrer_phone) {
        pushService.sendPushToPhone(
          tech.referrer_phone,
          'technician',
          {
            title: 'Referral Incentive Paid',
            body: `₹${incentiveAmt.toFixed(0)} referral incentive for ${tech.full_name} has been sent to your UPI (UTR: ${cleanUtr}).`,
            data: { type: 'REFERRAL_PAYOUT', utr: cleanUtr, refereeId: refereeTechId }
          },
          fastify.log
        ).catch(() => {});
      }

      await query(`
        INSERT INTO audit_logs (event_type, actor_id, actor_type, metadata)
        VALUES ('TECHNICIAN_REFERRAL_INCENTIVE_PAID', 'admin', 'admin', $1)
      `, [JSON.stringify({
        refereeId: refereeTechId,
        refereeName: tech.full_name,
        referrerId: tech.referred_by_tech_id,
        referrerName: tech.referrer_name,
        referrerUpi: tech.referrer_upi,
        incentiveAmount: incentiveAmt,
        utr: cleanUtr,
        notes: notes || 'Technician referral reward disbursed'
      })]);

      return {
        success: true,
        message: `Referral incentive of ₹${incentiveAmt} successfully recorded for referring specialist ${tech.referrer_name || 'Partner'}.`,
        utr: cleanUtr,
        incentiveAmount: incentiveAmt
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // 9g. Batch Disburse Technician Settlement for Multiple Bookings
  fastify.post('/admin/settlements/batch-payout', async (req, reply) => {
    try {
      const { technicianId, bookingIds = [], utr, notes } = req.body || {};

      if (!utr || !String(utr).trim()) {
        return reply.status(400).send({ success: false, error: 'Transaction ID / UTR is required' });
      }
      if (!Array.isArray(bookingIds) || bookingIds.length === 0) {
        return reply.status(400).send({ success: false, error: 'At least one booking ID is required for batch disbursal' });
      }

      const cleanUtr = String(utr).trim().toUpperCase();

      await query(`
        UPDATE payments
        SET payout_utr = $1,
            status = 'settled',
            settled_at = NOW()
        WHERE booking_id = ANY($2::text[])
      `, [cleanUtr, bookingIds]);

      await query(`
        UPDATE technician_payouts
        SET utr_ref = $1,
            status = 'DISBURSED_100%'
        WHERE (
          status IN ('PENDING_DISBURSAL', 'PENDING_APPROVAL')
          OR utr_ref IS NULL
        )
        AND (
          technician_id = $2
          OR EXISTS (
            SELECT 1 FROM unnest($3::text[]) bid WHERE description LIKE '%' || bid || '%'
          )
        )
      `, [cleanUtr, technicianId || null, bookingIds]);

      await query(`
        INSERT INTO audit_logs (event_type, actor_id, actor_type, metadata)
        VALUES ('BATCH_TECHNICIAN_SETTLEMENT_DISBURSED', 'admin', 'admin', $1)
      `, [JSON.stringify({
        technicianId,
        bookingIds,
        utr: cleanUtr,
        notes: notes || `Batch technician settlement for ${bookingIds.length} completed jobs`
      })]);

      return {
        success: true,
        message: `Batch settlement of ${bookingIds.length} bookings successfully marked as SETTLED.`,
        bookingIds,
        utr: cleanUtr
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // 10. Dispatch Technician to Booking
  const handleBookingDispatch = async (req, reply) => {
    try {
      const bookingId = req.params?.id || req.body?.bookingId;
      const { technicianId, force = false, dispatcher } = req.body || {};
      const safeDispatcher = extractAdminActor(dispatcher, 'admin_salem_central');

      if (!bookingId) {
        return reply.status(400).send({ success: false, error: 'bookingId is required' });
      }
      if (!technicianId) {
        return reply.status(400).send({ success: false, error: 'technicianId is required' });
      }

      if (!force) {
        const tCheck = await query(`
          SELECT t.id, t.full_name, COALESCE(t.daily_job_capacity, 4) as capacity,
            (SELECT COUNT(*)::int FROM bookings b WHERE b.technician_id = t.id AND (b.created_at >= CURRENT_DATE OR b.scheduled_slot LIKE '%' || TO_CHAR(CURRENT_DATE, 'YYYY-MM-DD') || '%') AND b.status != 'cancelled') as today_count
          FROM technicians t WHERE t.id = $1
        `, [technicianId]);
        if (tCheck.rows.length > 0) {
          const { full_name, capacity, today_count } = tCheck.rows[0];
          if (today_count >= capacity) {
            return reply.status(409).send({
              success: false,
              code: 'DAILY_CAPACITY_REACHED',
              error: `${full_name} has reached their daily job limit (${today_count}/${capacity} jobs today).`
            });
          }
        }
      }

      const updateRes = await query(`
        UPDATE bookings 
        SET technician_id = $1, status = 'accepted', matched_at = NOW() 
        WHERE id = $2 
        RETURNING *
      `, [technicianId, bookingId]);

      if (updateRes.rows.length === 0) {
        return reply.status(404).send({ success: false, error: 'Booking not found' });
      }

      // Record Audit Log
      await query(`
        INSERT INTO audit_logs (booking_id, event_type, actor_id, actor_type, metadata)
        VALUES ($1, 'MANUAL_DISPATCH', $2, 'admin', $3)
      `, [bookingId, safeDispatcher, JSON.stringify({ technicianId, timestamp: new Date().toISOString() })]);

      // Dispatch real-time background push notifications to both parties
      try {
        const tRes = await query('SELECT phone, full_name FROM technicians WHERE id = $1', [technicianId]);
        if (tRes.rows.length > 0) {
          pushService.sendPushToPhone({
            phone: tRes.rows[0].phone,
            role: 'technician',
            payload: {
              title: 'New Service Dispatch Assigned',
              body: `Booking #${bookingId} has been assigned to you by Central Dispatch. Tap to view details.`,
              tag: `job-${bookingId}`,
              type: 'new_job',
              bookingId,
              role: 'technician',
              url: '/partner'
            },
            options: { urgency: 'high', TTL: 1800 }
          }).catch(e => console.warn('Dispatch tech push note:', e.message));
        }

        pushService.sendPushToBookingParty({
          bookingId,
          targetRole: 'customer',
          payload: {
            title: 'Specialist Dispatched!',
            body: `A verified technician has been allocated to Booking #${bookingId}. Tap to track live status.`,
            tag: `order-${bookingId}-matched`,
            type: 'order_status',
            bookingId,
            role: 'customer',
            url: `/track?bookingId=${bookingId}`
          },
          options: { urgency: 'high', TTL: 1800 }
        }).catch(e => console.warn('Dispatch cust push note:', e.message));
      } catch (pushErr) {
        console.warn('Admin dispatch push error:', pushErr.message);
      }

      return {
        success: true,
        message: 'Technician dispatched successfully',
        booking: updateRes.rows[0]
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  };

  fastify.post('/admin/bookings/dispatch', handleBookingDispatch);
  fastify.post('/admin/bookings/:id/dispatch', handleBookingDispatch);

  // 10B. Admin Emergency Release: Release Technician & Cancel Unresponsive Booking
  fastify.post('/admin/bookings/release-technician', async (req, reply) => {
    try {
      const {
        bookingId,
        reason = 'Customer not answering phone calls / Doorbell no response at doorstep',
        reasonDetails = '',
        compensateTech = true,
        adminNotes = ''
      } = req.body || {};

      if (!bookingId) {
        return reply.status(400).send({ success: false, error: 'bookingId is required' });
      }

      const bookingRes = await query(`SELECT * FROM bookings WHERE id = $1`, [bookingId]);
      if (bookingRes.rows.length === 0) {
        return reply.status(404).send({ success: false, error: 'Booking not found' });
      }

      const booking = bookingRes.rows[0];
      const technicianId = booking.technician_id;
      let techName = 'Assigned Partner';

      if (technicianId) {
        const techRes = await query(`SELECT full_name FROM technicians WHERE id = $1`, [technicianId]);
        if (techRes.rows.length > 0) {
          techName = techRes.rows[0].full_name;
        }

        // Release technician: mark online & ready for dispatches
        await query(`
          UPDATE technicians 
          SET is_online = TRUE,
              jobs_completed_count = COALESCE(jobs_completed_count, 0) + ${compensateTech ? 1 : 0}
          WHERE id = $1
        `, [technicianId]);

        // If compensateTech is true, record compensation in payments
        if (compensateTech) {
          // Payments has no `amount` column and `tech_compensated` is not a payment_status
          // label, so this insert never landed. Travel allowance is a settled payout.
          await query(`
            INSERT INTO payments (booking_id, amount_total, tech_payout_amount, platform_commission, status, payment_method, settled_at)
            VALUES ($1, 99.00, 99.00, 0.00, 'settled', 'admin_travel_allowance', NOW())
          `, [bookingId]);
        }
      }

      const fullReason = `Customer Unresponsive: ${reason}`;
      const fullDetails = adminNotes
        ? `${reasonDetails} [Admin Note: ${adminNotes}]`
        : (reasonDetails || 'Customer did not respond to technician/ops attempts. Technician released by central dispatch.');

      const originalAmount = parseFloat(booking.final_amount || booking.visit_fee || 99.00);
      const liveFeeConf = await getLiveFeeSettings();
      const custFeeRate = liveFeeConf.customerFeePercent;
      const pgFeeRate = liveFeeConf.gatewayFeePercent;
      let platformFeeDeduction = 0.00;
      let gatewayChargeDeduction = 0.00;
      let refundAmount = 0.00;

      if (!compensateTech) {
        platformFeeDeduction = parseFloat((originalAmount * (custFeeRate / 100.0)).toFixed(2));
        gatewayChargeDeduction = parseFloat((originalAmount * (pgFeeRate / 100.0)).toFixed(2));
        refundAmount = parseFloat(Math.max(0, originalAmount - (platformFeeDeduction + gatewayChargeDeduction)).toFixed(2));
      }

      // Update booking to cancelled
      const updateRes = await query(`
        UPDATE bookings 
        SET status               = 'cancelled',
            cancellation_reason  = $1,
            cancellation_details = $2,
            cancelled_by         = 'admin_ops',
            cancelled_at         = NOW(),
            refund_amount        = $4,
            refund_platform_fee  = $5,
            refund_gateway_fee   = $6,
            refund_status        = 'REFUND_INITIATED',
            technician_id        = NULL
        WHERE id = $3
        RETURNING *
      `, [fullReason, fullDetails, bookingId, refundAmount, platformFeeDeduction, gatewayChargeDeduction]);

      // Release advance payment and mark refunded to customer wallet
      try {
        await query(`
          UPDATE payments
          SET status = 'refunded',
              amount_total = $2,
              pg_fee = $3,
              platform_commission = $4,
              settled_at = NOW()
          WHERE booking_id = $1 AND status <> 'refunded'
        `, [bookingId, refundAmount, gatewayChargeDeduction, platformFeeDeduction]);
      } catch (refundErr) {
        fastify.log.warn('Release technician customer refund note: ' + refundErr.message);
      }

      // Record immutable audit log
      await query(`
        INSERT INTO audit_logs (booking_id, event_type, actor_id, actor_type, metadata)
        VALUES ($1, 'ADMIN_RELEASE_TECH_CUSTOMER_UNRESPONSIVE', 'admin_salem_central', 'admin', $2)
      `, [bookingId, JSON.stringify({
        technicianId,
        techName,
        reason: fullReason,
        compensateTech,
        adminNotes,
        timestamp: new Date().toISOString()
      })]);

      return {
        success: true,
        message: `Technician ${techName} has been released. Booking #${bookingId} marked as cancelled due to customer unresponsiveness.${compensateTech ? ' Technician compensated ₹99 travel fee.' : ''}`,
        booking: updateRes.rows[0]
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  const extractAdminActor = (userVal, fallback = 'admin_ops') => {
    if (!userVal) return fallback;
    if (typeof userVal === 'object' && userVal !== null) {
      return String(userVal.email || userVal.name || userVal.id || fallback).substring(0, 50);
    }
    if (typeof userVal === 'string') {
      const trimmed = userVal.trim();
      if (trimmed.startsWith('{')) {
        try {
          const parsed = JSON.parse(trimmed);
          return String(parsed.email || parsed.name || parsed.id || fallback).substring(0, 50);
        } catch (_) {}
      }
      return trimmed.substring(0, 50);
    }
    return String(userVal).substring(0, 50);
  };

  // 10C. Admin General-Purpose Cancel Order & Release Technician
  const handleCancelBooking = async (req, reply) => {
    try {
      const bookingId = req.params?.id || req.body?.bookingId;
      const {
        reason,
        details = '',
        reasonDetails = '',
        compensateTech = false,
        adminNotes = '',
        adminId = 'admin_ops',
        adminUser
      } = req.body || {};

      const actualDetails = details || reasonDetails;
      const actualAdmin = extractAdminActor(adminUser || adminId, 'admin_ops');

      if (!bookingId) {
        return reply.status(400).send({ success: false, error: 'bookingId is required' });
      }
      if (!reason) {
        return reply.status(400).send({ success: false, error: 'reason is required' });
      }

      // Fetch booking
      const bookingRes = await query(`
        SELECT b.*, 
               t.full_name as tech_name, t.phone as tech_phone
        FROM bookings b
        LEFT JOIN technicians t ON b.technician_id = t.id
        WHERE b.id = $1
      `, [bookingId]);

      if (bookingRes.rows.length === 0) {
        return reply.status(404).send({ success: false, error: 'Booking not found' });
      }

      const booking = bookingRes.rows[0];

      // Guard: already cancelled/completed
      if (['cancelled', 'completed'].includes(booking.status)) {
        return reply.status(400).send({
          success: false,
          error: `Booking is already ${booking.status} and cannot be cancelled again.`
        });
      }

      const technicianId = booking.technician_id;
      const techName = booking.tech_name || 'Unassigned';
      const hasTech = Boolean(technicianId);

      // 1. Release the technician — set back online & available
      if (hasTech) {
        await query(`
          UPDATE technicians
          SET is_online = TRUE
          WHERE id = $1
        `, [technicianId]);

        // Optional travel compensation
        if (compensateTech) {
          // Same two defects as the release-technician path: no `amount` column and a status
          // label outside the payment_status enum. Both are corrected here.
          await query(`
            INSERT INTO payments (booking_id, amount_total, tech_payout_amount, platform_commission, status, payment_method, settled_at)
            VALUES ($1, 99.00, 99.00, 0.00, 'settled', 'admin_travel_allowance', NOW())
          `, [bookingId]);
        }
      }

      // 2. Cancel the booking & calculate exact refund figures
      const fullDetails = [
        actualDetails,
        adminNotes ? `[Admin Note: ${adminNotes}]` : ''
      ].filter(Boolean).join(' ').trim() || 'Cancelled by Shazu One Central Operations admin.';

      const originalAmount = parseFloat(booking.final_amount || booking.visit_fee || 99.00);
      const liveFeeConf = await getLiveFeeSettings();
      const custFeeRate = liveFeeConf.customerFeePercent;
      const pgFeeRate = liveFeeConf.gatewayFeePercent;
      let platformFeeDeduction = 0.00;
      let gatewayChargeDeduction = 0.00;
      let refundAmount = 0.00;

      if (!compensateTech) {
        platformFeeDeduction = parseFloat((originalAmount * (custFeeRate / 100.0)).toFixed(2));
        gatewayChargeDeduction = parseFloat((originalAmount * (pgFeeRate / 100.0)).toFixed(2));
        refundAmount = parseFloat(Math.max(0, originalAmount - (platformFeeDeduction + gatewayChargeDeduction)).toFixed(2));
      }

      const updateRes = await query(`
        UPDATE bookings
        SET status               = 'cancelled',
            cancellation_reason  = $1,
            cancellation_details = $2,
            cancelled_by         = $3,
            cancelled_at         = NOW(),
            refund_amount        = $4,
            refund_platform_fee  = $5,
            refund_gateway_fee   = $6,
            refund_status        = 'REFUND_INITIATED',
            technician_id        = NULL
        WHERE id = $7
        RETURNING *
      `, [reason, fullDetails, actualAdmin, refundAmount, platformFeeDeduction, gatewayChargeDeduction, bookingId]);

      // Record accurate refund in payments ledger
      try {
        await query(`
          UPDATE payments
          SET status = 'refunded',
              amount_total = $2,
              pg_fee = $3,
              platform_commission = $4,
              settled_at = NOW()
          WHERE booking_id = $1 AND status <> 'refunded'
        `, [bookingId, refundAmount, gatewayChargeDeduction, platformFeeDeduction]);
      } catch (refundErr) {
        fastify.log.warn('Admin cancel customer refund note: ' + refundErr.message);
      }

      // 3. Audit log
      await query(`
        INSERT INTO audit_logs (booking_id, event_type, actor_id, actor_type, metadata)
        VALUES ($1, 'ADMIN_CANCEL_ORDER', $2, 'admin', $3)
      `, [
        bookingId,
        actualAdmin,
        JSON.stringify({
          reason,
          reasonDetails: fullDetails,
          previousStatus: booking.status,
          technicianId: technicianId || null,
          techName,
          compensateTech,
          timestamp: new Date().toISOString()
        })
      ]);

      return {
        success: true,
        message: `Order #${bookingId} cancelled by admin.${hasTech ? ` Technician ${techName} released and set online.` : ''}${compensateTech ? ' Travel allowance (₹99) credited to technician.' : ''}`,
        booking: updateRes.rows[0],
        techReleased: hasTech,
        compensated: compensateTech && hasTech
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  };

  fastify.post('/admin/bookings/cancel-order', handleCancelBooking);
  fastify.post('/admin/bookings/:id/cancel', handleCancelBooking);

  // 10a-1. Admin: List Pending Reschedule Requests with Live Technician Capacity & Availability Metrics
  fastify.get('/admin/reschedule-requests', async (req, reply) => {
    try {
      const reqRes = await query(
        `SELECT b.*, t.full_name AS technician_name, t.phone AS technician_phone,
                t.primary_trade AS technician_trade, COALESCE(t.daily_job_capacity, 4) AS technician_capacity
         FROM bookings b
         LEFT JOIN technicians t ON b.technician_id = t.id
         WHERE b.reschedule_status IN ('pending_admin_approval', 'pending_tech_approval', 'pending_tech_accept')
           AND b.status NOT IN ('completed', 'cancelled')
           AND COALESCE(b.refund_status, '') <> 'REFUNDED'
         ORDER BY b.last_rescheduled_at DESC NULLS LAST, b.created_at DESC`
      );

      const techRes = await query(
        `SELECT t.id, t.full_name, t.phone, t.primary_trade AS trade_type, t.is_online, t.is_kyc_verified AS is_verified,
                COALESCE(t.rating_avg, 4.8) AS rating,
                COALESCE(t.daily_job_capacity, 4) AS daily_job_capacity,
                (SELECT COUNT(*)::int FROM bookings b
                 WHERE b.technician_id = t.id
                   AND (b.created_at >= CURRENT_DATE OR b.scheduled_slot LIKE '%' || TO_CHAR(CURRENT_DATE, 'YYYY-MM-DD') || '%')
                   AND b.status NOT IN ('cancelled', 'completed')
                   AND COALESCE(b.refund_status, '') <> 'REFUNDED') AS active_jobs_today
         FROM technicians t
         WHERE t.is_kyc_verified = true
         ORDER BY t.is_online DESC, active_jobs_today ASC, t.full_name ASC`
      );

      const technicians = techRes.rows.map((t) => ({
        ...t,
        remaining_slots: Math.max(0, Number(t.daily_job_capacity || 4) - Number(t.active_jobs_today || 0))
      }));

      return {
        success: true,
        requests: reqRes.rows,
        technicians
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // 10a-2. Admin: Approve Customer or Technician Reschedule Request (with Capacity Check & Optional Tech Reassignment)
  fastify.post('/admin/bookings/:id/approve-reschedule', async (req, reply) => {
    try {
      const { id } = req.params;
      const {
        adminUser = 'Salem Central Operations Desk',
        notes,
        technicianId = null,
        requireTechAccept = true,
        force = false
      } = req.body || {};
      const actualAdmin = extractAdminActor(adminUser, 'Salem Central Operations Desk');

      const bRes = await query('SELECT * FROM bookings WHERE id = $1', [id]);
      if (bRes.rows.length === 0) {
        return reply.status(404).send({ success: false, error: 'Booking not found' });
      }

      const b = bRes.rows[0];
      const targetSlot = b.proposed_rescheduled_slot || b.scheduled_slot;
      const targetTechId = technicianId ? Number(technicianId) : b.technician_id;

      // Enforce technician daily job capacity limit before approving/assigning
      if (targetTechId && !force) {
        const tCheck = await query(
          `SELECT t.id, t.full_name, COALESCE(t.daily_job_capacity, 4) AS capacity,
                  (SELECT COUNT(*)::int FROM bookings bk
                   WHERE bk.technician_id = t.id
                     AND bk.id <> $2
                     AND (bk.created_at >= CURRENT_DATE OR bk.scheduled_slot LIKE '%' || TO_CHAR(CURRENT_DATE, 'YYYY-MM-DD') || '%')
                     AND bk.status NOT IN ('cancelled', 'completed')
                     AND COALESCE(bk.refund_status, '') <> 'REFUNDED') AS today_count
           FROM technicians t WHERE t.id = $1`,
          [targetTechId, id]
        );
        if (tCheck.rows.length > 0) {
          const { full_name, capacity, today_count } = tCheck.rows[0];
          if (today_count >= capacity) {
            return reply.status(409).send({
              success: false,
              code: 'DAILY_CAPACITY_REACHED',
              error: `${full_name} has reached their daily job limit (${today_count}/${capacity} active jobs). Choose another available technician or override.`
            });
          }
        }
      }

      const nextRescheduleStatus = (targetTechId && requireTechAccept) ? 'pending_tech_accept' : 'approved';

      const updateRes = await query(
        `UPDATE bookings
         SET scheduled_slot = $1,
             technician_id = COALESCE($2, technician_id),
             proposed_rescheduled_slot = NULL,
             proposed_rescheduled_by = NULL,
             reschedule_status = $3,
             reschedule_count = COALESCE(reschedule_count, 0) + 1,
             last_rescheduled_by = $4,
             last_rescheduled_at = CURRENT_TIMESTAMP,
             reschedule_reason = $5
         WHERE id = $6
         RETURNING *`,
        [targetSlot, targetTechId, nextRescheduleStatus, actualAdmin, notes || 'Approved by Central Operations Admin', id]
      );

      try {
        await query(
          `INSERT INTO booking_reschedule_logs (booking_id, old_slot, new_slot, rescheduled_by, reason)
           VALUES ($1, $2, $3, $4, $5)`,
          [id, b.scheduled_slot, targetSlot, actualAdmin, notes || 'Admin approved reschedule']
        );
        await query(
          `INSERT INTO audit_logs (booking_id, event_type, actor_id, actor_type, metadata)
           VALUES ($1, 'RESCHEDULE_APPROVED_BY_ADMIN', $2, 'admin', $3)`,
          [id, actualAdmin, JSON.stringify({ oldSlot: b.scheduled_slot, newSlot: targetSlot, targetTechId, nextRescheduleStatus, notes })]
        );
      } catch (_) { }

      try {
        pushService.sendPushToBookingParty({
          bookingId: id,
          targetRole: 'customer',
          payload: {
            title: 'Reschedule Approved',
            body: `Your appointment is updated to ${targetSlot}.`,
            type: 'order_status',
            url: `/track?bookingId=${id}`
          }
        });
        if (targetTechId) {
          pushService.sendPushToBookingParty({
            bookingId: id,
            targetRole: 'technician',
            payload: {
              title: nextRescheduleStatus === 'pending_tech_accept' ? 'Rescheduled Slot — Confirm Now' : 'Job Rescheduled by Admin',
              body: `Booking #${id} moved to ${targetSlot}. Open Partner Duty to confirm.`,
              type: 'new_job',
              url: '/partner'
            }
          });
        }
      } catch (_) {}

      return {
        success: true,
        message: nextRescheduleStatus === 'pending_tech_accept'
          ? 'Reschedule approved and sent to technician for acceptance.'
          : 'Reschedule request approved by Central Operations.',
        booking: updateRes.rows[0]
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // 10a-3. Admin: Reject Reschedule Request (Retain Original Slot)
  fastify.post('/admin/bookings/:id/reject-reschedule', async (req, reply) => {
    try {
      const { id } = req.params;
      const { adminUser = 'Salem Central Operations Desk', reason } = req.body || {};
      const actualAdmin = extractAdminActor(adminUser, 'Salem Central Operations Desk');

      const bRes = await query('SELECT * FROM bookings WHERE id = $1', [id]);
      if (bRes.rows.length === 0) {
        return reply.status(404).send({ success: false, error: 'Booking not found' });
      }

      const b = bRes.rows[0];

      const updateRes = await query(
        `UPDATE bookings
         SET proposed_rescheduled_slot = NULL,
             proposed_rescheduled_by = NULL,
             reschedule_status = 'rejected',
             reschedule_reason = $1,
             last_rescheduled_at = CURRENT_TIMESTAMP
         WHERE id = $2
         RETURNING *`,
        [reason || 'Rejected by Central Operations Admin; original slot retained', id]
      );

      try {
        await query(
          `INSERT INTO audit_logs (booking_id, event_type, actor_id, actor_type, metadata)
           VALUES ($1, 'RESCHEDULE_REJECTED_BY_ADMIN', $2, 'admin', $3)`,
          [id, actualAdmin, JSON.stringify({ retainedSlot: b.scheduled_slot, reason })]
        );
      } catch (_) { }

      try {
        const targetRole = b.proposed_rescheduled_by === 'technician' ? 'technician' : 'customer';
        pushService.sendPushToBookingParty({
          bookingId: id,
          targetRole,
          payload: {
            title: 'Reschedule Request Declined',
            body: reason || `Original slot (${b.scheduled_slot || 'current'}) has been retained.`,
            type: 'order_status',
            url: targetRole === 'technician' ? '/partner' : `/track?bookingId=${id}`
          }
        });
      } catch (_) {}

      return {
        success: true,
        message: 'Reschedule request rejected. Original appointment slot retained.',
        booking: updateRes.rows[0]
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // 10b. Emergency Admin Payment Override ("Mark as Paid")
  fastify.post('/admin/bookings/:id/payment-override', async (req, reply) => {
    try {
      const { id } = req.params;
      const {
        paymentStage = 'advance', // 'advance', 'final_settlement', 'full'
        amountPaid,
        paymentMethod = 'direct_upi', // 'direct_upi', 'cash_technician', 'cash_central_desk', 'bank_neft_imps'
        transactionRef,
        reason = 'razorpay_gateway_down',
        notes = '',
        adminId = 'admin_central_ops',
        adminUser
      } = req.body || {};
      const safeAdminId = extractAdminActor(adminUser || adminId, 'admin_central_ops');

      // 1. Fetch booking
      const bRes = await query('SELECT * FROM bookings WHERE id = $1', [id]);
      if (bRes.rows.length === 0) {
        return reply.status(404).send({ success: false, error: `Booking #${id} not found` });
      }

      const booking = bRes.rows[0];
      const visitFee = parseFloat(booking.visit_fee) || 99.00;
      const quoteSubtotal = parseFloat(booking.quote_subtotal) || 0.00;
      const parsedAmount = amountPaid !== undefined && amountPaid !== null && !isNaN(parseFloat(amountPaid))
        ? parseFloat(amountPaid)
        : (paymentStage === 'advance' ? visitFee : (paymentStage === 'final_settlement' ? quoteSubtotal : visitFee + quoteSubtotal));

      if (parsedAmount <= 0) {
        return reply.status(400).send({ success: false, error: 'Valid payment amount is required' });
      }

      // 2. Financial calculation
      let techPayoutAmount = 0.00;
      let platformCommission = 0.00;
      let targetStatus = booking.status;
      let targetPaymentStatus = 'settled';

      const methodNames = {
        direct_upi: 'Direct UPI (Company QR)',
        cash_technician: 'Cash Collected by Partner',
        cash_central_desk: 'Cash Received at Central Desk',
        bank_neft_imps: 'Bank Transfer (NEFT/IMPS)'
      };
      const resolvedMethodName = methodNames[paymentMethod] || paymentMethod || 'MANUAL_ADMIN_OVERRIDE';

      const utrRef = transactionRef?.trim() || `MANUAL-${id.substring(0, 8)}-${Date.now()}`;
      const fakeOrderId = `manual_ord_${id}_${Date.now()}`;
      const fakePaymentId = `manual_pay_${id}_${Date.now()}`;

      if (paymentStage === 'advance') {
        // 100% of Advance / Travel fee goes to technician
        techPayoutAmount = parsedAmount;
        platformCommission = 0.00;
        targetPaymentStatus = 'escrow_held';

        // If booking is waiting for payment in created or matching, advance to en_route (if tech assigned) or matching/accepted
        if (booking.status === 'created' || booking.status === 'matching') {
          targetStatus = booking.technician_id ? 'en_route' : 'matching';
        } else if (booking.status === 'accepted') {
          targetStatus = 'en_route';
        }
      } else {
        // Final quote settlement or full payment
        // Dynamic Shazu One platform commission and technician payout
        const commissionPercent = await getPlatformCommissionPercent();
        const split = calculateCommissionSplit(parsedAmount, commissionPercent);
        platformCommission = split.platformCommission;
        techPayoutAmount = split.techPayout;
        targetPaymentStatus = 'settled';
        targetStatus = 'completed';
      }

      // 3. Upsert into payments ledger
      const paymentRes = await query(`
        INSERT INTO payments (
          booking_id, razorpay_order_id, razorpay_payment_id, amount_total,
          tech_payout_amount, platform_commission, status, payment_method, payout_utr,
          settled_at, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7::payment_status, $8, $9, CASE WHEN $7 = 'settled' THEN NOW() ELSE NULL END, NOW())
        RETURNING *;
      `, [
        id,
        fakeOrderId,
        fakePaymentId,
        parsedAmount,
        techPayoutAmount,
        platformCommission,
        targetPaymentStatus,
        resolvedMethodName,
        utrRef
      ]);

      // 4. Update bookings table
      const updatedBookingRes = await query(`
        UPDATE bookings
        SET
          status = $1,
          final_amount = CASE WHEN $2::numeric > 0 THEN $2::numeric ELSE final_amount END,
          completed_at = CASE WHEN $1 = 'completed' THEN NOW() ELSE completed_at END
        WHERE id = $3
        RETURNING *;
      `, [targetStatus, parsedAmount, id]);

      // 5. If completed or settlement, record technician payout disbursal
      if (targetStatus === 'completed' && booking.technician_id) {
        try {
          const tRes = await query('SELECT phone, upi_vpa, full_name FROM technicians WHERE id = $1', [booking.technician_id]);
          const tech = tRes.rows[0];
          await query(`
            INSERT INTO technician_payouts (
              technician_phone, technician_id, amount, upi_id, status, utr_ref, description, created_at
            ) VALUES ($1, $2, $3, $4, 'DISBURSED_100%', $5, $6, NOW())
          `, [
            tech?.phone || 'PARTNER',
            booking.technician_id,
            techPayoutAmount,
            tech?.upi_vpa || null,
            utrRef,
            `Admin manual payment override settlement for Booking #${id} (${resolvedMethodName})`
          ]);
          // Sync technician completed jobs count
          await query(`
            UPDATE technicians 
            SET jobs_completed_count = (
              SELECT count(*)::int FROM bookings WHERE technician_id = $1 AND status = 'completed'
            )
            WHERE id = $1
          `, [booking.technician_id]);
        } catch (pErr) {
          fastify.log.warn('Could not record tech payout on override:', pErr.message);
        }
      }

      // 6. Write to audit_logs
      await query(`
        INSERT INTO audit_logs (booking_id, event_type, actor_id, actor_type, metadata)
        VALUES ($1, 'ADMIN_MANUAL_PAYMENT_OVERRIDE', $2, 'admin', $3)
      `, [
        id,
        safeAdminId,
        JSON.stringify({
          amountPaid: parsedAmount,
          paymentStage,
          paymentMethod: resolvedMethodName,
          transactionRef: utrRef,
          reason,
          notes,
          previousStatus: booking.status,
          newStatus: targetStatus,
          techPayoutAmount,
          platformCommission,
          timestamp: new Date().toISOString()
        })
      ]);

      // 7. Push notification to Technician (if assigned)
      if (booking.technician_id) {
        try {
          const pushService = require('../services/pushNotification.service');
          await pushService.sendPushNotification({
            userId: booking.technician_id,
            role: 'technician',
            payload: {
              title: 'Payment Confirmed by Central Ops',
              body: `Payment of INR ${parsedAmount} for Booking #${id} has been verified (${resolvedMethodName}). Continue service.`,
              tag: `pay-override-${id}`,
              type: 'payment_verified',
              bookingId: id
            }
          });
        } catch (pushErr) { }
      }

      return {
        success: true,
        message: `Booking #${id} successfully marked as PAID (INR ${parsedAmount.toFixed(2)} via ${resolvedMethodName}). Status advanced to '${targetStatus}'.`,
        payment: paymentRes.rows[0],
        booking: updatedBookingRes.rows[0],
        stage: paymentStage,
        amount: parsedAmount,
        status: targetStatus
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // 11. Deep Booking Traceability
  fastify.get('/admin/bookings/:id/trace', async (req, reply) => {
    try {
      const { id } = req.params;
      const [bookingRes, auditsRes, paymentRes] = await Promise.all([
        query(`
          SELECT b.*, 
                 t.full_name as technician_name, t.phone as technician_phone, t.primary_trade, 
                 t.rating_avg as technician_rating, t.aadhaar_card_url as tech_aadhaar_url, 
                 t.is_kyc_verified as tech_kyc_verified, t.upi_vpa as tech_upi
          FROM bookings b
          LEFT JOIN technicians t ON b.technician_id = t.id
          WHERE b.id = $1
        `, [id]),
        query(`SELECT * FROM audit_logs WHERE booking_id = $1 ORDER BY created_at ASC`, [id]),
        query(`SELECT * FROM payments WHERE booking_id = $1`, [id])
      ]);

      if (bookingRes.rows.length === 0) {
        return reply.status(404).send({ success: false, error: 'Booking not found' });
      }

      return {
        success: true,
        booking: bookingRes.rows[0],
        auditLogs: auditsRes.rows,
        payment: paymentRes.rows[0] || null
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // 12. Internal Team RBAC Management
  async function initTeamTable() {
    try {
      await query(`
        CREATE TABLE IF NOT EXISTS admin_team (
          id VARCHAR(64) PRIMARY KEY,
          name VARCHAR(255) NOT NULL,
          email VARCHAR(255) NOT NULL UNIQUE,
          phone VARCHAR(32),
          role VARCHAR(64) NOT NULL DEFAULT 'ops_dispatcher',
          hub_locality VARCHAR(128) DEFAULT 'Salem Central HQ',
          status VARCHAR(32) DEFAULT 'active',
          permissions JSONB DEFAULT '[]'::jsonb,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        )
      `);

      const countRes = await query(`SELECT count(*) as count FROM admin_team`);
      if (parseInt(countRes.rows[0]?.count || 0, 10) === 0) {
        await query(`
          INSERT INTO admin_team (id, name, email, phone, role, hub_locality, status, permissions)
          VALUES 
            ('staff_01', 'Operations Lead', 'admin@shazuone.in', '+91 94432 10001', 'super_admin', 'Salem Central HQ', 'active', '["all"]'::jsonb),
            ('staff_02', 'Dispatch Controller', 'dispatch@shazuone.in', '+91 98421 22340', 'ops_dispatcher', 'Suramangalam Control Hub', 'active', '["dispatch", "tracking", "technicians"]'::jsonb),
            ('staff_03', 'Quality & Support', 'support@shazuone.in', '+91 97890 33411', 'support_quality', 'Customer Grievance Cell', 'active', '["reviews", "feedback", "customers"]'::jsonb),
            ('staff_04', 'Finance & .', 'finance@shazuone.in', '+91 96555 44122', 'finance_officer', 'Accounts & . Desk', 'active', '["settlements", "pricing", "rewards"]'::jsonb)
        `);
      }
    } catch (err) {
      console.warn('admin_team init warning:', err.message);
    }
  }
  await initTeamTable();

  fastify.get('/admin/team', async (req, reply) => {
    try {
      const res = await query(`SELECT * FROM admin_team ORDER BY created_at ASC`);
      return { success: true, count: res.rows.length, team: res.rows };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  fastify.post('/admin/team', async (req, reply) => {
    try {
      const { name, email, phone, role, hub_locality, status, permissions } = req.body;
      if (!name || !email || !role) {
        return reply.status(400).send({ success: false, error: 'Name, email and role are required' });
      }
      const id = 'staff_' + Date.now();
      const res = await query(`
        INSERT INTO admin_team (id, name, email, phone, role, hub_locality, status, permissions)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        RETURNING *
      `, [
        id,
        name,
        email,
        phone || '',
        role,
        hub_locality || 'Salem Central HQ',
        status || 'active',
        JSON.stringify(permissions || [])
      ]);
      return { success: true, member: res.rows[0] };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  fastify.put('/admin/team/:id', async (req, reply) => {
    try {
      const { id } = req.params;
      const { name, email, phone, role, hub_locality, status, permissions } = req.body;
      const res = await query(`
        UPDATE admin_team
        SET 
          name = COALESCE($1, name),
          email = COALESCE($2, email),
          phone = COALESCE($3, phone),
          role = COALESCE($4, role),
          hub_locality = COALESCE($5, hub_locality),
          status = COALESCE($6, status),
          permissions = COALESCE($7, permissions)
        WHERE id = $8
        RETURNING *
      `, [
        name, email, phone, role, hub_locality, status,
        permissions ? JSON.stringify(permissions) : null,
        id
      ]);

      if (res.rows.length === 0) {
        return reply.status(404).send({ success: false, error: 'Member not found' });
      }
      return { success: true, member: res.rows[0] };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  fastify.delete('/admin/team/:id', async (req, reply) => {
    try {
      const { id } = req.params;
      await query(`DELETE FROM admin_team WHERE id = $1`, [id]);
      return { success: true, message: 'Member deleted successfully' };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // Truncate full system data on demand (Preserving settings and admin data)
  fastify.post('/admin/database/truncate-test-data', async (req, reply) => {
    try {
      if (process.env.NODE_ENV === 'production') {
        return reply.status(403).send({ success: false, error: 'Database truncation is disabled in production.' });
      }
      if (!req.body || req.body.confirm !== true) {
        return reply.status(400).send({ success: false, error: 'Explicit confirmation (confirm: true) is required to truncate test data.' });
      }
      console.log('Admin request: Executing full system truncate (preserving settings and admin)...');

      const tablesRes = await query(`
        SELECT table_name 
        FROM information_schema.tables 
        WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
      `);
      const allTables = tablesRes.rows.map(r => r.table_name);

      const tablesToWipe = [
        'booking_reschedule_logs',
        'audit_logs',
        'reviews',
        'payments',
        'quote_items',
        'bookings',
        'chat_messages',
        'technician_payouts',
        'technician_referrals',
        'technician_rejected_leads',
        'platform_feedback',
        'wallet_transactions',
        'support_tickets',
        'otp_verifications',
        'push_subscriptions',
        'passkey_credentials',
        'technicians'
      ].filter(t => allTables.includes(t));

      if (tablesToWipe.length > 0) {
        await query(`TRUNCATE TABLE ${tablesToWipe.join(', ')} RESTART IDENTITY CASCADE;`);
      }

      // Remove non-admin users from users table
      if (allTables.includes('users')) {
        await query(`
          DELETE FROM users 
          WHERE role NOT IN ('admin', 'ops_manager');
        `);
      }

      return {
        success: true,
        message: 'Full system truncated successfully. All bookings, payments, technicians, and customer records wiped. Platform settings and admin data preserved.'
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // Manual or scheduled retention purge for old chats, expired OTPs, stale tokens & notifications
  fastify.post('/admin/maintenance/purge', async (req, reply) => {
    try {
      const { runPurgeCycle } = require('../services/retentionPurge.service');
      const { dryRun = false, chatDays, notifDays, tokenDays } = req.body || {};
      const summary = await runPurgeCycle({ dryRun, chatDays, notifDays, tokenDays });
      return { success: true, ...summary };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // S3 Storage Management: List all uploaded documents/media
  fastify.get('/admin/storage/objects', async (req, reply) => {
    try {
      const { listS3Objects, bucketName } = require('../services/storage.service');
      const { prefix = '' } = req.query || {};
      const objects = await listS3Objects({ prefix });
      const totalBytes = objects.reduce((acc, o) => acc + (o.size || 0), 0);
      const folders = {};
      for (const obj of objects) {
        if (!folders[obj.folder]) folders[obj.folder] = { count: 0, bytes: 0 };
        folders[obj.folder].count += 1;
        folders[obj.folder].bytes += obj.size || 0;
      }
      return {
        success: true,
        bucket: bucketName,
        totalCount: objects.length,
        totalBytes,
        folders,
        objects
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // S3 Storage Management: Download all (or filtered/selected) files as compressed .tar.gz
  fastify.get('/admin/storage/archive', async (req, reply) => {
    try {
      const { createS3TarGzStream } = require('../services/storage.service');
      const { prefix = '', keys = '' } = req.query || {};
      const keyList = keys ? String(keys).split(',').map(k => k.trim()).filter(Boolean) : null;
      const dateStr = new Date().toISOString().slice(0, 10);
      const fileName = prefix
        ? `shazuone-s3-${String(prefix).replace(/[^a-zA-Z0-9_-]/g, '_')}-${dateStr}.tar.gz`
        : `shazuone-s3-backup-${dateStr}.tar.gz`;

      reply.header('Content-Type', 'application/gzip');
      reply.header('Content-Disposition', `attachment; filename="${fileName}"`);
      reply.header('Cache-Control', 'no-store');
      return reply.send(createS3TarGzStream({ prefix, keys: keyList }));
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // S3 Storage Management: Delete single or multiple objects
  const handleDeleteStorageObjects = async (req, reply) => {
    try {
      const { deleteS3Objects } = require('../services/storage.service');
      const { keys = [], key } = req.body || {};
      const targetKeys = Array.isArray(keys) && keys.length > 0 ? keys : (key ? [key] : []);
      if (targetKeys.length === 0) {
        return reply.status(400).send({ success: false, error: 'At least one object key is required.' });
      }
      const result = await deleteS3Objects(targetKeys);
      return { success: true, ...result };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  };

  fastify.delete('/admin/storage/objects', handleDeleteStorageObjects);
  fastify.post('/admin/storage/delete', handleDeleteStorageObjects);
}

module.exports = adminRoutes;
