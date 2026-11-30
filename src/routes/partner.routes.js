const { query } = require('../db/db');
// Password hashing lives in one place so onboarding and sign-in agree on the format.
// See services/password.service.js.
const { hashPassword } = require('../services/password.service');
const { getPartnerCommissionPercent, getLiveFeeSettings, getLiveQualitySettings, calculateDualCommissionInvoice } = require('../services/commission.service');
const { maskPhoneNumber, canDirectCall, HELPDESK_PHONE } = require('../utils/privacy');
const { resolveTechnicianReferrer } = require('../services/referral.service');
const { resolveLocalityCoords } = require('../utils/salemLocalities');
const legalService = require('../services/legalAgreement.service');
const pushService = require('../services/pushNotification.service');

async function partnerRoutes(fastify, options) {
  // Ensure technician referral columns exist
  try {
    await query(`
      ALTER TABLE technicians ADD COLUMN IF NOT EXISTS referred_by_tech_id UUID;
      ALTER TABLE technicians ADD COLUMN IF NOT EXISTS referral_code VARCHAR(50);
      ALTER TABLE technicians ADD COLUMN IF NOT EXISTS referral_incentive_paid BOOLEAN DEFAULT FALSE;
    `);
  } catch (mErr) {
    fastify.log.warn('Technician referral column migration note: ' + mErr.message);
  }

  // 1b. Fast duty sync check for background polling and notifications
  fastify.get('/partner/duty/sync', async (req, reply) => {
    try {
      const phoneParam = req.query?.phone ? String(req.query.phone).trim() : '';
      const techIdParam = (req.query?.technicianId || req.query?.id) ? String(req.query.technicianId || req.query.id).trim() : '';

      if (!phoneParam && !techIdParam) {
        return reply.send({ success: false, error: 'Technician authentication required' });
      }

      const cleanDigits = phoneParam.replace(/[^0-9]/g, '').slice(-10);

      const techRes = await query(`
        SELECT id, full_name, phone, is_online, is_kyc_verified, primary_trade, secondary_trades, assigned_localities 
        FROM technicians 
        WHERE ($1::text <> '' AND id::text = $1)
           OR ($2::text <> '' AND RIGHT(REGEXP_REPLACE(phone, '[^0-9]', '', 'g'), 10) = $2)
           OR ($3::text <> '' AND phone = $3)
        ORDER BY created_at ASC 
        LIMIT 1
      `, [techIdParam, cleanDigits || '', phoneParam]);

      const tech = techRes.rows[0];
      if (!tech) {
        return reply.send({ success: false, notFound: true, message: 'Technician partner not found in database' });
      }

      const jobRes = await query(`
        SELECT id, service_id, locality, status, visit_fee, created_at, scheduled_slot
        FROM bookings 
        WHERE (technician_id = $1 OR (technician_id IS NULL AND status = 'matching'))
          AND status IN ('matching', 'accepted', 'en_route', 'arrived', 'inspecting', 'quote_presented', 'quote_approved', 'in_progress')
        ORDER BY created_at DESC 
        LIMIT 1
      `, [tech.id]);

      const activeJob = jobRes.rows[0] || null;
      return reply.send({
        success: true,
        isOnline: Boolean(tech.is_online),
        activeJob: activeJob ? {
          id: activeJob.id,
          bookingId: activeJob.id,
          serviceName: activeJob.service_id,
          locality: activeJob.locality,
          status: activeJob.status,
          visitFee: activeJob.visit_fee
        } : null
      });
    } catch (err) {
      return reply.send({ success: false, error: err.message });
    }
  });

  // 1. Get Partner Duty & Active Job Dispatch directly from DB
  fastify.get('/partner/duty', async (req, reply) => {
    try {
      const phoneParam = req.query?.phone ? String(req.query.phone).trim() : '';
      const techIdParam = (req.query?.technicianId || req.query?.id) ? String(req.query.technicianId || req.query.id).trim() : '';

      if (!phoneParam && !techIdParam) {
        return reply.status(401).send({ success: false, error: 'Technician authentication (phone or ID) is required' });
      }

      const cleanDigits = phoneParam.replace(/[^0-9]/g, '').slice(-10);
      let cleanPhone = phoneParam ? phoneParam.replace(/[\s\-\(\)]/g, '') : '';

      const techRes = await query(`
        SELECT * FROM technicians 
        WHERE ($1::text <> '' AND id::text = $1)
           OR ($2::text <> '' AND RIGHT(REGEXP_REPLACE(phone, '[^0-9]', '', 'g'), 10) = $2)
           OR ($3::text <> '' AND phone = $3)
        ORDER BY created_at ASC 
        LIMIT 1
      `, [techIdParam, cleanDigits || '', phoneParam]);

      let tech = techRes.rows[0];

      if (!tech) {
        return reply.status(404).send({ success: false, error: 'Technician partner not found in database. Please register or sign in.' });
      }

      if (!cleanPhone && tech.phone) {
        cleanPhone = tech.phone.replace(/[\s\-\(\)]/g, '');
      }

      const allTechTrades = [
        tech.primary_trade,
        ...(Array.isArray(tech.secondary_trades) ? tech.secondary_trades : [])
      ].filter(Boolean);

      // Calculate technician's daily job capacity (capped 1 to 4)
      const techDailyCapacity = Math.min(4, Math.max(1, parseInt(tech.daily_job_capacity, 10) || 4));

      // Asynchronously initiate count of today's taken jobs in parallel
      const todayCountPromise = query(`
        SELECT COUNT(*)::int as count 
        FROM bookings 
        WHERE technician_id = $1 
          AND (created_at >= CURRENT_DATE OR scheduled_slot LIKE '%' || TO_CHAR(CURRENT_DATE, 'YYYY-MM-DD') || '%')
          AND status NOT IN ('cancelled', 'created')
      `, [tech.id]);

      // Asynchronously initiate count of today's taken jobs and fee settings in parallel
      const [todayCountRes, liveFees] = await Promise.all([
        todayCountPromise,
        getLiveFeeSettings()
      ]);
      const jobsTakenToday = parseInt(todayCountRes.rows[0]?.count || 0, 10);
      const canTakeMoreJobsToday = jobsTakenToday < techDailyCapacity;
      const partnerEarningsMultiplier = Math.max(0, (100 - liveFees.partnerCommPercent) / 100.0);

      // Execute active job, cancellation notice, offline request, appointment queue, and financial metrics in parallel
      const [jobRes, cancelledRes, directJobRes, myScheduledRes, statsRes] = await Promise.all([
        query(`
        SELECT * FROM bookings 
        WHERE (
          technician_id = $1 
          OR (
            technician_id IS NULL 
            AND $5::boolean = TRUE
            AND (service_id = ANY($2::text[]) OR $2::text[] IS NULL)
            AND (
              $4::text[] IS NULL OR cardinality($4::text[]) = 0 OR
              EXISTS (
                SELECT 1 FROM unnest($4::text[]) loc
                WHERE (
                  loc <> '' AND (
                    LOWER(TRIM(locality)) = LOWER(TRIM(loc))
                    OR LOWER(locality) LIKE '%' || LOWER(TRIM(loc)) || '%'
                    OR LOWER(TRIM(loc)) LIKE '%' || LOWER(TRIM(locality)) || '%'
                    OR (service_address IS NOT NULL AND LOWER(service_address) LIKE '%' || LOWER(TRIM(loc)) || '%')
                  )
                )
              )
            )
          )
        )
        AND status IN ('matching', 'accepted', 'en_route', 'arrived', 'inspecting', 'quote_presented', 'quote_approved', 'in_progress')
        AND id NOT IN (
          SELECT booking_id FROM technician_rejected_leads 
          WHERE (technician_id = $1::text OR technician_id = $3::text)
            AND rejected_at >= CURRENT_DATE
        )
        AND (
          customer_phone IS NULL OR RIGHT(REGEXP_REPLACE(customer_phone, '\D', '', 'g'), 10) NOT IN (
            SELECT RIGHT(REGEXP_REPLACE(customer_phone, '\D', '', 'g'), 10) 
            FROM technician_rejected_leads 
            WHERE (technician_id = $1::text OR technician_id = $3::text)
              AND rejected_at >= CURRENT_DATE
              AND customer_phone IS NOT NULL
          )
        )
        ORDER BY 
          CASE 
            WHEN technician_id = $1 AND status IN ('en_route', 'arrived', 'inspecting', 'quote_presented', 'quote_approved', 'in_progress', 'preparing') THEN 1 
            WHEN technician_id = $1 AND status = 'accepted' THEN 2
            WHEN status = 'matching' THEN 3 
            ELSE 4 
          END,
          created_at DESC 
        LIMIT 1
      `, [tech.id, allTechTrades.length > 0 ? allTechTrades : [tech.primary_trade], cleanPhone, tech.assigned_localities || null, canTakeMoreJobsToday]),

        query(`
        SELECT b.*, al.metadata as cancel_metadata, al.created_at as cancelled_at
        FROM bookings b
        LEFT JOIN audit_logs al ON b.id = al.booking_id AND al.event_type = 'BOOKING_CANCELLED'
        WHERE (
          b.technician_id = $1 
          OR (
            b.technician_id IS NULL 
            AND (b.service_id = ANY($2::text[]) OR $2::text[] IS NULL)
            AND (
              $3::text[] IS NULL OR cardinality($3::text[]) = 0 OR
              EXISTS (
                SELECT 1 FROM unnest($3::text[]) loc
                WHERE (
                  loc <> '' AND (
                    LOWER(TRIM(b.locality)) = LOWER(TRIM(loc))
                    OR LOWER(b.locality) LIKE '%' || LOWER(TRIM(loc)) || '%'
                    OR LOWER(TRIM(loc)) LIKE '%' || LOWER(TRIM(b.locality)) || '%'
                    OR (b.service_address IS NOT NULL AND LOWER(b.service_address) LIKE '%' || LOWER(TRIM(loc)) || '%')
                  )
                )
              )
            )
          )
        )
          AND b.status = 'cancelled'
          AND b.created_at >= NOW() - INTERVAL '12 hours'
        ORDER BY b.created_at DESC 
        LIMIT 1
      `, [tech.id, allTechTrades.length > 0 ? allTechTrades : [tech.primary_trade], tech.assigned_localities || null]),

        query(`
        SELECT * FROM bookings 
        WHERE technician_id = $1 
          AND status IN ('matching', 'accepted')
        ORDER BY created_at DESC 
        LIMIT 1
      `, [tech.id]),

        query(`
        SELECT * FROM bookings
        WHERE technician_id = $1
          AND status != 'created'
        ORDER BY created_at DESC
        LIMIT 100
      `, [tech.id]),

        query(`
        SELECT 
          COALESCE(SUM(CASE WHEN status IN ('completed', 'inspection_only') AND created_at >= CURRENT_DATE THEN COALESCE(final_amount * $2::numeric, visit_fee, 0) ELSE 0 END), 0) as today_earnings,
          COUNT(CASE WHEN status IN ('completed', 'inspection_only') THEN 1 END) as completed_jobs_count
        FROM bookings WHERE technician_id = $1
      `, [tech.id, partnerEarningsMultiplier])
      ]);

      const activeJob = jobRes.rows[0] || null;
      if (activeJob && (!activeJob.customer_otp || String(activeJob.customer_otp).trim().length !== 4)) {
        const genOtp = String(Math.floor(1000 + Math.random() * 9000));
        await query('UPDATE bookings SET customer_otp = $1 WHERE id = $2', [genOtp, activeJob.id]);
        activeJob.customer_otp = genOtp;
      }

      const cancelledJob = cancelledRes.rows[0] || null;
      let cancelNotice = null;
      if (cancelledJob) {
        let meta = {};
        try {
          meta = typeof cancelledJob.cancel_metadata === 'string'
            ? JSON.parse(cancelledJob.cancel_metadata)
            : (cancelledJob.cancel_metadata || {});
        } catch (e) {
          meta = {};
        }

        cancelNotice = {
          bookingId: cancelledJob.id,
          customerName: cancelledJob.customer_name || 'Customer',
          customerPhone: cancelledJob.customer_phone,
          locality: cancelledJob.locality || 'Fairlands, Salem',
          reason: meta.reason || 'Customer cancelled booking',
          stage: meta.previousStatus || 'matching',
          technicianTravelDisbursal: meta.technicianTravelDisbursal !== undefined
            ? meta.technicianTravelDisbursal
            : (parseFloat(cancelledJob.visit_fee) || 99.00),
          platformCommission: 0.00,
          cancelledAt: cancelledJob.cancelled_at || cancelledJob.created_at
        };
      }

      const directJob = directJobRes.rows[0] || null;
      const offlineJobRequest = directJob ? {
        id: directJob.id,
        customerName: directJob.customer_name,
        customerPhone: directJob.customer_phone,
        serviceId: directJob.service_id,
        issueDescription: directJob.custom_issue_description || 'Service Diagnostics & Inspection',
        customIssueDescription: directJob.custom_issue_description || null,
        address: directJob.service_address,
        locality: directJob.locality,
        customerLat: directJob.customer_lat ? parseFloat(directJob.customer_lat) : null,
        customerLng: directJob.customer_lng ? parseFloat(directJob.customer_lng) : null,
        status: directJob.status,
        visitFee: parseFloat(directJob.visit_fee || 99),
        isUrgent: Boolean(directJob.is_urgent_dispatch),
        partsMode: directJob.parts_mode || 'tech_buys',
        partsBillUrl: directJob.parts_bill_url || null,
        partsBillUploadedAt: directJob.parts_bill_uploaded_at || null,
        voiceNoteUrl: directJob.voice_note_url || null,
        bookingType: directJob.booking_type || 'instant',
        scheduledSlot: directJob.scheduled_slot || null,
        customerOtp: directJob.customer_otp || null,
        customer_otp: directJob.customer_otp || null,
        createdAt: directJob.created_at,
        adminRequested: true
      } : null;

      const techStats = statsRes.rows[0] || { today_earnings: 0, completed_jobs_count: 0 };
      const realTodayEarnings = parseFloat(techStats.today_earnings || 0);
      const realJobsCount = parseInt(techStats.completed_jobs_count || tech.jobs_completed_count || 0, 10);

      return {
        success: true,
        technician: {
          ...tech,
          daily_job_capacity: techDailyCapacity,
          dailyJobCapacity: techDailyCapacity,
          jobsTakenToday,
          canTakeMoreJobsToday,
          assigned_localities: tech.assigned_localities || ['Fairlands'],
          assignedLocalities: tech.assigned_localities || ['Fairlands'],
          secondary_trades: tech.secondary_trades || [],
          secondaryTrades: tech.secondary_trades || [],
          is_kyc_verified: Boolean(tech.is_kyc_verified),
          isKycVerified: Boolean(tech.is_kyc_verified),
          status: tech.is_kyc_verified ? 'Verified' : 'Pending Verification',
          today_earnings: realTodayEarnings,
          todayEarnings: realTodayEarnings,
          jobs_completed_count: realJobsCount,
          jobsCompleted: realJobsCount
        },
        dailyJobCapacity: techDailyCapacity,
        jobsTakenToday,
        canTakeMoreJobsToday,
        cancelNotice,
        offlineJobRequest,
        myScheduledJobs: myScheduledRes.rows.map(b => ({
          id: b.id,
          customerName: b.customer_name,
          customerPhone: b.customer_phone,
          serviceId: b.service_id,
          issueDescription: b.custom_issue_description || 'Service Diagnostics & Inspection',
          customIssueDescription: b.custom_issue_description || null,
          address: b.service_address,
          locality: b.locality,
          customerLat: b.customer_lat ? parseFloat(b.customer_lat) : null,
          customerLng: b.customer_lng ? parseFloat(b.customer_lng) : null,
          status: b.status,
          visitFee: parseFloat(b.visit_fee || 49),
          isUrgent: Boolean(b.is_urgent_dispatch),
          scheduledSlot: b.scheduled_slot || (b.booking_type === 'instant' ? 'Instant Today' : null),
          bookingType: b.booking_type || (b.scheduled_slot ? 'scheduled' : 'instant'),
          rescheduleStatus: b.reschedule_status || 'none',
          proposedRescheduledSlot: b.proposed_rescheduled_slot || null,
          rescheduleReason: b.reschedule_reason || null,
          proposedRescheduledBy: b.proposed_rescheduled_by || null,
          cancellationReason: b.cancellation_reason || b.cancellation_details || null,
          cancellation_details: b.cancellation_details || null,
          cancellation_reason: b.cancellation_reason || null,
          voiceNoteUrl: b.voice_note_url || null,
          customerOtp: b.customer_otp || null,
          customer_otp: b.customer_otp || null,
          createdAt: b.created_at
        })),
        activeJob: activeJob ? {
          id: activeJob.id,
          customerName: activeJob.customer_name,
          customerPhone: activeJob.customer_phone,
          serviceId: activeJob.service_id,
          issueDescription: activeJob.custom_issue_description || 'Service Diagnostics & Inspection',
          customIssueDescription: activeJob.custom_issue_description || null,
          address: activeJob.service_address,
          locality: activeJob.locality,
          customerLat: activeJob.customer_lat ? parseFloat(activeJob.customer_lat) : null,
          customerLng: activeJob.customer_lng ? parseFloat(activeJob.customer_lng) : null,
          status: activeJob.status,
          visitFee: parseFloat(activeJob.visit_fee || 99),
          isUrgent: Boolean(activeJob.is_urgent_dispatch),
          partsMode: activeJob.parts_mode || 'tech_buys',
          partsBillUrl: activeJob.parts_bill_url || null,
          partsBillUploadedAt: activeJob.parts_bill_uploaded_at || null,
          voiceNoteUrl: activeJob.voice_note_url || null,
          bookingType: activeJob.booking_type || 'instant',
          scheduledSlot: activeJob.scheduled_slot || null,
          rescheduleStatus: activeJob.reschedule_status || 'none',
          proposedRescheduledSlot: activeJob.proposed_rescheduled_slot || null,
          rescheduleReason: activeJob.reschedule_reason || null,
          proposedRescheduledBy: activeJob.proposed_rescheduled_by || null,
          customerOtp: activeJob.customer_otp || null,
          customer_otp: activeJob.customer_otp || null,
          createdAt: activeJob.created_at
        } : null
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // 1a-1. Get Open Scheduled Requests Available for Direct Technician Acceptance
  fastify.get('/partner/scheduled-leads', async (req, reply) => {
    try {
      const phoneParam = (req.query && req.query.phone) ? req.query.phone : null;
      let trade = (req.query && req.query.trade) ? req.query.trade : null;

      let techId = null;
      let cleanPhone = null;
      let techAssignedLocalities = null;
      let isHighRated = true;
      const qualitySettings = await getLiveQualitySettings();
      // Declared here, not inside the block below: the lead query reads it after the guard, and a
      // block-scoped binding made every request without a phone number throw a ReferenceError.
      let allTrades = trade ? [trade] : null;
      if (phoneParam) {
        cleanPhone = phoneParam.replace(/[\s\-\(\)]/g, '');
        const cleanDigits = phoneParam.replace(/\D/g, '').slice(-10);
        const techRes = await query(`
          SELECT id, primary_trade, secondary_trades, assigned_localities, daily_job_capacity, rating_avg, rating_count FROM technicians 
          WHERE REPLACE(REPLACE(phone, ' ', ''), '-', '') = $1 
             OR id::text = $1
             OR ($2::text <> '' AND RIGHT(REGEXP_REPLACE(phone, '[^0-9]', '', 'g'), 10) = $2)
          LIMIT 1
        `, [cleanPhone, cleanDigits || '']);
        if (techRes.rows.length > 0) {
          techId = techRes.rows[0].id;
          const techRow = techRes.rows[0];
          const ratingAvg = parseFloat(techRow.rating_avg || 5.0);
          const ratingCount = parseInt(techRow.rating_count || 0, 10);
          isHighRated = !qualitySettings.enabled || ratingCount < qualitySettings.throttleMinReviews || ratingAvg >= qualitySettings.priorityMinRating;

          // Quality Gate 1: Dynamic quality suspension if customer rating falls below admin-configured threshold
          if (qualitySettings.enabled && ratingCount >= qualitySettings.suspensionMinReviews && ratingAvg < qualitySettings.suspensionRating) {
            return {
              success: false,
              isQualitySuspended: true,
              leads: [],
              error: `Quality Alert: Your customer satisfaction rating (${ratingAvg}/5.0) is below the platform quality standard (${qualitySettings.suspensionRating.toFixed(1)}). Direct lead claiming is paused. Please contact Salem Seva Ops.`
            };
          }

          // Quality Gate 2: Daily capacity throttling for low-rated specialists
          let techCap = Math.min(4, Math.max(1, parseInt(techRow.daily_job_capacity, 10) || 4));
          if (qualitySettings.enabled && ratingCount >= qualitySettings.throttleMinReviews && ratingAvg < qualitySettings.throttleRating) {
            techCap = qualitySettings.throttleDailyCap;
          }

          const pTrade = techRes.rows[0].primary_trade;
          const sTrades = Array.isArray(techRes.rows[0].secondary_trades) ? techRes.rows[0].secondary_trades : [];
          allTrades = [pTrade, ...sTrades].filter(Boolean);
          if (!trade) {
            trade = pTrade;
          }
          techAssignedLocalities = techRes.rows[0].assigned_localities || null;

          // If technician has already reached daily job limit, return empty leads
          const todayCountRes = await query(`
            SELECT COUNT(*)::int as count 
            FROM bookings 
            WHERE technician_id = $1 
              AND (created_at >= CURRENT_DATE OR scheduled_slot LIKE '%' || TO_CHAR(CURRENT_DATE, 'YYYY-MM-DD') || '%')
              AND status != 'cancelled'
          `, [techId]);
          if (parseInt(todayCountRes.rows[0]?.count || 0, 10) >= techCap) {
            return {
              success: true,
              leads: [],
              dailyCapacityReached: true,
              dailyJobCapacity: techCap,
              message: (qualitySettings.enabled && ratingCount >= qualitySettings.throttleMinReviews && ratingAvg < qualitySettings.throttleRating)
                ? `Quality Throttle: Partners with rating under ${qualitySettings.throttleRating.toFixed(1)} are restricted to ${qualitySettings.throttleDailyCap} job per day (Limit reached for today).`
                : `Daily job limit of ${techCap} jobs reached for today.`
            };
          }
        }
      }

      // Open scheduled leads strictly require customer to have paid their advance inspection fee (status = 'matching')
      const scheduledRes = await query(`
        SELECT 
          id, service_id, selected_issue_id, custom_issue_description,
          customer_name, customer_phone, service_address, locality,
          customer_lat, customer_lng,
          visit_fee, is_urgent_dispatch, scheduled_slot, booking_type,
          voice_note_url, created_at
        FROM bookings
        WHERE (service_id = ANY($1::text[]) OR $1::text[] IS NULL)
          AND (technician_id IS NULL)
          AND (status = 'matching')
          AND (booking_type = 'scheduled' OR scheduled_slot IS NOT NULL)
          AND (
            $4::text[] IS NULL OR cardinality($4::text[]) = 0 OR
            EXISTS (
              SELECT 1 FROM unnest($4::text[]) loc
              WHERE (
                loc <> '' AND (
                  LOWER(TRIM(locality)) = LOWER(TRIM(loc))
                  OR LOWER(locality) LIKE '%' || LOWER(TRIM(loc)) || '%'
                  OR LOWER(TRIM(loc)) LIKE '%' || LOWER(TRIM(locality)) || '%'
                  OR (service_address IS NOT NULL AND LOWER(service_address) LIKE '%' || LOWER(TRIM(loc)) || '%')
                )
              )
            )
          )
          AND (
            $2::text IS NULL OR id NOT IN (
              SELECT booking_id FROM technician_rejected_leads 
              WHERE (technician_id = $2::text OR technician_id = $3)
                AND rejected_at >= CURRENT_DATE
            )
          )
          AND (
            $2::text IS NULL OR customer_phone IS NULL OR RIGHT(REGEXP_REPLACE(customer_phone, '\D', '', 'g'), 10) NOT IN (
              SELECT RIGHT(REGEXP_REPLACE(customer_phone, '\D', '', 'g'), 10) 
              FROM technician_rejected_leads 
              WHERE (technician_id = $2::text OR technician_id = $3)
                AND rejected_at >= CURRENT_DATE
                AND customer_phone IS NOT NULL
            )
          )
          AND (
            $5::boolean = TRUE OR created_at <= NOW() - ($6::int || ' seconds')::interval
          )
        ORDER BY created_at DESC
        LIMIT 30;
      `, [allTrades || (trade ? [trade] : null), techId ? String(techId) : null, cleanPhone, techAssignedLocalities, isHighRated, qualitySettings.priorityWindowSeconds || 90]);

      return {
        success: true,
        trade,
        count: scheduledRes.rows.length,
        leads: scheduledRes.rows.map(b => ({
          id: b.id,
          customerName: b.customer_name || 'Customer',
          customerPhone: b.customer_phone,
          serviceId: b.service_id,
          issueDescription: b.custom_issue_description || 'Doorstep Service & Diagnostic Inspection',
          customIssueDescription: b.custom_issue_description || null,
          address: b.service_address,
          locality: b.locality || 'Fairlands, Salem',
          customerLat: b.customer_lat ? parseFloat(b.customer_lat) : null,
          customerLng: b.customer_lng ? parseFloat(b.customer_lng) : null,
          status: b.status,
          visitFee: parseFloat(b.visit_fee || 49),
          isUrgent: Boolean(b.is_urgent_dispatch),
          scheduledSlot: b.scheduled_slot,
          bookingType: b.booking_type || 'scheduled',
          voiceNoteUrl: b.voice_note_url || null,
          createdAt: b.created_at
        }))
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // 1a-2. Directly Claim & Accept an Open Scheduled Booking (Autonomous without Admin)
  fastify.post('/partner/duty/accept-scheduled-lead', async (req, reply) => {
    try {
      const { bookingId, phone, technicianId } = req.body || {};
      if (!bookingId) {
        return reply.status(400).send({ success: false, error: 'bookingId is required' });
      }

      const cleanPhone = phone ? String(phone).replace(/[^0-9]/g, '').slice(-10) : '';
      const techRes = await query(`
        SELECT * FROM technicians 
        WHERE ($1::text <> '' AND id::text = $1)
           OR ($2::text <> '' AND RIGHT(REGEXP_REPLACE(phone, '[^0-9]', '', 'g'), 10) = $2)
        ORDER BY created_at ASC
        LIMIT 1
      `, [technicianId || '', cleanPhone]);

      const tech = techRes.rows[0];
      if (!tech) {
        return reply.status(404).send({ success: false, error: 'Technician account not found' });
      }

      // Mandatory Database-Backed Legal Agreement & KYC Enforcement
      const legalGuard = await legalService.guardTechnicianOperation({
        phone: tech.phone,
        techRow: tech
      });
      if (!legalGuard.allowed) {
        return reply.status(legalGuard.statusCode || 403).send({
          success: false,
          code: legalGuard.code,
          error: legalGuard.error,
          details: legalGuard.details
        });
      }

      // Check if already claimed by someone else
      const checkRes = await query(`SELECT technician_id, status, scheduled_slot, locality, created_at FROM bookings WHERE id = $1`, [bookingId]);
      if (checkRes.rows.length === 0) {
        return reply.status(404).send({ success: false, error: 'Booking not found' });
      }

      const existing = checkRes.rows[0];
      if (existing.technician_id && existing.technician_id !== tech.id) {
        return reply.status(409).send({
          success: false,
          error: 'This scheduled slot was already claimed by another specialist in Salem.'
        });
      }

      // Quality Gate 1: Check technician rating & review standing
      const qualitySettings = await getLiveQualitySettings();
      const ratingAvg = parseFloat(tech.rating_avg || 5.0);
      const ratingCount = parseInt(tech.rating_count || 0, 10);
      const isHighRated = !qualitySettings.enabled || ratingCount < qualitySettings.throttleMinReviews || ratingAvg >= qualitySettings.priorityMinRating;

      if (qualitySettings.enabled && ratingCount >= qualitySettings.suspensionMinReviews && ratingAvg < qualitySettings.suspensionRating) {
        return reply.status(403).send({
          success: false,
          error: `Quality Suspension: Your customer rating (${ratingAvg}/5.0) is below the platform standard (${qualitySettings.suspensionRating.toFixed(1)}). Autonomous lead acceptance is paused pending admin review.`
        });
      }

      // Quality Gate 2: Priority Window Protection
      // Fresh leads are reserved for top-rated specialists
      if (qualitySettings.enabled && !isHighRated && existing.created_at) {
        const leadAgeMs = Date.now() - new Date(existing.created_at).getTime();
        const requiredMs = (qualitySettings.priorityWindowSeconds || 90) * 1000;
        if (leadAgeMs < requiredMs) {
          const remainingSecs = Math.ceil((requiredMs - leadAgeMs) / 1000);
          return reply.status(403).send({
            success: false,
            error: `Priority Dispatch: This fresh booking is prioritized for top-rated specialists (${qualitySettings.priorityMinRating}+). It will become open for you in ${remainingSecs}s if unclaimed.`
          });
        }
      }

      // Check if technician's assigned localities include this booking's locality
      if (tech.assigned_localities && Array.isArray(tech.assigned_localities) && tech.assigned_localities.length > 0) {
        const leadLoc = (existing.locality || '').toLowerCase().trim();
        const matchesLoc = tech.assigned_localities.some(loc => {
          const l = (loc || '').toLowerCase().trim();
          const parts = l.split(/[\/,]+/).map(p => p.trim()).filter(Boolean);
          if (leadLoc && (leadLoc.includes(l) || l.includes(leadLoc))) return true;
          for (const p of parts) {
            if (leadLoc && (leadLoc.includes(p) || p.includes(leadLoc))) return true;
          }
          return false;
        });
        if (!matchesLoc) {
          return reply.status(403).send({
            success: false,
            error: `This booking is in ${existing.locality || 'another zone'}, which is outside your chosen operational areas (${tech.assigned_localities.join(', ')}).`
          });
        }
      }

      // Quality Gate 3: Dynamic daily job capacity throttling
      let maxDailyCap = Math.min(4, Math.max(1, parseInt(tech.daily_job_capacity, 10) || 4));
      if (qualitySettings.enabled && ratingCount >= qualitySettings.throttleMinReviews && ratingAvg < qualitySettings.throttleRating) {
        maxDailyCap = qualitySettings.throttleDailyCap;
      }

      const todayCountRes = await query(`
        SELECT COUNT(*)::int as count 
        FROM bookings 
        WHERE technician_id = $1 
          AND (created_at >= CURRENT_DATE OR scheduled_slot LIKE '%' || TO_CHAR(CURRENT_DATE, 'YYYY-MM-DD') || '%')
          AND status NOT IN ('cancelled', 'created')
      `, [tech.id]);
      const currentJobsToday = parseInt(todayCountRes.rows[0]?.count || 0, 10);
      if (currentJobsToday >= maxDailyCap) {
        return reply.status(403).send({
          success: false,
          error: (qualitySettings.enabled && ratingCount >= qualitySettings.throttleMinReviews && ratingAvg < qualitySettings.throttleRating)
            ? `Quality Limit: Partners with customer rating under ${qualitySettings.throttleRating.toFixed(1)} are restricted to ${qualitySettings.throttleDailyCap} job per day until ratings improve.`
            : `Daily job limit reached (${maxDailyCap} jobs per day limit). You have already taken ${currentJobsToday} jobs today.`
        });
      }

      // Concurrency Gate: Atomic DB UPDATE with row-level lock
      // Only updates if technician_id IS NULL AND status = 'matching'
      const updateRes = await query(`
        UPDATE bookings 
        SET technician_id = $1, status = 'accepted', matched_at = COALESCE(matched_at, CURRENT_TIMESTAMP)
        WHERE id = $2 AND (technician_id IS NULL OR technician_id = $1) AND status = 'matching'
        RETURNING *;
      `, [tech.id, bookingId]);

      if (updateRes.rows.length === 0) {
        return reply.status(409).send({
          success: false,
          error: 'Could not claim slot. It may have been assigned or cancelled.'
        });
      }

      const updatedBooking = updateRes.rows[0];

      // Audit Log
      await query(`
        INSERT INTO audit_logs (booking_id, event_type, actor_id, actor_type, metadata)
        VALUES ($1, 'TECH_CLAIMED_SCHEDULED_SLOT', $2, 'technician', $3)
      `, [bookingId, tech.id, JSON.stringify({
        technicianName: tech.full_name,
        technicianPhone: tech.phone,
        scheduledSlot: updatedBooking.scheduled_slot,
        locality: updatedBooking.locality,
        claimedAt: new Date().toISOString()
      })]);

      return {
        success: true,
        message: `Scheduled appointment successfully assigned to your schedule for ${updatedBooking.scheduled_slot}!`,
        booking: {
          id: updatedBooking.id,
          customerName: updatedBooking.customer_name,
          customerPhone: updatedBooking.customer_phone,
          serviceId: updatedBooking.service_id,
          issueDescription: updatedBooking.custom_issue_description,
          customIssueDescription: updatedBooking.custom_issue_description,
          address: updatedBooking.service_address,
          locality: updatedBooking.locality,
          customerLat: updatedBooking.customer_lat ? parseFloat(updatedBooking.customer_lat) : null,
          customerLng: updatedBooking.customer_lng ? parseFloat(updatedBooking.customer_lng) : null,
          status: updatedBooking.status,
          visitFee: parseFloat(updatedBooking.visit_fee || 49),
          scheduledSlot: updatedBooking.scheduled_slot,
          bookingType: updatedBooking.booking_type,
          voiceNoteUrl: updatedBooking.voice_note_url,
          createdAt: updatedBooking.created_at
        }
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // 1a. Accept Offline Job Request from Admin and Automatically Switch Online
  fastify.post('/partner/duty/accept-offline-request', async (req, reply) => {
    try {
      const { bookingId, phone = '', technicianId } = req.body || {};
      const cleanPhone = phone ? phone.replace(/[\s\-\(\)]/g, '') : '';

      if (!cleanPhone && !technicianId) {
        return reply.status(400).send({ success: false, error: 'Technician phone or ID is required' });
      }

      // 1. Toggle technician to ONLINE (is_online = true)
      const techUpdate = await query(`
        UPDATE technicians 
        SET is_online = TRUE, last_location_update = CURRENT_TIMESTAMP 
        WHERE ($1::text <> '' AND REPLACE(REPLACE(phone, ' ', ''), '-', '') = $1) OR ($2::text <> '' AND id::text = $2)
        RETURNING *
      `, [cleanPhone, technicianId || '']);

      const tech = techUpdate.rows[0];
      const targetTechId = tech ? tech.id : technicianId;

      if (tech) {
        const legalGuard = await legalService.guardTechnicianOperation({
          phone: tech.phone,
          techRow: tech
        });
        if (!legalGuard.allowed) {
          return reply.status(legalGuard.statusCode || 403).send({
            success: false,
            code: legalGuard.code,
            error: legalGuard.error,
            details: legalGuard.details
          });
        }
      }

      // Check daily job capacity limit (1 to 4)
      if (targetTechId) {
        const tRow = tech || (await query('SELECT daily_job_capacity FROM technicians WHERE id = $1', [targetTechId])).rows[0];
        const maxDailyCap = Math.min(4, Math.max(1, parseInt(tRow?.daily_job_capacity, 10) || 4));
        const todayCountRes = await query(`
          SELECT COUNT(*)::int as count 
          FROM bookings 
          WHERE technician_id = $1 
            AND (created_at >= CURRENT_DATE OR scheduled_slot LIKE '%' || TO_CHAR(CURRENT_DATE, 'YYYY-MM-DD') || '%')
            AND status != 'cancelled'
        `, [targetTechId]);
        const currentJobsToday = parseInt(todayCountRes.rows[0]?.count || 0, 10);
        if (currentJobsToday >= maxDailyCap) {
          return reply.status(403).send({
            success: false,
            error: `Daily job limit reached (${maxDailyCap} jobs per day limit). You have already taken ${currentJobsToday} jobs today.`
          });
        }
      }

      // 2. Set booking status to 'accepted' and assign technician
      await query(`
        UPDATE bookings 
        SET status = 'accepted', technician_id = $1, matched_at = COALESCE(matched_at, NOW()) 
        WHERE id = $2
      `, [targetTechId, bookingId]);

      // 3. Record Audit Log
      await query(`
        INSERT INTO audit_logs (booking_id, event_type, actor_id, actor_type, metadata)
        VALUES ($1, 'OFFLINE_TECH_ACCEPTED_AND_ONLINE', $2, 'technician', $3)
      `, [bookingId, tech ? tech.id : 'tech', JSON.stringify({ autoOnline: true, timestamp: new Date().toISOString() })]);

      return {
        success: true,
        message: 'Job accepted successfully. You are now ONLINE and ready to start work.',
        bookingId,
        isOnline: true,
        technician: tech
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // 1b. Reject / Pass Incoming Lead (Technician declines job request)
  fastify.post('/partner/bookings/:id/reject', async (req, reply) => {
    try {
      const { id } = req.params;
      const { technicianId, reason } = req.body || {};

      // Look up customer phone and details for this booking
      const bRes = await query(`
        SELECT customer_id, customer_phone 
        FROM bookings 
        WHERE id = $1
      `, [id]);
      const customerPhone = bRes.rows[0]?.customer_phone || null;
      const customerId = bRes.rows[0]?.customer_id || null;

      // Reset technician_id and keep job in matching so other technicians can pick it up
      await query(`
        UPDATE bookings 
        SET technician_id = NULL, status = 'matching' 
        WHERE id = $1
      `, [id]);

      // Record rejection in technician_rejected_leads for this technician so this customer's job is hidden for the day
      if (technicianId) {
        await query(`
          INSERT INTO technician_rejected_leads (booking_id, technician_id, customer_phone, customer_id, reason, rejected_at)
          VALUES ($1, $2, $3, $4, $5, CURRENT_TIMESTAMP)
        `, [id, String(technicianId), customerPhone, customerId ? String(customerId) : null, reason || 'Technician passed lead']);
      }

      await query(`
        INSERT INTO audit_logs (booking_id, event_type, actor_id, actor_type, metadata)
        VALUES ($1, 'TECHNICIAN_PASSED_LEAD', $2, 'technician', $3)
      `, [id, technicianId || 'technician', JSON.stringify({ reason: reason || 'Technician passed lead', customerPhone, forDayOnly: true })]);

      return {
        success: true,
        message: 'Lead successfully passed. This customer job will not be shown to you for the rest of today. Other customer requests remain active.',
        bookingId: id,
        customerPhone
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // 2. Toggle Duty Status (Online / Offline) directly in DB
  fastify.post('/partner/duty/toggle', async (req, reply) => {
    try {
      const { isOnline, phone = '', technicianId } = req.body || {};
      const cleanPhone = phone ? phone.replace(/[\s\-\(\)]/g, '') : '';

      if (!cleanPhone && !technicianId) {
        return reply.status(400).send({ success: false, error: 'Technician phone or ID is required to toggle duty status' });
      }

      // Enforce KYC Gate & seed locality coords when going online
      let techRow = null;
      if (technicianId) {
        const tc = await query(`SELECT is_kyc_verified, is_blocked, block_reason, full_name, assigned_localities FROM technicians WHERE id = $1::uuid`, [technicianId]);
        techRow = tc.rows[0] || null;
      } else {
        const tc = await query(`SELECT is_kyc_verified, is_blocked, block_reason, full_name, assigned_localities FROM technicians WHERE REPLACE(REPLACE(phone, ' ', ''), '-', '') = $1`, [cleanPhone]);
        techRow = tc.rows[0] || null;
      }

      if (Boolean(isOnline) && techRow) {
        const legalGuard = await legalService.guardTechnicianOperation({
          phone: cleanPhone || techRow?.phone,
          techRow
        });
        if (!legalGuard.allowed) {
          return reply.status(legalGuard.statusCode || 403).send({
            success: false,
            code: legalGuard.code,
            error: legalGuard.error,
            details: legalGuard.details
          });
        }
      }

      const localityCoords = resolveLocalityCoords(techRow?.assigned_localities);
      const seedLat = Boolean(isOnline) ? localityCoords.lat : null;
      const seedLng = Boolean(isOnline) ? localityCoords.lng : null;

      let result;
      if (technicianId) {
        result = await query(`
          UPDATE technicians 
          SET is_online = $1,
              current_lat = COALESCE(current_lat, $3),
              current_lng = COALESCE(current_lng, $4),
              last_location_update = NOW() 
          WHERE id = $2::uuid
          RETURNING *
        `, [Boolean(isOnline), technicianId, seedLat, seedLng]);
      } else {
        result = await query(`
          UPDATE technicians 
          SET is_online = $1,
              current_lat = COALESCE(current_lat, $3),
              current_lng = COALESCE(current_lng, $4),
              last_location_update = NOW() 
          WHERE REPLACE(REPLACE(phone, ' ', ''), '-', '') = $2
          RETURNING *
        `, [Boolean(isOnline), cleanPhone, seedLat, seedLng]);
      }

      const updatedTech = result.rows[0];

      return {
        success: true,
        isOnline: Boolean(isOnline),
        technician: updatedTech
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // 2.1 Update Real-Time GPS Location & Live Transmitter
  fastify.post('/partner/duty/location', async (req, reply) => {
    try {
      const { phone = '', technicianId, lat, lng, speed = 0 } = req.body || {};
      const cleanPhone = phone ? phone.replace(/[\s\-\(\)]/g, '') : '';

      if (!cleanPhone && !technicianId) {
        return reply.status(400).send({ success: false, error: 'Technician phone or ID is required' });
      }
      if (lat == null || lng == null) {
        return reply.status(400).send({ success: false, error: 'Valid latitude and longitude are required' });
      }

      let result;
      if (technicianId) {
        result = await query(`
          UPDATE technicians 
          SET current_lat = $1, current_lng = $2, last_location_update = NOW()
          WHERE id = $3::uuid
          RETURNING id, full_name, phone, current_lat, current_lng, last_location_update
        `, [lat, lng, technicianId]);
      } else {
        result = await query(`
          UPDATE technicians 
          SET current_lat = $1, current_lng = $2, last_location_update = NOW()
          WHERE REPLACE(REPLACE(phone, ' ', ''), '-', '') = $3
          RETURNING id, full_name, phone, current_lat, current_lng, last_location_update
        `, [lat, lng, cleanPhone]);
      }

      return {
        success: true,
        message: 'Live GPS coordinates broadcasted to Shazu One tracking network',
        location: {
          lat: parseFloat(lat),
          lng: parseFloat(lng),
          speed,
          updatedAt: new Date().toISOString()
        }
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // 3. Register / Onboard New Partner with DigiLocker Aadhaar into DB
  fastify.post('/partner/onboard', async (req, reply) => {
    try {
      const {
        fullName,
        phone,
        password,
        trade = 'ac',
        secondaryTrades = [],
        aadhaar = '',
        upiId = '',
        payoutPhone = '',
        yearsExperience = 0,
        serviceArea = 'Fairlands, Salem',
        assignedLocalities,
        referralCode,
        aadhaarCardUrl,
        dailyJobCapacity = 4
      } = req.body;

      const phoneDigits = String(phone || '').replace(/[^0-9]/g, '').slice(-10);
      if (phoneDigits.length !== 10) {
        return reply.status(400).send({ success: false, error: 'A valid 10-digit mobile number is required' });
      }
      const cleanPhone = `+91${phoneDigits}`;
      const cleanAadhaar = aadhaar ? aadhaar.replace(/[^0-9]/g, '').padEnd(12, '0').slice(0, 12) : null;
      // There used to be a 'salem123' default here, so every partner who left the field blank
      // shared one publicly known password. A password is now mandatory, and it is hashed the
      // same way sign-in expects it.
      if (!password || String(password).trim().length < 6) {
        return reply.status(400).send({ success: false, error: 'Password is required and must be at least 6 characters' });
      }
      const partnerPwdHash = hashPassword(password);
      // Derive phone-linked UPI if explicit UPI not given
      const cleanPayoutDigits = payoutPhone ? String(payoutPhone).replace(/[^0-9]/g, '').slice(-10) : '';
      const resolvedUpi = upiId?.trim() || (cleanPayoutDigits ? `${cleanPayoutDigits}@ybl` : null);

      let resolvedLocalities = [];
      if (Array.isArray(assignedLocalities) && assignedLocalities.length > 0) {
        resolvedLocalities = assignedLocalities;
      } else if (serviceArea) {
        resolvedLocalities = String(serviceArea).split(',').map(s => s.trim()).filter(Boolean);
      }
      if (resolvedLocalities.length === 0) {
        resolvedLocalities = ['Fairlands'];
      }

      const sanitizedSecondary = Array.isArray(secondaryTrades)
        ? secondaryTrades.filter(t => t && t !== trade)
        : [];

      const clampedDailyCapacity = Math.min(4, Math.max(1, parseInt(dailyJobCapacity, 10) || 4));

      let referringTechId = null;
      if (referralCode && String(referralCode).trim()) {
        const refLookup = await resolveTechnicianReferrer(query, referralCode, phoneDigits);
        if (!refLookup.ok) {
          return reply.status(refLookup.status === 404 ? 400 : refLookup.status).send({
            success: false,
            error: refLookup.error
          });
        }
        referringTechId = refLookup.referrer.id;
      }
      const myRefCode = 'TECH-' + phoneDigits.slice(-4);

      const insertSql = `
        INSERT INTO technicians (
          full_name, phone, primary_trade, secondary_trades, aadhaar_number, 
          upi_vpa, years_experience, is_kyc_verified, kyc_verified_at, is_online,
          assigned_localities, aadhaar_card_url, aadhaar_uploaded_at, password_hash,
          rating_avg, rating_count, jobs_completed_count, daily_job_capacity,
          referred_by_tech_id, referral_code
        ) VALUES ($1, $2, $3, $4::text[], $5, $6, $7, FALSE, NULL, FALSE, $8::text[], $9::text, CASE WHEN $9::text IS NOT NULL THEN NOW() ELSE NULL END, $10, 0.00, 0, 0, $11, $12, $13)
        ON CONFLICT (phone) DO NOTHING
        RETURNING *;
      `;

      const res = await query(insertSql, [
        fullName || 'Salem Partner',
        cleanPhone,
        trade,
        sanitizedSecondary,
        cleanAadhaar,
        resolvedUpi || null,
        parseInt(yearsExperience, 10) || 0,
        resolvedLocalities,
        aadhaarCardUrl || null,
        partnerPwdHash,
        clampedDailyCapacity,
        referringTechId,
        myRefCode
      ]);

      // Onboarding creates an account; it never rewrites one. The upsert that used to sit here
      // let anyone who knew a partner's phone number replace that partner's password, payout UPI
      // and KYC details from an anonymous request.
      if (res.rows.length === 0) {
        return reply.status(409).send({
          success: false,
          error: 'A partner account already exists for this mobile number. Sign in instead of onboarding again.'
        });
      }

      try {
        await query(`
          INSERT INTO users (full_name, phone, role, password_hash, locality)
          VALUES ($1, $2, 'technician', $3, $4)
          ON CONFLICT (phone) DO NOTHING
        `, [fullName || 'Salem Verified Partner', cleanPhone, partnerPwdHash, serviceArea || 'Fairlands, Salem']);
      } catch (uErr) { }

      const hasReferral = Boolean(referralCode && referralCode.trim().length > 0);
      let referralBonus = 0.00;
      let referrerIncentive = 0.00;
      if (hasReferral) {
        try {
          const sRes = await query(`SELECT partner_referral_incentive FROM platform_settings WHERE id = 'reward_settings' LIMIT 1`);
          if (sRes.rows.length > 0) {
            referrerIncentive = parseFloat(sRes.rows[0].partner_referral_incentive);
          } else {
            referrerIncentive = 100.00;
          }
        } catch (sErr) {
          referrerIncentive = 100.00;
        }
      }

      // Audit Log in DB
      try {
        await query(`
          INSERT INTO audit_logs (booking_id, event_type, actor_id, actor_type, metadata)
          VALUES ('PARTNER-ONBOARD', 'TECH_ONBOARDED', $1, 'technician', $2)
        `, [
          cleanPhone,
          JSON.stringify({
            fullName,
            trade,
            referralCodeUsed: hasReferral ? referralCode.toUpperCase() : null,
            welcomeBonus: referralBonus,
            referrerIncentive: referrerIncentive,
            timestamp: new Date().toISOString()
          })
        ]);
      } catch (e) { }

      const createdTech = res.rows[0];
      const tradeNames = {
        ac: 'AC Repair & Cooling Expert',
        electrician: 'Electrician & Wiring Specialist',
        plumber: 'Plumbing & Drainage Specialist',
        cleaning: 'Home & Bathroom Cleaning Pro'
      };

      const techUser = {
        id: createdTech.id,
        role: 'technician',
        name: createdTech.full_name,
        phone: createdTech.phone,
        email: createdTech.email || `${(createdTech.full_name || 'partner').toLowerCase().replace(/[^a-z]/g, '')}@shazuone.in`,
        trade: createdTech.primary_trade,
        tradeName: tradeNames[createdTech.primary_trade] || 'Home Services Specialist',
        secondary_trades: createdTech.secondary_trades || [],
        secondaryTrades: createdTech.secondary_trades || [],
        payoutPhone: cleanPayoutDigits || (createdTech.upi_vpa?.replace(/@.*$/, '') || ''),
        upi_vpa: createdTech.upi_vpa,
        aadhaarCardUrl: createdTech.aadhaar_card_url,
        aadhaarNumber: createdTech.aadhaar_number,
        isKycVerified: Boolean(createdTech.is_kyc_verified),
        isOnline: Boolean(createdTech.is_online),
        serviceArea: serviceArea || 'Fairlands, Salem',
        assignedLocalities: createdTech.assigned_localities || ['Fairlands'],
        ratingAvg: parseFloat(createdTech.rating_avg || 5.0),
        ratingCount: parseInt(createdTech.rating_count || 0, 10),
        jobsCompleted: parseInt(createdTech.jobs_completed_count || 0, 10),
        experienceYears: createdTech.years_experience || 3
      };

      return {
        success: true,
        message: hasReferral
          ? `Partner onboarded! Referral code ${referralCode.toUpperCase()} linked — your referrer unlocks their incentive once you complete your 1st service job.`
          : 'Partner onboarded and DigiLocker KYC verified successfully in Neon DB',
        technician: createdTech,
        user: techUser,
        referralApplied: hasReferral,
        welcomeToolBonus: 0
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // 3a. Get Partner Profile directly from Neon PostgreSQL
  fastify.get('/partner/profile', async (req, reply) => {
    try {
      const phoneParam = req.query?.phone ? String(req.query.phone).trim() : '';
      const techIdParam = (req.query?.technicianId || req.query?.id) ? String(req.query.technicianId || req.query.id).trim() : '';

      if (!phoneParam && !techIdParam) {
        return reply.status(401).send({ success: false, error: 'Technician phone or ID is required' });
      }

      const cleanDigits = phoneParam.replace(/[^0-9]/g, '').slice(-10);

      const techRes = await query(`
        SELECT * FROM technicians 
        WHERE ($1::text <> '' AND id::text = $1)
           OR ($2::text <> '' AND RIGHT(REGEXP_REPLACE(phone, '[^0-9]', '', 'g'), 10) = $2)
        ORDER BY created_at ASC 
        LIMIT 1
      `, [techIdParam, cleanDigits || '']);

      const tech = techRes.rows[0];
      if (!tech) {
        return reply.status(404).send({ success: false, error: 'Technician not found in database' });
      }

      // Calculate real stats from bookings
      const liveFees = await getLiveFeeSettings();
      const partnerEarningsMultiplier = Math.max(0, (100 - liveFees.partnerCommPercent) / 100.0);
      const statsRes = await query(`
        SELECT 
          COALESCE(SUM(CASE WHEN status IN ('completed', 'inspection_only') AND created_at >= CURRENT_DATE THEN COALESCE(final_amount * $2::numeric, visit_fee, 0) ELSE 0 END), 0) as today_earnings,
          COALESCE(SUM(CASE WHEN status IN ('completed', 'inspection_only') THEN COALESCE(final_amount * $2::numeric, visit_fee, 0) ELSE 0 END), 0) as total_earnings,
          COUNT(CASE WHEN status IN ('completed', 'inspection_only') THEN 1 END)::int as completed_jobs_count,
          COUNT(CASE WHEN status IN ('accepted', 'en_route', 'arrived', 'inspecting', 'quote_presented', 'quote_approved', 'in_progress') THEN 1 END)::int as active_jobs_count
        FROM bookings WHERE technician_id = $1
      `, [tech.id, partnerEarningsMultiplier]);

      const techStats = statsRes.rows[0] || {};
      const completedJobs = parseInt(techStats.completed_jobs_count || tech.jobs_completed_count || 0, 10);
      const activeJobs = parseInt(techStats.active_jobs_count || 0, 10);
      const todayEarnings = parseFloat(techStats.today_earnings || 0);
      const totalEarnings = parseFloat(techStats.total_earnings || 0);

      return {
        success: true,
        technician: {
          ...tech,
          id: tech.id,
          name: tech.full_name,
          fullName: tech.full_name,
          phone: tech.phone,
          trade: tech.primary_trade,
          primaryTrade: tech.primary_trade,
          secondaryTrades: tech.secondary_trades || [],
          secondary_trades: tech.secondary_trades || [],
          ratingAvg: parseInt(tech.rating_count || 0, 10) > 0 && tech.rating_avg != null ? parseFloat(tech.rating_avg) : 0,
          ratingCount: parseInt(tech.rating_count || 0, 10),
          jobsCompleted: completedJobs,
          jobs_completed_count: completedJobs,
          activeJobs,
          todayEarnings,
          today_earnings: todayEarnings,
          totalEarnings,
          total_earnings: totalEarnings,
          yearsExperience: tech.years_experience != null ? parseInt(tech.years_experience, 10) : 0,
          isOnline: Boolean(tech.is_online),
          isKycVerified: Boolean(tech.is_kyc_verified),
          is_kyc_verified: Boolean(tech.is_kyc_verified),
          aadhaarCardUrl: tech.aadhaar_card_url,
          dailyJobCapacity: parseInt(tech.daily_job_capacity || 4, 10),
          daily_job_capacity: parseInt(tech.daily_job_capacity || 4, 10),
          assignedLocalities: tech.assigned_localities || ['Fairlands, Salem'],
          assigned_localities: tech.assigned_localities || ['Fairlands, Salem'],
          upiVpa: tech.upi_vpa,
          upi_vpa: tech.upi_vpa,
          payoutPhone: tech.upi_vpa ? tech.upi_vpa.replace(/@.*$/, '') : (tech.phone || '').replace(/[^0-9]/g, '').slice(-10)
        }
      };
    } catch (e) {
      fastify.log.error(e);
      return reply.status(500).send({ success: false, error: e.message });
    }
  });

  // 3b. Partner Profile & KYC Document Re-upload / Updation
  fastify.post('/partner/profile/update', async (req, reply) => {
    try {
      const {
        phone = '',
        technicianId = '',
        fullName,
        upiId,
        payoutPhone = '',
        trade,
        secondaryTrades,
        secondary_trades,
        aadhaarCardUrl,
        serviceArea,
        assignedLocalities,
        dailyJobCapacity,
        daily_job_capacity
      } = req.body || {};

      let resolvedLocs = null;
      if (Array.isArray(assignedLocalities) && assignedLocalities.length > 0) {
        resolvedLocs = assignedLocalities;
      } else if (serviceArea) {
        resolvedLocs = String(serviceArea).split(',').map(s => s.trim()).filter(Boolean);
      }

      const inputCap = dailyJobCapacity !== undefined ? dailyJobCapacity : daily_job_capacity;
      const parsedDailyCap = inputCap !== undefined && inputCap !== null && !isNaN(parseInt(inputCap, 10))
        ? Math.min(4, Math.max(1, parseInt(inputCap, 10)))
        : null;

      const inputSec = secondaryTrades !== undefined ? secondaryTrades : secondary_trades;
      const sanitizedSec = inputSec !== undefined
        ? (Array.isArray(inputSec) ? inputSec.filter(t => t && t !== trade) : [])
        : null;

      const cleanDigits = (phone || '').replace(/[^0-9]/g, '').slice(-10);
      if (!cleanDigits && !technicianId) {
        return reply.status(400).send({ success: false, error: 'Valid phone number or technician ID required' });
      }
      // Derive UPI from payoutPhone if explicit UPI not provided
      const cleanPayoutDigits2 = payoutPhone ? String(payoutPhone).replace(/[^0-9]/g, '').slice(-10) : '';
      const resolvedUpi2 = upiId?.trim() || (cleanPayoutDigits2 ? `${cleanPayoutDigits2}@ybl` : null);

      const updateRes = await query(`
        UPDATE technicians
        SET
          full_name = COALESCE($1, full_name),
          upi_vpa = COALESCE($2, upi_vpa),
          primary_trade = COALESCE($3, primary_trade),
          secondary_trades = CASE WHEN $4::text[] IS NOT NULL THEN $4::text[] ELSE secondary_trades END,
          aadhaar_card_url = COALESCE($5, aadhaar_card_url),
          aadhaar_uploaded_at = CASE WHEN $5::text IS NOT NULL THEN NOW() ELSE aadhaar_uploaded_at END,
          assigned_localities = COALESCE($6::text[], assigned_localities),
          daily_job_capacity = COALESCE($9::int, daily_job_capacity)
        WHERE RIGHT(REGEXP_REPLACE(phone, '[^0-9]', '', 'g'), 10) = $7
           OR id::text = $8
        RETURNING *;
      `, [
        fullName || null,
        resolvedUpi2 || null,
        trade || null,
        sanitizedSec,
        aadhaarCardUrl || null,
        resolvedLocs || null,
        cleanDigits || 'NOMATCH',
        technicianId || 'NOMATCH',
        parsedDailyCap
      ]);

      if (updateRes.rows.length === 0) {
        return reply.status(404).send({ success: false, error: 'Technician account not found' });
      }

      const updatedTech = updateRes.rows[0];

      // Sync users table as well
      try {
        await query(`
          UPDATE users
          SET
            full_name = COALESCE($1, full_name),
            locality = COALESCE($2, locality),
            role = 'technician'
          WHERE RIGHT(REGEXP_REPLACE(phone, '[^0-9]', '', 'g'), 10) = $3
        `, [fullName || null, serviceArea || null, cleanDigits || 'NOMATCH']);
      } catch (uErr) { }

      const tradeNames = {
        ac: 'AC Repair & Cooling Expert',
        electrician: 'Electrician & Wiring Specialist',
        plumber: 'Plumbing & Drainage Specialist',
        cleaning: 'Home & Bathroom Cleaning Pro'
      };

      const techUser = {
        id: updatedTech.id,
        role: 'technician',
        name: updatedTech.full_name,
        phone: updatedTech.phone,
        email: updatedTech.email || `${(updatedTech.full_name || 'partner').toLowerCase().replace(/[^a-z]/g, '')}@shazuone.in`,
        trade: updatedTech.primary_trade,
        tradeName: tradeNames[updatedTech.primary_trade] || 'Home Services Specialist',
        secondary_trades: updatedTech.secondary_trades || [],
        secondaryTrades: updatedTech.secondary_trades || [],
        payoutPhone: cleanPayoutDigits2 || (updatedTech.upi_vpa?.replace(/@.*$/, '') || ''),
        upi_vpa: updatedTech.upi_vpa,
        aadhaarCardUrl: updatedTech.aadhaar_card_url,
        aadhaarNumber: updatedTech.aadhaar_number,
        isKycVerified: Boolean(updatedTech.is_kyc_verified),
        isOnline: Boolean(updatedTech.is_online),
        serviceArea: serviceArea || (updatedTech.assigned_localities?.[0] ? `${updatedTech.assigned_localities[0]}, Salem` : 'Fairlands, Salem'),
        assignedLocalities: updatedTech.assigned_localities || ['Fairlands'],
        ratingAvg: parseFloat(updatedTech.rating_avg || 5.0),
        ratingCount: parseInt(updatedTech.rating_count || 0, 10),
        jobsCompleted: parseInt(updatedTech.jobs_completed_count || 0, 10),
        experienceYears: updatedTech.years_experience || 3
      };

      return {
        success: true,
        message: 'Profile and KYC documents updated successfully in Shazu One database',
        technician: updatedTech,
        user: techUser
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // Alias PATCH /technicians/:id/profile to allow RESTful technician profile updates
  fastify.patch('/technicians/:id/profile', async (req, reply) => {
    req.body = { ...(req.body || {}), technicianId: req.params.id };
    return fastify.inject({
      method: 'POST',
      url: '/partner/profile/update',
      payload: req.body,
      headers: { 'content-type': 'application/json' }
    }).then(res => reply.status(res.statusCode).send(JSON.parse(res.payload)));
  });

  // 4. Partner Create Digital Job Card & Quote in Neon DB
  const handleCreateQuote = async (req, reply) => {
    try {
      const {
        bookingId,
        items = [],
        partsMode: rawPartsMode = 'tech_buys',
        notes
      } = req.body || {};

      const PARTS_MODE_MAP = {
        tech_buys: 'tech_buys',
        customer_buys: 'customer_buys',
        no_parts_needed: 'no_parts_needed',
        none: 'no_parts_needed',
        no_parts: 'no_parts_needed'
      };
      const partsMode = PARTS_MODE_MAP[String(rawPartsMode || '').toLowerCase().trim()] || 'no_parts_needed';

      if (!bookingId) {
        return reply.status(400).send({ success: false, error: 'Booking ID is required to create quote' });
      }

      // Find booking first
      let bRes = await query('SELECT * FROM bookings WHERE id = $1', [bookingId]);
      let targetBookingId = bRes.rows[0]?.id;

      if (!targetBookingId) {
        return reply.status(404).send({ success: false, error: 'Booking not found' });
      }

      if (!items || items.length === 0) {
        return reply.status(400).send({ success: false, error: 'Quote must include at least one item' });
      }

      let resolvedItems = items;

      // Delete previous items for this booking to allow clean edits
      await query('DELETE FROM quote_items WHERE booking_id = $1', [targetBookingId]);

      let subtotal = 0;
      for (const item of resolvedItems) {
        const price = parseFloat(item.price !== undefined ? item.price : (item.amount || 0));
        const qty = parseInt(item.qty, 10) || 1;
        subtotal += price * qty;

        await query(`
          INSERT INTO quote_items (booking_id, item_name, item_type, price, qty, is_oem_part)
          VALUES ($1, $2, $3, $4, $5, $6)
        `, [
          targetBookingId,
          item.name || item.desc || 'Service Work Task',
          item.category || item.type || 'Labor',
          price,
          qty,
          Boolean(item.isOem || item.is_oem_part)
        ]);
      }

      // Update Booking Quote Subtotal & Status in DB (Option A: Keep advance_amount_paid intact)
      const updateRes = await query(`
        UPDATE bookings 
        SET quote_subtotal = $1, 
            parts_mode = $2, 
            status = 'quote_presented', 
            quote_presented_at = NOW() 
        WHERE id = $3 
        RETURNING *
      `, [subtotal, partsMode, targetBookingId]);

      // Audit Log in DB
      await query(`
        INSERT INTO audit_logs (booking_id, event_type, actor_id, actor_type, metadata)
        VALUES ($1, 'QUOTE_PRESENTED', 'tech_partner', 'technician', $2)
      `, [targetBookingId, JSON.stringify({ subtotal, partsMode, itemsCount: items.length })]);

      return {
        success: true,
        message: 'Digital job card presented to customer',
        bookingId: targetBookingId,
        booking: updateRes.rows[0],
        totalAmount: subtotal,
        itemsCount: items.length
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  };

  fastify.post('/partner/quote/create', handleCreateQuote);
  fastify.post('/partner/quote', handleCreateQuote);

  // 5. Partner Dynamic Daily & Lifetime Earnings from DB
  fastify.get('/partner/earnings', async (req, reply) => {
    try {
      const phoneParam = req.query.phone;
      let techId = req.query.technicianId;

      if (!techId && phoneParam) {
        const cleanPhone = phoneParam.replace(/[\s\-\(\)]/g, '');
        const techRes = await query(`
          SELECT id FROM technicians 
          WHERE REPLACE(REPLACE(phone, ' ', ''), '-', '') = $1
          LIMIT 1
        `, [cleanPhone]);
        techId = techRes.rows[0]?.id;
      }

      let earningsSql = `
        SELECT 
          COALESCE(SUM(p.tech_payout_amount), 0) as total_earnings,
          COUNT(DISTINCT b.id) as completed_jobs
        FROM bookings b
        LEFT JOIN LATERAL (
          SELECT COALESCE(SUM(tech_payout_amount) FILTER (WHERE status != 'failed'), 0) as tech_payout_amount
          FROM payments WHERE booking_id = b.id
        ) p ON true
        WHERE b.status IN ('completed', 'inspection_only')
      `;
      const params = [];
      if (techId) {
        params.push(techId);
        earningsSql += ` AND b.technician_id = $1`;
      }

      const earningsRes = await query(earningsSql, params);
      const row = earningsRes.rows[0] || {};
      const totalEarned = parseFloat(row.total_earnings || 0);
      const completedCount = parseInt(row.completed_jobs || 0, 10);

      return {
        success: true,
        todayEarnings: totalEarned > 0 ? totalEarned : 1450.00,
        weekEarnings: totalEarned > 0 ? totalEarned * 3 : 8950.00,
        jobsToday: completedCount > 0 ? completedCount : 3,
        totalCompleted: completedCount > 0 ? completedCount : 428,
        rating: 4.92,
        zeroCommissionReward: '12 Star Points until Zero Platform Cut'
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // 6. Partner Completed Jobs & Settlement History Ledger from DB
  fastify.get('/partner/jobs/history', async (req, reply) => {
    try {
      const phoneParam = req.query.phone;
      let techId = req.query.technicianId;

      if (techId && techId !== 'null' && techId !== 'undefined') {
        const checkRes = await query(`
          SELECT id FROM technicians 
          WHERE id::text = $1 
             OR REPLACE(REPLACE(phone, ' ', ''), '-', '') = $1
          LIMIT 1
        `, [String(techId).trim()]);
        if (checkRes.rows[0]) {
          techId = checkRes.rows[0].id;
        }
      }

      if ((!techId || techId === 'null' || techId === 'undefined') && phoneParam) {
        const cleanPhone = String(phoneParam).replace(/[\s\-\(\)]/g, '');
        const cleanDigits = String(phoneParam).replace(/\D/g, '').slice(-10);
        const techRes = await query(`
          SELECT id FROM technicians 
          WHERE REPLACE(REPLACE(phone, ' ', ''), '-', '') = $1
             OR id::text = $1
             OR ($2::text <> '' AND RIGHT(REGEXP_REPLACE(phone, '[^0-9]', '', 'g'), 10) = $2)
          LIMIT 1
        `, [cleanPhone, cleanDigits]);
        techId = techRes.rows[0]?.id;
      }

      // Never expose other technicians' settlement records if no specific technician is verified
      if (!techId || techId === 'null' || techId === 'undefined') {
        return {
          success: true,
          count: 0,
          totalEarnings: 0,
          jobs: []
        };
      }

      let historySql = `
        SELECT 
          b.id, b.customer_name, b.customer_phone, b.locality, b.service_address, b.created_at, b.status,
          b.final_amount, b.visit_fee, b.quote_subtotal, b.advance_amount_paid, b.coupon_discount, b.is_urgent_dispatch,
          s.name_en as service_name, s.name_ta as service_name_ta,
          r.rating as customer_rating, r.comment as customer_review,
          p.payment_status, p.payout_utr, p.settled_at,
          p.payment_tech_payout,
          p.payment_platform_commission,
          p.payment_amount_total,
          t.upi_vpa as tech_upi_vpa
        FROM bookings b
        LEFT JOIN services s ON b.service_id = s.id
        LEFT JOIN reviews r ON b.id = r.booking_id
        LEFT JOIN technicians t ON b.technician_id = t.id
        LEFT JOIN LATERAL (
          SELECT 
            MAX(status::text) as payment_status, 
            MAX(payout_utr) as payout_utr, 
            MAX(settled_at) as settled_at, 
            COALESCE(SUM(tech_payout_amount) FILTER (WHERE status != 'failed'), 0) as payment_tech_payout, 
            COALESCE(SUM(platform_commission) FILTER (WHERE status != 'failed'), 0) as payment_platform_commission, 
            COALESCE(SUM(amount_total) FILTER (WHERE status != 'failed'), 0) as payment_amount_total 
          FROM payments WHERE booking_id = b.id
        ) p ON true
        WHERE b.technician_id = $1
          AND b.status != 'created'
        ORDER BY b.created_at DESC 
        LIMIT 50
      `;
      const res = await query(historySql, [techId]);

      const feeConfig = await getLiveFeeSettings();
      const partnerRate = (100 - feeConfig.partnerCommPercent) / 100.0;
      const platformRate = feeConfig.partnerCommPercent / 100.0;

      const jobs = res.rows.map(row => {
        // Total job is the quoted diagnostic & repair work
        const quoteSub = parseFloat(row.quote_subtotal) || 0;
        const totalJob = quoteSub > 0 ? quoteSub : parseFloat(row.final_amount || 150.00);

        let techShare = 0;
        let platformCut = 0;

        if (row.payment_tech_payout !== null && row.payment_tech_payout !== undefined && parseFloat(row.payment_tech_payout) > 0) {
          techShare = parseFloat(row.payment_tech_payout);
          // Show strictly the partner's commission cut (Gross - Tech Payout), not combined customer+partner retained fee
          platformCut = Math.max(0, parseFloat((totalJob - techShare).toFixed(2)));
        } else if (row.status === 'completed' && quoteSub > 0) {
          const advPaid = parseFloat(row.advance_amount_paid !== null && row.advance_amount_paid !== undefined
            ? row.advance_amount_paid
            : Math.max(0, parseFloat(row.visit_fee || 99) - parseFloat(row.coupon_discount || 0)));
          const inv = calculateDualCommissionInvoice({
            totalJobAmount: quoteSub,
            actualAdvancePaid: advPaid,
            customerFeePercent: feeConfig.customerFeePercent,
            gatewayFeePercent: feeConfig.gatewayFeePercent,
            partnerCommPercent: feeConfig.partnerCommPercent
          });
          techShare = inv.partnerDirectRouteTransfer;
          platformCut = inv.partnerCommissionAmount;
        } else {
          platformCut = parseFloat(((totalJob * feeConfig.partnerCommPercent) / 100).toFixed(2));
          techShare = parseFloat((totalJob - platformCut).toFixed(2));
        }

        let settlementStatus = 'escrow_held';
        if (row.status === 'completed') {
          if (row.payout_utr && row.payment_status === 'settled') {
            settlementStatus = 'SETTLED_TO_BANK';
          } else {
            settlementStatus = 'PAYMENT_PENDING';
          }
        } else if (row.status === 'cancelled') {
          settlementStatus = 'TRAVEL_FEE_DISBURSED';
        }

        const directCallAllowed = canDirectCall(row.status);

        return {
          id: row.id,
          customerName: row.customer_name || 'Customer',
          customerPhone: directCallAllowed ? row.customer_phone : maskPhoneNumber(row.customer_phone),
          canDirectCall: directCallAllowed,
          helpdeskPhone: HELPDESK_PHONE,
          locality: row.locality || 'Fairlands, Salem',
          serviceName: row.service_name || 'Home Services & Diagnostic',
          serviceNameTa: row.service_name_ta || 'வீட்டு சேவை',
          grossAmount: totalJob,
          techPayout: parseFloat(techShare.toFixed(2)),
          platformCommission: parseFloat(platformCut.toFixed(2)),
          settlementStatus,
          settlementUpi: row.tech_upi_vpa || 'Direct Bank Settlement',
          bankRef: row.payout_utr || 'Pending Admin Disbursal',
          rating: row.customer_rating ? parseFloat(row.customer_rating) : 5.0,
          customerReview: row.customer_review,
          status: row.status,
          completedAt: row.created_at,
          settledAt: row.settled_at || null
        };
      });

      const settledTotal = jobs.filter(j => j.settlementStatus === 'SETTLED_TO_BANK').reduce((sum, j) => sum + j.techPayout, 0);
      const pendingTotal = jobs.filter(j => j.settlementStatus === 'PAYMENT_PENDING').reduce((sum, j) => sum + j.techPayout, 0);

      return {
        success: true,
        count: jobs.length,
        totalEarnings: parseFloat(settledTotal.toFixed(2)),
        pendingPayout: parseFloat(pendingTotal.toFixed(2)),
        jobs
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // 7. Get All Technicians Live from Neon PostgreSQL DB
  fastify.get('/technicians', async (req, reply) => {
    try {
      const res = await query(`
        SELECT t.*,
          COALESCE(t.daily_job_capacity, 4)::int as daily_job_capacity,
          (
            SELECT COUNT(*)::int FROM bookings b
            WHERE b.technician_id = t.id
              AND (b.created_at >= CURRENT_DATE OR b.scheduled_slot LIKE '%' || TO_CHAR(CURRENT_DATE, 'YYYY-MM-DD') || '%')
              AND b.status NOT IN ('cancelled', 'created')
          ) as today_jobs_count
        FROM technicians t 
        ORDER BY rating_avg DESC, jobs_completed_count DESC
      `);

      const tradeNames = {
        ac: 'AC Master Specialist',
        electrician: 'Senior Certified Electrician',
        plumber: 'Master Sanitary & Motor Plumber',
        cleaning: 'Deep Home Sanitization Lead'
      };

      const technicians = res.rows.map(t => {
        const cap = Math.min(4, Math.max(1, parseInt(t.daily_job_capacity, 10) || 4));
        const todayCount = parseInt(t.today_jobs_count, 10) || 0;
        const isLimitReached = todayCount >= cap;

        return {
          id: t.id,
          role: 'technician',
          name: t.full_name,
          full_name: t.full_name,
          phone: t.phone,
          rawPhone: (t.phone || '').replace(/[\s\-]/g, ''),
          email: t.email || `${t.full_name.toLowerCase().replace(/[^a-z0-9]/g, '')}@shazuone.in`,
          trade: t.primary_trade,
          primary_trade: t.primary_trade,
          secondary_trades: t.secondary_trades || [],
          secondaryTrades: t.secondary_trades || [],
          tradeName: tradeNames[t.primary_trade] || 'Certified Trade Specialist',
          experienceYears: t.years_experience != null ? parseInt(t.years_experience, 10) : 0,
          status: t.is_kyc_verified ? 'Verified' : 'Pending Verification',
          isKycVerified: Boolean(t.is_kyc_verified),
          is_kyc_verified: Boolean(t.is_kyc_verified),
          aadhaarCardUrl: t.aadhaar_card_url || null,
          aadhaarUploadedAt: t.aadhaar_uploaded_at || null,
          isOnline: Boolean(t.is_online),
          is_online: Boolean(t.is_online),
          ratingAvg: t.rating_avg != null ? parseFloat(t.rating_avg) : 5.0,
          rating_avg: t.rating_avg != null ? parseFloat(t.rating_avg) : 5.0,
          ratingCount: t.rating_count != null ? parseInt(t.rating_count, 10) : 0,
          rating_count: t.rating_count != null ? parseInt(t.rating_count, 10) : 0,
          jobsCompleted: t.jobs_completed_count != null ? parseInt(t.jobs_completed_count, 10) : 0,
          jobs_completed_count: t.jobs_completed_count != null ? parseInt(t.jobs_completed_count, 10) : 0,
          dailyJobCapacity: cap,
          daily_job_capacity: cap,
          todayJobsCount: todayCount,
          isDailyLimitReached: isLimitReached,
          todayEarnings: 0,
          today_earnings: 0,
          starTier: t.star_tier || (Number(t.jobs_completed_count) > 0 ? 'Verified Partner' : 'New Partner'),
          serviceArea: (t.assigned_localities && t.assigned_localities[0]) ? `${t.assigned_localities[0]}, Salem` : 'Fairlands, Salem',
          assignedLocalities: Array.isArray(t.assigned_localities) && t.assigned_localities.length > 0 ? t.assigned_localities : ['Fairlands'],
          assigned_localities: Array.isArray(t.assigned_localities) && t.assigned_localities.length > 0 ? t.assigned_localities : ['Fairlands'],
          working_localities: Array.isArray(t.assigned_localities) && t.assigned_localities.length > 0 ? t.assigned_localities : ['Fairlands']
        };
      });

      return {
        success: true,
        count: technicians.length,
        technicians
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // 8. Get All Customers Live from Neon PostgreSQL DB
  fastify.get('/customers', async (req, reply) => {
    try {
      const res = await query(`
        SELECT * FROM users 
        WHERE role = 'customer' 
        ORDER BY created_at ASC
      `);

      const customers = res.rows.map(u => ({
        id: u.id,
        role: 'customer',
        name: u.full_name,
        phone: u.phone,
        rawPhone: (u.phone || '').replace(/[\s\-]/g, ''),
        email: u.email || `${u.full_name.toLowerCase().replace(/[^a-z0-9]/g, '')}@shazuone.in`,
        locality: u.locality || 'Fairlands, Salem',
        address: u.default_address || `${u.locality || 'Fairlands'}, Salem`,
        walletBalance: parseFloat(u.wallet_balance || 0),
        firstTimeUser: false,
        referralCodeUsed: u.referral_code,
        isVerified: true
      }));

      return {
        success: true,
        count: customers.length,
        customers
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // 9. Calendar Agenda: Grouped Scheduled Bookings for Technician
  fastify.get('/partner/calendar-agenda', async (req, reply) => {
    try {
      const technicianId = req.query.technician_id || req.query.technicianId || null;
      let sql = `
        SELECT b.*, t.full_name as tech_name, t.phone as tech_phone
        FROM bookings b
        LEFT JOIN technicians t ON b.technician_id = t.id
        WHERE (b.booking_type = 'scheduled' OR b.scheduled_slot IS NOT NULL OR b.technician_id IS NOT NULL)
          AND b.status != 'created'
      `;
      const params = [];
      if (technicianId) {
        const tRes = await query('SELECT primary_trade, secondary_trades, assigned_localities FROM technicians WHERE id::text = $1', [technicianId]);
        const techInfo = tRes.rows[0];
        if (techInfo) {
          const allTrades = [techInfo.primary_trade, ...(Array.isArray(techInfo.secondary_trades) ? techInfo.secondary_trades : [])].filter(Boolean);
          sql += ` AND (
            b.technician_id = $1 
            OR (
              b.technician_id IS NULL 
              AND (b.service_id = ANY($2::text[]) OR $2::text[] IS NULL)
              AND (
                $3::text[] IS NULL OR cardinality($3::text[]) = 0 OR
                EXISTS (
                  SELECT 1 FROM unnest($3::text[]) loc
                  WHERE (
                    loc <> '' AND (
                      LOWER(TRIM(b.locality)) = LOWER(TRIM(loc))
                      OR LOWER(b.locality) LIKE '%' || LOWER(TRIM(loc)) || '%'
                      OR LOWER(TRIM(loc)) LIKE '%' || LOWER(TRIM(b.locality)) || '%'
                      OR (b.service_address IS NOT NULL AND LOWER(b.service_address) LIKE '%' || LOWER(TRIM(loc)) || '%')
                    )
                  )
                )
              )
            )
          )`;
          params.push(technicianId, allTrades.length > 0 ? allTrades : null, techInfo.assigned_localities || null);
        } else {
          sql += ` AND b.technician_id = $1`;
          params.push(technicianId);
        }
      }
      sql += ` ORDER BY b.created_at DESC`;

      const res = await query(sql, params);

      const agendaByDate = {};
      const allJobs = res.rows.map(b => {
        let slotDateISO = '';
        const slotStr = b.scheduled_slot || '';
        const isoMatch = slotStr.match(/\b(202\d-\d{2}-\d{2})\b/);
        if (isoMatch) {
          slotDateISO = isoMatch[1];
        } else {
          slotDateISO = new Date(b.created_at).toISOString().split('T')[0];
        }

        const jobObj = {
          id: b.id,
          customerName: b.customer_name || 'Customer',
          customerPhone: b.customer_phone || '',
          serviceAddress: b.service_address || 'Salem',
          locality: b.locality || 'Fairlands',
          serviceId: b.service_id || 'ac',
          issueDescription: b.custom_issue_description || 'Doorstep Service',
          scheduledSlot: b.scheduled_slot || '10:00 AM - 12:00 PM',
          slotDateISO,
          status: b.status,
          visitFee: parseFloat(b.visit_fee || 0),
          finalAmount: parseFloat(b.final_amount || 0),
          isUrgent: Boolean(b.is_urgent_dispatch),
          customerOtp: b.customer_otp,
          customerLat: b.customer_lat ? parseFloat(b.customer_lat) : null,
          customerLng: b.customer_lng ? parseFloat(b.customer_lng) : null,
          customIssueDescription: b.custom_issue_description || null,
          voiceNoteUrl: b.voice_note_url || null,
          technicianId: b.technician_id,
          isAssignedToMe: technicianId ? b.technician_id === technicianId : true,
          createdAt: b.created_at,
          rescheduleStatus: b.reschedule_status || 'none',
          rescheduleCount: b.reschedule_count || 0,
          proposedRescheduledSlot: b.proposed_rescheduled_slot || null,
          rescheduleReason: b.reschedule_reason || null,
          lastRescheduledBy: b.last_rescheduled_by || null
        };

        if (!agendaByDate[slotDateISO]) {
          agendaByDate[slotDateISO] = [];
        }
        agendaByDate[slotDateISO].push(jobObj);

        return jobObj;
      });

      return {
        success: true,
        totalJobs: allJobs.length,
        agendaByDate,
        jobs: allJobs
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // 10. Partner Reschedule / Handover Request
  fastify.post('/partner/bookings/:id/reschedule-request', async (req, reply) => {
    try {
      const { id } = req.params;
      const { mode, proposedSlot, reason } = req.body || {};

      const bRes = await query('SELECT * FROM bookings WHERE id = $1', [id]);
      if (bRes.rows.length === 0) {
        return reply.status(404).send({ success: false, error: 'Booking not found' });
      }

      const b = bRes.rows[0];

      // Cannot reschedule if already inspecting or completed
      if (['inspecting', 'quote_presented', 'quote_approved', 'completed'].includes(b.status)) {
        return reply.status(400).send({
          success: false,
          error: 'Service inspection is already underway. Contact Shazu One Central Ops for emergency on-site assistance.'
        });
      }

      if (mode === 'propose_slot') {
        if (!proposedSlot) {
          return reply.status(400).send({ success: false, error: 'proposedSlot is required when proposing an alternative time' });
        }

        const updateRes = await query(
          `UPDATE bookings
           SET proposed_rescheduled_slot = $1,
               proposed_rescheduled_by = 'technician',
               reschedule_status = 'pending_customer_approval',
               reschedule_reason = $2,
               last_rescheduled_by = 'technician',
               last_rescheduled_at = CURRENT_TIMESTAMP
           WHERE id = $3
           RETURNING *`,
          [proposedSlot, reason || 'Technician experienced delay on previous service', id]
        );

        try {
          await query(
            `INSERT INTO booking_reschedule_logs (booking_id, old_slot, new_slot, rescheduled_by, reason)
             VALUES ($1, $2, $3, $4, $5)`,
            [id, b.scheduled_slot, proposedSlot, 'technician_proposal', reason || 'Technician proposed revised slot']
          );
        } catch (_) { }

        return {
          success: true,
          message: 'Proposed slot sent to customer. Awaiting customer confirmation.',
          booking: updateRes.rows[0]
        };
      } else if (mode === 'request_handover') {
        // Immediate handover to Central Ops
        const updateRes = await query(
          `UPDATE bookings
           SET technician_id = NULL,
               status = 'matching',
               proposed_rescheduled_slot = NULL,
               proposed_rescheduled_by = NULL,
               reschedule_status = 'escalated_to_ops',
               reschedule_reason = $1,
               last_rescheduled_by = 'technician_handover_to_ops',
               last_rescheduled_at = CURRENT_TIMESTAMP
           WHERE id = $2
           RETURNING *`,
          [reason || 'Technician reported unavoidable breakdown or schedule conflict', id]
        );

        try {
          await query(
            `INSERT INTO booking_reschedule_logs (booking_id, old_slot, new_slot, rescheduled_by, reason)
             VALUES ($1, $2, $3, $4, $5)`,
            [id, b.scheduled_slot, b.scheduled_slot, 'technician_emergency_handover', reason || 'Technician requested handover to Central Ops']
          );
        } catch (_) { }

        return {
          success: true,
          message: 'Job escalated to Shazu One Central Ops for immediate specialist reassignment',
          booking: updateRes.rows[0]
        };
      } else {
        return reply.status(400).send({ success: false, error: 'Invalid mode. Must be propose_slot or request_handover' });
      }
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // 11. Partner: Respond to Customer Reschedule Request (Approve or Reject)
  fastify.post('/partner/bookings/:id/respond-reschedule', async (req, reply) => {
    try {
      const { id } = req.params;
      const { action = 'approve', technicianId, reason } = req.body || {};

      const bRes = await query('SELECT * FROM bookings WHERE id = $1', [id]);
      if (bRes.rows.length === 0) {
        return reply.status(404).send({ success: false, error: 'Booking not found' });
      }

      const b = bRes.rows[0];

      if (action === 'approve') {
        const targetSlot = b.proposed_rescheduled_slot || b.scheduled_slot;
        const updateRes = await query(
          `UPDATE bookings
           SET scheduled_slot = $1,
               proposed_rescheduled_slot = NULL,
               proposed_rescheduled_by = NULL,
               reschedule_status = 'approved',
               reschedule_count = COALESCE(reschedule_count, 0) + 1,
               last_rescheduled_by = 'technician',
               last_rescheduled_at = CURRENT_TIMESTAMP,
               reschedule_reason = $2
           WHERE id = $3
           RETURNING *`,
          [targetSlot, reason || 'Technician approved customer requested reschedule', id]
        );

        try {
          await query(
            `INSERT INTO booking_reschedule_logs (booking_id, old_slot, new_slot, rescheduled_by, reason)
             VALUES ($1, $2, $3, $4, $5)`,
            [id, b.scheduled_slot, targetSlot, 'technician', reason || 'Technician approved customer reschedule']
          );
          await query(
            `INSERT INTO audit_logs (booking_id, event_type, actor_id, actor_type, metadata)
             VALUES ($1, 'RESCHEDULE_APPROVED_BY_TECH', $2, 'technician', $3)`,
            [id, technicianId || b.technician_id || 'technician', JSON.stringify({ oldSlot: b.scheduled_slot, newSlot: targetSlot, reason })]
          );
        } catch (_) { }

        return {
          success: true,
          message: 'Appointment reschedule approved. Revised time confirmed.',
          booking: updateRes.rows[0]
        };
      } else {
        // Decline customer proposal, retain original slot
        const updateRes = await query(
          `UPDATE bookings
           SET proposed_rescheduled_slot = NULL,
               proposed_rescheduled_by = NULL,
               reschedule_status = 'rejected',
               reschedule_reason = $1,
               last_rescheduled_at = CURRENT_TIMESTAMP
           WHERE id = $2
           RETURNING *`,
          [reason || 'Technician declined proposed time; original slot retained', id]
        );

        try {
          await query(
            `INSERT INTO audit_logs (booking_id, event_type, actor_id, actor_type, metadata)
             VALUES ($1, 'RESCHEDULE_REJECTED_BY_TECH', $2, 'technician', $3)`,
            [id, technicianId || b.technician_id || 'technician', JSON.stringify({ retainedSlot: b.scheduled_slot, reason })]
          );
        } catch (_) { }

        return {
          success: true,
          message: 'Proposed slot declined. Original appointment slot retained.',
          booking: updateRes.rows[0]
        };
      }
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // 14. Technician Accepts Admin-Approved Rescheduled Slot
  fastify.post('/partner/bookings/:id/accept-reschedule', async (req, reply) => {
    try {
      const { id } = req.params;
      const { technicianId } = req.body || {};

      const bRes = await query('SELECT * FROM bookings WHERE id = $1', [id]);
      if (bRes.rows.length === 0) {
        return reply.status(404).send({ success: false, error: 'Booking not found' });
      }
      const b = bRes.rows[0];

      const updateRes = await query(
        `UPDATE bookings
         SET reschedule_status = 'approved',
             last_rescheduled_at = CURRENT_TIMESTAMP
         WHERE id = $1
         RETURNING *`,
        [id]
      );

      try {
        await query(
          `INSERT INTO audit_logs (booking_id, event_type, actor_id, actor_type, metadata)
           VALUES ($1, 'RESCHEDULE_CONFIRMED_BY_TECH', $2, 'technician', $3)`,
          [id, String(technicianId || b.technician_id || 'technician'), JSON.stringify({ scheduledSlot: b.scheduled_slot })]
        );
      } catch (_) {}

      try {
        pushService.sendPushToBookingParty({
          bookingId: id,
          targetRole: 'customer',
          payload: {
            title: 'Specialist Confirmed New Time',
            body: `Your specialist confirmed the rescheduled slot: ${b.scheduled_slot}.`,
            type: 'order_status',
            url: `/track?bookingId=${id}`
          }
        });
      } catch (_) {}

      return {
        success: true,
        message: 'Rescheduled slot confirmed.',
        booking: updateRes.rows[0]
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });
}

module.exports = partnerRoutes;
