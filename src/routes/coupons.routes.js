const { query } = require('../db/db');

async function couponsRoutes(fastify, options) {
  // Ensure coupons table exists and seed default promotional codes if empty
  try {
    await query(`
      CREATE TABLE IF NOT EXISTS coupons (
        id SERIAL PRIMARY KEY,
        code VARCHAR(50) UNIQUE NOT NULL,
        discount_type VARCHAR(20) DEFAULT 'flat', -- 'flat' (INR) or 'percent' (%)
        discount_value NUMERIC(10,2) NOT NULL,
        min_order_amount NUMERIC(10,2) DEFAULT 0.00,
        max_discount_cap NUMERIC(10,2) DEFAULT NULL,
        description VARCHAR(255),
        is_active BOOLEAN DEFAULT TRUE,
        valid_from TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        valid_until TIMESTAMP WITH TIME ZONE DEFAULT NULL,
        usage_limit INT DEFAULT NULL,
        times_used INT DEFAULT 0,
        is_first_booking BOOLEAN DEFAULT FALSE,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
      ALTER TABLE coupons ADD COLUMN IF NOT EXISTS is_first_booking BOOLEAN DEFAULT FALSE;
    `);

    // Table definition kept intact; no auto-seeding or re-activation on server restart
  } catch (err) {
    fastify.log.warn('Coupons table initialization warning: ' + err.message);
  }

  // Helper to calculate discount given coupon and order amount
  const computeDiscount = (coupon, bookingAmount) => {
    const amt = parseFloat(bookingAmount || 0);
    const minAmt = parseFloat(coupon.min_order_amount || 0);

    if (amt < minAmt) {
      return {
        valid: false,
        discount: 0,
        message: `Minimum order amount of INR ${minAmt.toFixed(0)} required for coupon ${coupon.code}`
      };
    }

    let discount = 0;
    if (coupon.discount_type === 'percent') {
      discount = (amt * parseFloat(coupon.discount_value)) / 100;
      if (coupon.max_discount_cap !== null && coupon.max_discount_cap !== undefined) {
        discount = Math.min(discount, parseFloat(coupon.max_discount_cap));
      }
    } else {
      discount = parseFloat(coupon.discount_value);
    }

    // Never exceed booking amount
    discount = Math.min(discount, amt);
    discount = Math.round(discount * 100) / 100;

    return {
      valid: true,
      discount,
      message: `Coupon ${coupon.code} applied: INR ${discount.toFixed(0)} off`
    };
  };

  // 1. GET /coupons/active - Public Available Coupons
  fastify.get('/coupons/active', async (req, reply) => {
    try {
      const { phone = '', userId = null } = req.query || {};
      const cleanPhone = (phone || '').replace(/[\s\-\(\)\+]/g, '').slice(-10);

      let isReferralEligible = false;
      let isFirstBookingUser = true;

      if (cleanPhone || userId) {
        // Check referral eligibility
        const uRes = await query(`
          SELECT id, referral_code, referred_by,
            (SELECT COUNT(*)::int FROM users u2 WHERE u2.referred_by = users.referral_code OR (u2.referred_by IS NOT NULL AND RIGHT(REGEXP_REPLACE(u2.referred_by, '[^0-9]', '', 'g'), 10) = RIGHT(REGEXP_REPLACE(users.phone, '[^0-9]', '', 'g'), 10))) as referral_count
          FROM users
          WHERE ($1::text IS NOT NULL AND id::text = $1)
             OR ($2::text <> '' AND RIGHT(REGEXP_REPLACE(phone, '[^0-9]', '', 'g'), 10) = $2)
          LIMIT 1
        `, [userId, cleanPhone]);
        if (uRes.rows.length > 0) {
          const u = uRes.rows[0];
          let validReferredBy = false;
          if (u.referred_by) {
            const refDigits = String(u.referred_by).replace(/[^0-9]/g, '').slice(-10);
            const refCheck = await query(`
              SELECT id FROM users
              WHERE UPPER(referral_code) = $1
                 OR ($2::text <> '' AND RIGHT(REGEXP_REPLACE(phone, '[^0-9]', '', 'g'), 10) = $2)
              LIMIT 1
            `, [String(u.referred_by).toUpperCase(), refDigits]);
            validReferredBy = refCheck.rows.length > 0;
          }
          isReferralEligible = Boolean(validReferredBy || parseInt(u.referral_count, 10) > 0);
        }

        // Check if user has prior bookings
        try {
          const bRes = await query(`
            SELECT COUNT(*)::int as count FROM bookings 
            WHERE status != 'cancelled'
              AND (
                ($1::text IS NOT NULL AND customer_id = $1)
                OR ($2::text <> '' AND RIGHT(REGEXP_REPLACE(customer_phone, '[^0-9]', '', 'g'), 10) = $2)
              )
          `, [userId, cleanPhone]);
          if (bRes.rows.length > 0 && parseInt(bRes.rows[0].count, 10) > 0) {
            isFirstBookingUser = false;
          }
        } catch (_) {}
      }

      const res = await query(`
        SELECT id, code, discount_type, discount_value, min_order_amount, max_discount_cap, description, valid_until, is_first_booking
        FROM coupons
        WHERE is_active = TRUE
          AND (valid_until IS NULL OR valid_until >= NOW())
          AND (usage_limit IS NULL OR times_used < usage_limit)
        ORDER BY is_first_booking DESC, created_at DESC
        LIMIT 20
      `);

      return {
        success: true,
        coupons: res.rows.map(r => {
          const isReferralCode = r.code === 'REFERWAIVER50';
          const isFirstBookingCoupon = Boolean(r.is_first_booking);
          const isLocked = (isReferralCode && !isReferralEligible) || (isFirstBookingCoupon && !isFirstBookingUser);
          let lockedReason = null;
          if (isReferralCode && !isReferralEligible) {
            lockedReason = 'Requires friend referral invite or referring a friend to unlock';
          } else if (isFirstBookingCoupon && !isFirstBookingUser) {
            lockedReason = 'Exclusive offer for new customers on their first booking only';
          }

          return {
            id: r.id,
            code: r.code,
            discountType: r.discount_type,
            discountValue: parseFloat(r.discount_value),
            minOrderAmount: parseFloat(r.min_order_amount),
            maxDiscountCap: r.max_discount_cap ? parseFloat(r.max_discount_cap) : null,
            description: r.description,
            validUntil: r.valid_until,
            referralExclusive: isReferralCode,
            isFirstBooking: isFirstBookingCoupon,
            isLocked,
            lockedReason
          };
        })
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // 2. POST /coupons/validate & /coupons/apply - Validate a coupon code and return discount
  const handleValidateCoupon = async (req, reply) => {
    try {
      const { code, bookingAmount, orderAmount } = req.body || {};
      const evalAmount = parseFloat(orderAmount !== undefined ? orderAmount : (bookingAmount !== undefined ? bookingAmount : 99));

      if (!code || !code.trim()) {
        return reply.status(400).send({
          success: false,
          valid: false,
          discountAmount: 0,
          error: 'Please enter a coupon code'
        });
      }

      const cleanCode = code.trim().toUpperCase();
      const res = await query(`
        SELECT * FROM coupons
        WHERE UPPER(code) = $1
        LIMIT 1
      `, [cleanCode]);

      if (res.rows.length === 0) {
        // Check if customer entered a friend's referral code or phone number
        const refDigits = cleanCode.replace(/[^0-9]/g, '').slice(-10);
        const reqPhone = (req.body?.customerPhone || req.body?.phone || '').replace(/[\s\-\(\)\+]/g, '').slice(-10);
        const reqUserId = req.body?.customerId || req.body?.userId || null;

        try {
          const referrerCheck = await query(`
            SELECT id, full_name, phone, referral_code FROM users
            WHERE UPPER(referral_code) = $1
               OR ($2::text <> '' AND RIGHT(REGEXP_REPLACE(phone, '[^0-9]', '', 'g'), 10) = $2)
            LIMIT 1
          `, [cleanCode, refDigits]);

          if (referrerCheck.rows.length > 0) {
            const referrer = referrerCheck.rows[0];
            const referrerDigits = (referrer.phone || '').replace(/[^0-9]/g, '').slice(-10);

            if (reqPhone && referrerDigits === reqPhone) {
              return reply.status(400).send({
                success: false,
                valid: false,
                discountAmount: 0,
                error: 'You cannot use your own referral code.'
              });
            }

            if (reqUserId || reqPhone) {
              await query(`
                UPDATE users
                SET referred_by = COALESCE(referred_by, $1)
                WHERE ($2::text IS NOT NULL AND id::text = $2)
                   OR ($3::text <> '' AND RIGHT(REGEXP_REPLACE(phone, '[^0-9]', '', 'g'), 10) = $3)
              `, [referrer.referral_code || referrer.phone, reqUserId, reqPhone]);
            }

            const waiverDiscount = Math.min(50, evalAmount || 99);
            return {
              success: true,
              valid: true,
              code: 'REFERWAIVER50',
              discountAmount: waiverDiscount,
              message: 'Referral code verified! Flat ₹50 waiver applied to your booking.'
            };
          } else if (cleanCode.startsWith('SEVA') || cleanCode.startsWith('REF') || cleanCode.startsWith('TECH') || refDigits.length === 10) {
            return reply.status(400).send({
              success: false,
              valid: false,
              discountAmount: 0,
              error: `Wrong referral code "${cleanCode}". No member found with this referral code.`
            });
          }
        } catch (_) {}

        return reply.status(400).send({
          success: false,
          valid: false,
          discountAmount: 0,
          error: `Invalid coupon or referral code "${cleanCode}". Please verify and re-enter.`
        });
      }

      const coupon = res.rows[0];

      if (cleanCode === 'REFERWAIVER50') {
        const reqPhone = (req.body?.customerPhone || req.body?.phone || '').replace(/[\s\-\(\)\+]/g, '').slice(-10);
        const reqUserId = req.body?.customerId || req.body?.userId || null;

        let isEligible = false;
        if (reqPhone || reqUserId) {
          try {
            const uRes = await query(`
              SELECT id, referral_code, referred_by,
                (SELECT COUNT(*)::int FROM users u2 WHERE u2.referred_by = users.referral_code OR (u2.referred_by IS NOT NULL AND RIGHT(REGEXP_REPLACE(u2.referred_by, '[^0-9]', '', 'g'), 10) = RIGHT(REGEXP_REPLACE(users.phone, '[^0-9]', '', 'g'), 10))) as referral_count
              FROM users
              WHERE ($1::text IS NOT NULL AND id::text = $1)
                 OR ($2::text <> '' AND RIGHT(REGEXP_REPLACE(phone, '[^0-9]', '', 'g'), 10) = $2)
              LIMIT 1
            `, [reqUserId, reqPhone]);

            if (uRes.rows.length > 0) {
              const u = uRes.rows[0];
              let validReferredBy = false;
              if (u.referred_by) {
                const refDigits = String(u.referred_by).replace(/[^0-9]/g, '').slice(-10);
                const refCheck = await query(`
                  SELECT id FROM users
                  WHERE UPPER(referral_code) = $1
                     OR ($2::text <> '' AND RIGHT(REGEXP_REPLACE(phone, '[^0-9]', '', 'g'), 10) = $2)
                  LIMIT 1
                `, [String(u.referred_by).toUpperCase(), refDigits]);
                validReferredBy = refCheck.rows.length > 0;
              }
              isEligible = Boolean(validReferredBy || parseInt(u.referral_count, 10) > 0);
            }
          } catch (_) {}
        }

        if (!isEligible) {
          return reply.status(400).send({
            success: false,
            valid: false,
            discountAmount: 0,
            error: 'REFERWAIVER50 is a referral-exclusive waiver. It activates only when you are referred by a friend or refer a friend to Shazu One.'
          });
        }
      }

      if (!coupon.is_active) {
        return {
          success: false,
          valid: false,
          discountAmount: 0,
          error: `Coupon "${cleanCode}" is no longer active.`
        };
      }

      if (coupon.is_first_booking) {
        const reqPhone = String(req.body?.customerPhone || req.body?.phone || req.user?.phone || '').replace(/[\s\-\(\)\+]/g, '').slice(-10);
        const reqUserId = req.body?.customerId || req.body?.userId || req.user?.id || null;
        if (!reqPhone && !reqUserId) {
          return reply.status(400).send({
            success: false,
            valid: false,
            discountAmount: 0,
            error: `Please sign in with your mobile number to use first-booking coupon "${cleanCode}".`
          });
        }
        try {
          const bRes = await query(`
            SELECT COUNT(*)::int as count FROM bookings
            WHERE status != 'cancelled'
              AND (
                ($1::text IS NOT NULL AND customer_id = $1)
                OR ($2::text <> '' AND RIGHT(REGEXP_REPLACE(customer_phone, '[^0-9]', '', 'g'), 10) = $2)
              )
          `, [reqUserId ? String(reqUserId) : null, reqPhone]);
          if (bRes.rows.length > 0 && parseInt(bRes.rows[0].count, 10) > 0) {
            return reply.status(400).send({
              success: false,
              valid: false,
              discountAmount: 0,
              error: `Coupon "${cleanCode}" is only applicable for new customers on their first booking.`
            });
          }
        } catch (firstCheckErr) {
          fastify.log.warn('First booking check error: ' + firstCheckErr.message);
          return reply.status(500).send({
            success: false,
            valid: false,
            discountAmount: 0,
            error: 'Unable to verify first-booking eligibility right now.'
          });
        }
      }

      if (coupon.valid_until && new Date(coupon.valid_until) < new Date()) {
        return {
          success: false,
          valid: false,
          discountAmount: 0,
          error: `Coupon "${cleanCode}" has expired.`
        };
      }

      if (coupon.usage_limit && coupon.times_used >= coupon.usage_limit) {
        return {
          success: false,
          valid: false,
          discountAmount: 0,
          error: `Coupon "${cleanCode}" usage limit has been reached.`
        };
      }

      const calc = computeDiscount(coupon, evalAmount);
      if (!calc.valid) {
        return {
          success: false,
          valid: false,
          discountAmount: 0,
          error: calc.message
        };
      }

      return {
        success: true,
        valid: true,
        code: coupon.code,
        discountType: coupon.discount_type,
        discountValue: parseFloat(coupon.discount_value),
        discountAmount: calc.discount,
        description: coupon.description,
        isFirstBooking: Boolean(coupon.is_first_booking),
        message: calc.message
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, valid: false, discountAmount: 0, error: err.message });
    }
  };

  fastify.post('/coupons/validate', handleValidateCoupon);
  fastify.post('/coupons/apply', handleValidateCoupon);

  // 3. GET /admin/coupons - Admin List All Coupons
  fastify.get('/admin/coupons', async (req, reply) => {
    try {
      const res = await query(`
        SELECT * FROM coupons
        ORDER BY created_at DESC
      `);

      return {
        success: true,
        count: res.rows.length,
        coupons: res.rows.map(r => ({
          id: r.id,
          code: r.code,
          discountType: r.discount_type,
          discountValue: parseFloat(r.discount_value),
          minOrderAmount: parseFloat(r.min_order_amount),
          maxDiscountCap: r.max_discount_cap ? parseFloat(r.max_discount_cap) : null,
          description: r.description,
          isActive: Boolean(r.is_active),
          isFirstBooking: Boolean(r.is_first_booking),
          usageLimit: r.usage_limit,
          timesUsed: parseInt(r.times_used || 0, 10),
          validFrom: r.valid_from,
          validUntil: r.valid_until,
          createdAt: r.created_at,
          updatedAt: r.updated_at
        }))
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // 4. POST /admin/coupons - Admin Create Coupon
  fastify.post('/admin/coupons', async (req, reply) => {
    try {
      const {
        code,
        discountType = 'flat',
        discountValue,
        minOrderAmount = 0,
        maxDiscountCap = null,
        description = '',
        isActive = true,
        isFirstBooking = false,
        validUntil = null,
        usageLimit = null
      } = req.body || {};

      if (!code || !code.trim()) {
        return reply.status(400).send({ success: false, error: 'Coupon code is required' });
      }

      const val = parseFloat(discountValue);
      if (isNaN(val) || val <= 0) {
        return reply.status(400).send({ success: false, error: 'Valid discount value is required' });
      }

      const cleanCode = code.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');

      // Check if duplicate code
      const dupCheck = await query(`SELECT id FROM coupons WHERE UPPER(code) = $1`, [cleanCode]);
      if (dupCheck.rows.length > 0) {
        return reply.status(400).send({ success: false, error: `Coupon code "${cleanCode}" already exists` });
      }

      const insertRes = await query(`
        INSERT INTO coupons (
          code, discount_type, discount_value, min_order_amount,
          max_discount_cap, description, is_active, is_first_booking, valid_until, usage_limit
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
        RETURNING *;
      `, [
        cleanCode,
        discountType === 'percent' ? 'percent' : 'flat',
        val,
        parseFloat(minOrderAmount) || 0,
        maxDiscountCap ? parseFloat(maxDiscountCap) : null,
        description.trim(),
        Boolean(isActive),
        Boolean(isFirstBooking),
        validUntil ? new Date(validUntil) : null,
        usageLimit ? parseInt(usageLimit, 10) : null
      ]);

      // Audit log
      try {
        await query(`
          INSERT INTO audit_logs (booking_id, event_type, actor_id, actor_type, metadata)
          VALUES ('COUPON-NEW', 'COUPON_CREATED', 'admin_salem_central', 'admin', $1)
        `, [JSON.stringify({ code: cleanCode, discountType, discountValue: val, isFirstBooking: Boolean(isFirstBooking), timestamp: new Date().toISOString() })]);
      } catch (auditErr) {}

      return {
        success: true,
        message: `Coupon "${cleanCode}" created successfully`,
        coupon: {
          ...insertRes.rows[0],
          isFirstBooking: Boolean(insertRes.rows[0].is_first_booking)
        }
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // 5. PUT /admin/coupons/:id - Admin Edit / Toggle Coupon
  fastify.put('/admin/coupons/:id', async (req, reply) => {
    try {
      const { id } = req.params;
      const {
        code,
        discountType,
        discountValue,
        minOrderAmount,
        maxDiscountCap,
        description,
        isActive,
        isFirstBooking,
        validUntil,
        usageLimit
      } = req.body || {};

      const existingRes = await query(`SELECT * FROM coupons WHERE id = $1`, [id]);
      if (existingRes.rows.length === 0) {
        return reply.status(404).send({ success: false, error: 'Coupon not found' });
      }

      const cur = existingRes.rows[0];
      const newCode = code ? code.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '') : cur.code;
      const newType = discountType !== undefined ? discountType : cur.discount_type;
      const newVal = discountValue !== undefined ? parseFloat(discountValue) : parseFloat(cur.discount_value);
      const newMin = minOrderAmount !== undefined ? parseFloat(minOrderAmount) : parseFloat(cur.min_order_amount);
      const newCap = maxDiscountCap !== undefined ? (maxDiscountCap ? parseFloat(maxDiscountCap) : null) : cur.max_discount_cap;
      const newDesc = description !== undefined ? description : cur.description;
      const newActive = isActive !== undefined ? Boolean(isActive) : cur.is_active;
      const newFirstBooking = isFirstBooking !== undefined ? Boolean(isFirstBooking) : Boolean(cur.is_first_booking);
      const newExpiry = validUntil !== undefined ? (validUntil ? new Date(validUntil) : null) : cur.valid_until;
      const newLimit = usageLimit !== undefined ? (usageLimit ? parseInt(usageLimit, 10) : null) : cur.usage_limit;

      const updateRes = await query(`
        UPDATE coupons
        SET code = $1, discount_type = $2, discount_value = $3, min_order_amount = $4,
            max_discount_cap = $5, description = $6, is_active = $7, is_first_booking = $8,
            valid_until = $9, usage_limit = $10, updated_at = CURRENT_TIMESTAMP
        WHERE id = $11
        RETURNING *;
      `, [newCode, newType, newVal, newMin, newCap, newDesc, newActive, newFirstBooking, newExpiry, newLimit, id]);

      return {
        success: true,
        message: `Coupon "${newCode}" updated successfully`,
        coupon: {
          ...updateRes.rows[0],
          isFirstBooking: Boolean(updateRes.rows[0].is_first_booking)
        }
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // 6. DELETE /admin/coupons/:id - Admin Delete Coupon
  fastify.delete('/admin/coupons/:id', async (req, reply) => {
    try {
      const { id } = req.params;
      const res = await query(`DELETE FROM coupons WHERE id = $1 RETURNING code;`, [id]);
      if (res.rows.length === 0) {
        return reply.status(404).send({ success: false, error: 'Coupon not found' });
      }

      return {
        success: true,
        message: `Coupon "${res.rows[0].code}" deleted successfully`
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });
}

module.exports = couponsRoutes;
