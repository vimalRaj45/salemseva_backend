const { query } = require('../db/db');
const crypto = require('crypto');
const whatsAppGateway = require('../services/whatsapp.service');
const firebaseAuthService = require('../services/firebase-auth.service');
const {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse
} = require('@simplewebauthn/server');

// Password hashing lives in one place so every route module agrees on the format.
// See services/password.service.js.
const {
  hashPassword,
  verifyPassword,
  needsRehash,
  constantTimeEqual
} = require('../services/password.service');
const emailService = require('../services/email.service');
const {
  resolveTechnicianReferrer,
  resolveCustomerReferrer
} = require('../services/referral.service');
const legalService = require('../services/legalAgreement.service');
const jwtService = require('../services/jwt.service');

const TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const DEFAULT_TURNSTILE_HOSTNAMES = new Set([
  'shazuone.com',
  'www.shazuone.com',
  'shazuone.in',
  'www.shazuone.in',
  'localhost',
  '127.0.0.1'
]);

function getAllowedTurnstileHostnames() {
  const custom = (process.env.TURNSTILE_ALLOWED_HOSTNAMES || '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  return custom.length > 0 ? new Set(custom) : DEFAULT_TURNSTILE_HOSTNAMES;
}

async function verifyTurnstileToken(req, { expectedAction } = {}) {
  const token = String(req.body?.['cf-turnstile-response'] || req.body?.turnstileToken || '').trim();
  const clientPlatform = String(req.headers['x-shazuone-platform'] || req.body?.clientPlatform || '').toLowerCase();
  if (clientPlatform === 'android-app' && token === 'native-app') {
    return { ok: true, skippedForNativeApp: true };
  }

  const secret = (process.env.TURNSTILE_SECRET || process.env.CLOUDFLARE_TURNSTILE_SECRET || '').trim();
  if (!secret) {
    if (process.env.NODE_ENV !== 'production') {
      return { ok: true, skippedInDevWithoutSecret: true };
    }
    return { ok: false, status: 503, error: 'Turnstile verification secret is not configured on server.' };
  }

  if (!token) {
    return { ok: false, status: 400, error: 'Please complete the security verification check.' };
  }

  try {
    const body = new URLSearchParams({
      secret,
      response: token
    });
    if (req.ip) {
      body.set('remoteip', req.ip);
    }

    const res = await fetch(TURNSTILE_VERIFY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString()
    });
    const data = await res.json();

    if (!data?.success) {
      return {
        ok: false,
        status: 403,
        error: 'Security verification failed or expired. Please retry.',
        codes: data?.['error-codes'] || []
      };
    }

    if (expectedAction && data.action && data.action !== expectedAction) {
      return { ok: false, status: 403, error: 'Security verification action mismatch.' };
    }

    const allowedHosts = getAllowedTurnstileHostnames();
    if (data.hostname && !allowedHosts.has(String(data.hostname).toLowerCase())) {
      return { ok: false, status: 403, error: 'Security verification hostname not allowed.' };
    }

    return { ok: true, data };
  } catch (err) {
    return { ok: false, status: 502, error: 'Unable to reach security verification service. Please retry.' };
  }
}

// In-memory challenge store for WebAuthn/Passkey registration and authentication
// Key: 'reg_<phone>' or 'auth_<phone>' -> { challenge: string, createdAt: number }
const passkeyChallenges = new Map();

// In-memory verification tokens store for password reset / first-time password setup
// Key: token -> { phone: string, verifiedAt: number, role: string }
const verificationTokens = new Map();

// In-memory store for Admin Email OTPs and active Admin sessions
// Key: email -> { otpHash: string, expiresAt: number, attempts: number, requestedAt: number }
const adminOtpStore = new Map();
// Key: token -> { email: string, adminId: string, role: string, createdAt: number, expiresAt: number }
const adminSessionStore = new Map();

// Helper to sanitize and obtain expected origins for WebAuthn verification
function getAllowedOrigins(req) {
  const detected = req.headers.origin || req.headers.referer;
  const origins = new Set([
    'http://localhost:3000',
    'http://127.0.0.1:3000',
    'http://localhost:8080',
    'http://127.0.0.1:8080',
    'capacitor://localhost',
    'http://localhost',
    'https://localhost'
  ]);
  if (detected) {
    try {
      const u = new URL(detected);
      origins.add(`${u.protocol}//${u.host}`);
    } catch (e) {}
  }
  return Array.from(origins);
}

function getExpectedRPID(req) {
  const origin = req.headers.origin || req.headers.referer;
  if (origin) {
    try {
      const u = new URL(origin);
      if (u.hostname) return u.hostname;
    } catch (e) {}
  }
  const hostHeader = req.headers.host;
  if (hostHeader) {
    return hostHeader.split(':')[0];
  }
  return 'localhost';
}

function formatTechnicianUser(t, cleanPhone) {
  const tradeNames = {
    ac: 'AC Repair & Cooling Expert',
    electrician: 'Electrician & Wiring Specialist',
    plumber: 'Plumbing & Drainage Specialist',
    cleaning: 'Home & Bathroom Cleaning Pro'
  };
  return {
    id: t.id,
    role: 'technician',
    name: t.full_name || t.name || 'Certified Partner',
    phone: t.phone || `+91 ${cleanPhone}`,
    email: t.email || `${(t.full_name || 'tech').toLowerCase().replace(/[^a-z]/g, '')}@shazuone.in`,
    trade: t.primary_trade || t.trade || 'ac',
    tradeName: tradeNames[t.primary_trade || t.trade] || 'Home Services Specialist',
    upiId: t.upi_vpa,
    upi_vpa: t.upi_vpa,
    aadhaarCardUrl: t.aadhaar_card_url,
    aadhaarNumber: t.aadhaar_number,
    isKycVerified: Boolean(t.is_kyc_verified),
    is_kyc_verified: Boolean(t.is_kyc_verified),
    status: t.is_kyc_verified ? 'Verified' : 'Pending Verification',
    isOnline: Boolean(t.is_online),
    ratingAvg: t.rating_avg != null ? parseFloat(t.rating_avg) : 0.0,
    jobsCompleted: t.jobs_completed_count != null ? parseInt(t.jobs_completed_count, 10) : 0,
    todayEarnings: 0,
    today_earnings: 0,
    serviceArea: (t.assigned_localities && t.assigned_localities[0]) ? `${t.assigned_localities[0]}, Salem` : 'Fairlands, Salem',
    assignedLocalities: t.assigned_localities || ['Fairlands'],
    secondaryTrades: Array.isArray(t.secondary_trades) ? t.secondary_trades : [],
    secondary_trades: Array.isArray(t.secondary_trades) ? t.secondary_trades : [],
    dailyJobCapacity: Math.min(4, Math.max(1, parseInt(t.daily_job_capacity, 10) || 4)),
    daily_job_capacity: Math.min(4, Math.max(1, parseInt(t.daily_job_capacity, 10) || 4)),
    referralCode: t.referral_code || ('TECH' + (cleanPhone || String(t.phone || '').replace(/\D/g, '').slice(-4) || '9999')),
    referredByTechId: t.referred_by_tech_id || null,
    isReferred: Boolean(t.referred_by_tech_id)
  };
}

function formatCustomerUser(u, cleanPhone, referralCount = 0) {
  const refCode = u.referral_code || ('SEVA' + (cleanPhone || '9999').slice(-4).toUpperCase());
  return {
    id: u.id,
    role: u.role || 'customer',
    name: u.full_name || 'Salem Customer',
    phone: u.phone || (cleanPhone ? `+91 ${cleanPhone}` : ''),
    email: u.email || `${(u.full_name || 'user').toLowerCase().replace(/[^a-z]/g, '')}@shazuone.in`,
    locality: u.locality || 'Fairlands, Salem',
    address: u.default_address || 'Fairlands, Salem - 636016',
    walletBalance: parseFloat(u.wallet_balance || 0),
    referralCode: refCode,
    referredBy: u.referred_by || null,
    isReferred: Boolean(u.referred_by),
    referralsCount: parseInt(referralCount, 10) || 0
  };
}

async function authRoutes(fastify, options) {
  // Ensure technician referral columns exist before registration or verification queries run
  try {
    await query(`
      ALTER TABLE technicians ADD COLUMN IF NOT EXISTS referred_by_tech_id UUID;
      ALTER TABLE technicians ADD COLUMN IF NOT EXISTS referral_code VARCHAR(50);
      ALTER TABLE technicians ADD COLUMN IF NOT EXISTS referral_incentive_paid BOOLEAN DEFAULT FALSE;
    `);
  } catch (mErr) {
    fastify.log.warn('Auth routes technician referral migration note: ' + mErr.message);
  }

  // 1. Production Credentials-Based Login Endpoint (Username / Phone / Email + Password)
  fastify.post('/auth/login', async (req, reply) => {
    try {
      const turnstile = await verifyTurnstileToken(req, { expectedAction: 'login' });
      if (!turnstile.ok) {
        return reply.status(turnstile.status).send({ success: false, error: turnstile.error });
      }

      const { 
        identifier = '', 
        phone = '', 
        username = '', 
        email = '', 
        password = '', 
        role: requestedRole = '' 
      } = req.body || {};

      const rawInput = (identifier || phone || username || email || '').trim();
      const cleanPhone = rawInput.replace(/[\s\-\(\)\+]/g, '').slice(-10);

      if (!rawInput && !cleanPhone) {
        return reply.status(400).send({ 
          success: false, 
          error: 'Please enter your mobile number, username, or email' 
        });
      }

      // Role-aware lookup: if customer portal, check customer account first; if partner portal, check technician account first
      let userRecord = null;
      let userRole = requestedRole === 'technician' || requestedRole === 'partner' ? 'technician' : 'customer';

      const checkTechnician = async () => {
        const techRes = await query(`
          SELECT * FROM technicians 
          WHERE (
            $1::text <> '' AND RIGHT(REGEXP_REPLACE(phone, '[^0-9]', '', 'g'), 10) = $1
          )
          OR (LOWER(email) = LOWER($2) AND $2::text <> '')
          OR (LOWER(full_name) = LOWER($2) AND $2::text <> '')
          LIMIT 1
        `, [cleanPhone || '', rawInput.toLowerCase()]);

        if (techRes.rows.length > 0) {
          const t = techRes.rows[0];
        
          if (!t.password_hash) {
            // An account without a password used to accept any input and adopt it as the
            // password, which let anyone claim the account by knowing the phone number.
            return { error: 'This partner account has no password yet. Sign in with WhatsApp OTP and set a password first.', status: 403 };
          }
          if (!verifyPassword(password, t.password_hash)) {
            return { error: 'Incorrect password for this technician account. Please verify and retry.', status: 401 };
          }
          if (needsRehash(t.password_hash)) {
            await query(`UPDATE technicians SET password_hash = $1 WHERE id = $2`, [hashPassword(password), t.id]);
          }

          if (t.is_blocked) {
            return { error: `Your partner account has been suspended by Shazu One Central Operations. Reason: ${t.block_reason || 'Administrative compliance review'}`, status: 403 };
          }

          const tradeNames = {
            ac: 'AC Repair & Cooling Expert',
            electrician: 'Electrician & Wiring Specialist',
            plumber: 'Plumbing & Drainage Specialist',
            cleaning: 'Home & Bathroom Cleaning Pro'
          };

          return {
            user: formatTechnicianUser(t, cleanPhone),
            role: 'technician'
          };
        }
        return null;
      };

      const checkCustomer = async () => {
        const custRes = await query(`
          SELECT * FROM users 
          WHERE (
            $1::text <> '' AND RIGHT(REGEXP_REPLACE(phone, '[^0-9]', '', 'g'), 10) = $1
          )
          OR (LOWER(email) = LOWER($2) AND $2::text <> '')
          OR (LOWER(full_name) = LOWER($2) AND $2::text <> '')
          LIMIT 1
        `, [cleanPhone || '', rawInput.toLowerCase()]);

        if (custRes.rows.length > 0) {
          const u = custRes.rows[0];

          if (!u.password_hash) {
            // Never adopt an arbitrary password for an existing account: that is account takeover.
            return { error: 'This account has no password yet. Sign in with WhatsApp OTP and set a password first.', status: 403 };
          }
          if (!verifyPassword(password, u.password_hash)) {
            return { error: 'Incorrect password. Please verify and retry.', status: 401 };
          }
          if (needsRehash(u.password_hash)) {
            await query(`UPDATE users SET password_hash = $1 WHERE id = $2`, [hashPassword(password), u.id]);
          }

          if (u.is_blocked) {
            return { error: `Your account has been suspended by Shazu One Central Operations. Reason: ${u.block_reason || 'Administrative review'}`, status: 403 };
          }

          let refCount = 0;
          try {
            const refCountRes = await query(`
              SELECT COUNT(*)::int as count FROM users 
              WHERE referred_by = $1 OR (referred_by IS NOT NULL AND RIGHT(REGEXP_REPLACE(referred_by, '[^0-9]', '', 'g'), 10) = $2)
            `, [u.referral_code || '', cleanPhone || '']);
            refCount = refCountRes.rows[0]?.count || 0;
          } catch (_) {}

          return {
            user: formatCustomerUser(u, cleanPhone, refCount),
            role: u.role || 'customer'
          };
        }
        return null;
      };

      // Execute role-prioritized check
      if (requestedRole === 'customer') {
        const custResult = await checkCustomer();
        if (custResult?.error) return reply.status(custResult.status).send({ success: false, error: custResult.error });
        if (custResult?.user) {
          userRecord = custResult.user;
          userRole = custResult.role;
        } else {
          const techResult = await checkTechnician();
          if (techResult?.error) return reply.status(techResult.status).send({ success: false, error: techResult.error });
          if (techResult?.user) {
            userRecord = techResult.user;
            userRole = techResult.role;
          }
        }
      } else {
        // Default or technician requested: check technician first
        const techResult = await checkTechnician();
        if (techResult?.error) return reply.status(techResult.status).send({ success: false, error: techResult.error });
        if (techResult?.user) {
          userRecord = techResult.user;
          userRole = techResult.role;
        } else {
          const custResult = await checkCustomer();
          if (custResult?.error) return reply.status(custResult.status).send({ success: false, error: custResult.error });
          if (custResult?.user) {
            userRecord = custResult.user;
            userRole = custResult.role;
          }
        }
      }

      // Dedicated Shazu One Central Ops Admin authentication
      if (!userRecord) {
        const adminIdentities = String(process.env.ADMIN_PHONE || '9842099999').replace(/\D/g, '').slice(-10);
        if (cleanPhone === adminIdentities || rawInput.toLowerCase() === 'admin' || rawInput.toLowerCase() === 'ops.admin@shazuone.in') {
          // Credentials come from the environment only. The old hardcoded default meant
          // anyone holding the source could sign in as admin.
          if (!process.env.ADMIN_PASSWORD) {
            return reply.status(503).send({
              success: false,
              error: 'Admin sign-in is not configured on this server (ADMIN_PASSWORD is missing).'
            });
          }
          if (!password || !constantTimeEqual(password, process.env.ADMIN_PASSWORD)) {
            return reply.status(401).send({ success: false, error: 'Incorrect admin credentials' });
          }
          userRole = 'admin';
          userRecord = {
            id: 'adm-ops-001',
            role: 'admin',
            name: 'Shazu One Central Ops Admin',
            phone: '+91 98420 99999',
            email: 'ops.admin@shazuone.in',
            locality: 'Central HQ, Salem',
            isVerified: true
          };
        }
      }

      // Reject non-existent accounts: Never auto-login unregistered users
      if (!userRecord) {
        return reply.status(401).send({
          success: false,
          error: 'Account not found with these credentials. Please register first or check your mobile number / password.'
        });
      }

      let legalCompliance = null;
      if (userRecord.phone && userRole !== 'admin') {
        let legalCheck = await legalService.hasAcceptedActiveDocument({
          phone: userRecord.phone,
          role: userRole
        });
        if (!legalCheck.accepted) {
          const ipAddress = (req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '127.0.0.1').split(',')[0].trim();
          const userAgent = req.headers['user-agent'] || 'Authentication Session Sign-In';
          const docType = userRole === 'technician' ? 'technician_partner_agreement' : 'customer_terms';
          const docVersion = legalService.ACTIVE_VERSIONS[docType];
          try {
            await legalService.recordAcceptance({
              userPhone: userRecord.phone,
              userRole,
              documentType: docType,
              documentVersion: docVersion,
              ipAddress,
              userAgent,
              consentArtifacts: { session: 'auth_login_verified' }
            });
            legalCheck = { accepted: true, documentType: docType, activeVersion: docVersion };
          } catch (_) {}
        }
        legalCompliance = {
          accepted: legalCheck.accepted,
          documentType: legalCheck.documentType,
          version: legalCheck.version || legalCheck.activeVersion,
          requiredVersion: legalCheck.requiredVersion || legalCheck.activeVersion,
          redirectUrl: null
        };
      }

      const token = jwtService.signToken({
        id: userRecord.id,
        role: userRole,
        phone: userRecord.phone,
        name: userRecord.name,
        locality: userRecord.locality
      });

      return {
        success: true,
        token,
        user: userRecord,
        legalCompliance,
        message: 'Login successful'
      };
    } catch (e) {
      fastify.log.error(e);
      return reply.status(500).send({ success: false, error: e.message });
    }
  });

  // 2. Production Account Registration Endpoint
  fastify.post('/auth/register', async (req, reply) => {
    try {
      const turnstile = await verifyTurnstileToken(req, { expectedAction: 'register' });
      if (!turnstile.ok) {
        return reply.status(turnstile.status).send({ success: false, error: turnstile.error });
      }

      const {
        name = '',
        phone = '',
        email = '',
        password = '',
        role = 'customer',
        trade = 'ac',
        secondaryTrades = [],
        secondary_trades = [],
        locality = 'Fairlands, Salem',
        address = '',
        aadhaar = '',
        aadhaarCardUrl = '',
        upiId = '',
        experienceYears = 0,
        assignedLocalities,
        referralCode = '',
        dailyJobCapacity = 4,
        acceptedLegalAgreement = false,
        legalAgreementVersion = '1.0.0'
      } = req.body || {};

      const cleanPhone = (phone || '').replace(/[\s\-\(\)\+]/g, '').slice(-10);
      if (!cleanPhone || cleanPhone.length !== 10) {
        return reply.status(400).send({ success: false, error: 'Valid 10-digit mobile number is required' });
      }

      if (!password || password.trim().length < 6) {
        return reply.status(400).send({ 
          success: false, 
          error: 'Password is required and must be at least 6 characters' 
        });
      }

      // Allow same mobile number for 1 customer account AND 1 partner/technician account
      // Enforce: at most ONCE as customer, at most ONCE as technician
      const isTechRole = (role === 'technician' || role === 'partner');

      if (isTechRole) {
        // Check if already registered as technician
        const techCheck = await query(`
          SELECT phone FROM technicians 
          WHERE RIGHT(REGEXP_REPLACE(phone, '[^0-9]', '', 'g'), 10) = $1
          LIMIT 1
        `, [cleanPhone]);

        if (techCheck.rows.length > 0) {
          return reply.status(409).send({
            success: false,
            error: `Mobile number +91 ${cleanPhone} is already registered as a Partner/Technician. Each mobile number can only have one partner account. Please sign in instead.`
          });
        }

        if (email && email.trim()) {
          const emailCheck = await query(`
            SELECT email FROM technicians WHERE LOWER(email) = LOWER($1) LIMIT 1
          `, [email.trim()]);
          if (emailCheck.rows.length > 0) {
            return reply.status(409).send({
              success: false,
              error: `Email address ${email.trim()} is already registered with another partner account. Please use a different email or sign in.`
            });
          }
        }
      } else {
        // Customer registration: check if already registered as customer
        const custCheck = await query(`
          SELECT phone FROM users 
          WHERE role = 'customer' AND RIGHT(REGEXP_REPLACE(phone, '[^0-9]', '', 'g'), 10) = $1
          LIMIT 1
        `, [cleanPhone]);

        if (custCheck.rows.length > 0) {
          return reply.status(409).send({
            success: false,
            error: `Mobile number +91 ${cleanPhone} is already registered as a Customer. Each mobile number can only have one customer account. Please sign in instead.`
          });
        }

        if (email && email.trim()) {
          const emailCheck = await query(`
            SELECT email FROM users WHERE role = 'customer' AND LOWER(email) = LOWER($1) LIMIT 1
          `, [email.trim()]);
          if (emailCheck.rows.length > 0) {
            return reply.status(409).send({
              success: false,
              error: `Email address ${email.trim()} is already registered with another customer account. Please use a different email or sign in.`
            });
          }
        }
      }

      const pwdHash = hashPassword(password);
      const formattedPhone = `+91 ${cleanPhone}`;
      let createdUser = null;

      // A partner's Aadhaar scan is uploaded before registration and its URL is carried in.
      // Only our own storage URL shapes are accepted, so a client cannot plant an arbitrary
      // address that the admin panel would later render as the identity document.
      const rawAadhaarDocUrl = String(aadhaarCardUrl || '').trim();
      const safeAadhaarDocUrl = /^(\/api\/v1\/storage\/view\?key=|https:\/\/)/.test(rawAadhaarDocUrl)
        ? rawAadhaarDocUrl
        : null;

      if (role === 'technician' || role === 'partner') {
        const tradeNames = {
          ac: 'AC Repair & Cooling Expert',
          electrician: 'Electrician & Wiring Specialist',
          plumber: 'Plumbing & Drainage Specialist',
          cleaning: 'Home & Bathroom Cleaning Pro'
        };

        const rawSecondary = Array.isArray(secondaryTrades) && secondaryTrades.length > 0
          ? secondaryTrades
          : (Array.isArray(secondary_trades) ? secondary_trades : []);
        const sanitizedSecondary = rawSecondary.filter(t => t && t !== trade);

        let referringTechId = null;
        let referringTechCode = null;
        if (referralCode && String(referralCode).trim()) {
          try {
            const refLookup = await resolveTechnicianReferrer(query, referralCode, cleanPhone);
            if (!refLookup.ok) {
              return reply.status(refLookup.status === 404 ? 400 : refLookup.status).send({
                success: false,
                error: refLookup.error
              });
            }
            referringTechId = refLookup.referrer.id;
            referringTechCode = refLookup.referralCode;
          } catch (dbErr) {
            fastify.log.error(dbErr);
            return reply.status(500).send({
              success: false,
              error: 'Could not verify partner referral code. Please try again.'
            });
          }
        }
        const myTechRefCode = 'TECH-' + cleanPhone.slice(-4);

        createdUser = {
          id: `tech-${Date.now()}`,
          role: 'technician',
          name: name || 'Salem Technician Partner',
          phone: formattedPhone,
          email: email || `${(name || 'tech').toLowerCase().replace(/[^a-z]/g, '')}@shazuone.in`,
          trade: trade || 'ac',
          tradeName: tradeNames[trade] || 'Home Services Specialist',
          secondaryTrades: sanitizedSecondary,
          secondary_trades: sanitizedSecondary,
          isKycVerified: false,
          isOnline: false,
          ratingAvg: 0.0,
          jobsCompleted: 0,
          todayEarnings: 0,
          aadhaarNumber: aadhaar || 'Pending Upload',
          aadhaarCardUrl: safeAadhaarDocUrl,
          upiId: (upiId || '').trim() || null,
          serviceArea: locality,
          assignedLocalities: [locality.split(',')[0].trim()],
          referralCode: myTechRefCode,
          referredByTechId: referringTechId,
          referralCodeUsed: referringTechCode,
          isReferred: Boolean(referringTechId)
        };

        // Insert into DB without overwriting existing data
        try {
          const cleanAadhaar = String(aadhaar || '').replace(/\D/g, '').slice(0, 12) || null;
          const localities = (Array.isArray(assignedLocalities) && assignedLocalities.length > 0)
            ? assignedLocalities
            : createdUser.assignedLocalities;
          const clampedDailyCapacity = Math.min(4, Math.max(1, parseInt(dailyJobCapacity, 10) || 4));
          const insertTechRes = await query(`
            INSERT INTO technicians (
              full_name, phone, email, primary_trade, secondary_trades,
              is_kyc_verified, is_online, assigned_localities, password_hash,
              aadhaar_number, aadhaar_card_url, aadhaar_uploaded_at, upi_vpa,
              years_experience, rating_avg, rating_count, jobs_completed_count,
              daily_job_capacity, referred_by_tech_id, referral_code
            )
            VALUES (
              $1, $2, $3, $4, $5::text[],
              FALSE, FALSE, $6::text[], $7,
              $8, $9::text, CASE WHEN $9::text IS NOT NULL THEN NOW() ELSE NULL END, $10,
              $11, 0.00, 0, 0,
              $12, $13, $14
            )
            RETURNING id
          `, [
            createdUser.name, createdUser.phone, createdUser.email, createdUser.trade,
            sanitizedSecondary,
            localities, pwdHash, cleanAadhaar, safeAadhaarDocUrl,
            (upiId || '').trim() || null,
            parseInt(experienceYears, 10) || 0,
            clampedDailyCapacity,
            referringTechId,
            myTechRefCode
          ]);
          
          if (insertTechRes.rows[0]?.id) {
            createdUser.id = insertTechRes.rows[0].id;
          }
          createdUser.assignedLocalities = localities;
          createdUser.dailyJobCapacity = clampedDailyCapacity;

          await query(`
            INSERT INTO users (full_name, phone, email, role, locality, password_hash)
            VALUES ($1, $2, $3, 'technician', $4, $5)
            ON CONFLICT (phone) DO NOTHING
          `, [createdUser.name, createdUser.phone, createdUser.email, createdUser.serviceArea, pwdHash]);
        } catch (dbErr) {
          fastify.log.warn('Could not insert tech to DB:', dbErr.message);
        }
      } else {
        let referredBy = null;
        if (referralCode && String(referralCode).trim()) {
          try {
            const refLookup = await resolveCustomerReferrer(query, referralCode, cleanPhone);
            if (!refLookup.ok) {
              return reply.status(refLookup.status === 404 ? 400 : refLookup.status).send({
                success: false,
                error: refLookup.error
              });
            }
            referredBy = refLookup.referralCode;
          } catch (dbErr) {
            fastify.log.error(dbErr);
            return reply.status(500).send({
              success: false,
              error: 'Could not verify referral code. Please try again.'
            });
          }
        }
        const userRefCode = 'SEVA' + cleanPhone.slice(-4) + Math.random().toString(36).substring(2, 5).toUpperCase();

        createdUser = {
          id: `cust-${Date.now()}`,
          role: 'customer',
          name: name || 'Salem Customer',
          phone: formattedPhone,
          email: email || `${(name || 'customer').toLowerCase().replace(/[^a-z]/g, '')}@shazuone.in`,
          locality: locality || 'Fairlands, Salem',
          address: address || `${locality}, Salem - 636016`,
          walletBalance: 0,
          firstTimeUser: true,
          referralCode: userRefCode,
          referredBy: referredBy,
          isReferred: Boolean(referredBy),
          referralsCount: 0
        };

        // Insert into DB
        try {
          const insertCustRes = await query(`
            INSERT INTO users (full_name, phone, email, role, locality, default_address, wallet_balance, password_hash, referral_code, referred_by)
            VALUES ($1, $2, $3, 'customer', $4, $5, 0.00, $6, $7, $8)
            RETURNING id
          `, [createdUser.name, createdUser.phone, createdUser.email, createdUser.locality, createdUser.address, pwdHash, userRefCode, referredBy]);

          if (insertCustRes.rows[0]?.id) {
            createdUser.id = insertCustRes.rows[0].id;
          }
        } catch (dbErr) {
          fastify.log.warn('Could not insert user to DB: ' + dbErr.message);
        }
      }

      // Record mandatory legal acceptance under Indian IT Act 2000
      let legalCompliance = { isCompliant: false, activeVersion: null };
      const docType = isTechRole ? 'technician_partner_agreement' : 'customer_terms';
      const docVersion = legalAgreementVersion || (isTechRole ? legalService.ACTIVE_VERSIONS.technician_partner_agreement : legalService.ACTIVE_VERSIONS.customer_terms);
      const ipAddress = (req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '127.0.0.1').split(',')[0].trim();
      const userAgent = req.headers['user-agent'] || 'Registration Sign-Up Flow';

      try {
        const rec = await legalService.recordAcceptance({
          userPhone: cleanPhone,
          userRole: isTechRole ? 'technician' : 'customer',
          documentType: docType,
          documentVersion: docVersion,
          ipAddress,
          userAgent,
          consentArtifacts: {
            registeredAt: new Date().toISOString(),
            flow: 'auth_registration_upfront'
          }
        });
        legalCompliance = {
          isCompliant: true,
          activeVersion: docVersion,
          acceptedAt: rec.accepted_at,
          documentHash: rec.document_hash
        };
      } catch (legalErr) {
        fastify.log.warn('Could not record legal acceptance during registration: ' + legalErr.message);
      }

      if (createdUser) {
        createdUser.legalCompliance = legalCompliance;
      }

      const token = createdUser ? jwtService.signToken({
        id: createdUser.id,
        role: createdUser.role,
        phone: createdUser.phone,
        name: createdUser.name,
        locality: createdUser.locality
      }) : null;

      return {
        success: true,
        token,
        user: createdUser,
        message: 'Account created successfully'
      };
    } catch (e) {
      fastify.log.error(e);
      return reply.status(500).send({ success: false, error: e.message });
    }
  });

  // POST /auth/verify-referral - Check if a referral code exists before registration
  fastify.post('/auth/verify-referral', async (req, reply) => {
    try {
      const { referralCode = '', phone = '', role = 'customer' } = req.body || {};
      const isTech = role === 'technician' || role === 'partner';
      const refLookup = isTech
        ? await resolveTechnicianReferrer(query, referralCode, phone)
        : await resolveCustomerReferrer(query, referralCode, phone);

      if (!refLookup.ok) {
        return reply.status(refLookup.status).send({
          success: false,
          valid: false,
          error: refLookup.error
        });
      }

      return {
        success: true,
        valid: true,
        referrerName: refLookup.referrerName,
        referralCode: refLookup.referralCode,
        message: isTech
          ? `Valid partner referral from ${refLookup.referrerName}! Linked to your onboarding.`
          : `Valid referral from ${refLookup.referrerName}! Referral linked to your account.`
      };
    } catch (err) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // ── Dedicated Administrator Email OTP Authentication ──────────────────────
  // Restricts administrator login to emails configured in process.env.ADMIN_ALLOWED_EMAILS
  // Uses Brevo Transactional Email Service. Zero emoji strictly enforced.

  function getAllowedAdminEmails() {
    const raw = process.env.ADMIN_ALLOWED_EMAILS || 'malikasaravanan774@gmail.com';
    return raw
      .split(',')
      .map(e => e.trim().toLowerCase())
      .filter(Boolean);
  }

  // Request Admin Login OTP
  fastify.post('/auth/admin/otp/request', async (req, reply) => {
    try {
      const { email = '' } = req.body || {};
      const cleanEmail = String(email).trim().toLowerCase();

      if (!cleanEmail || !cleanEmail.includes('@')) {
        return reply.status(400).send({
          success: false,
          error: 'Please enter a valid administrator email address.'
        });
      }

      const allowedEmails = getAllowedAdminEmails();
      if (!allowedEmails.includes(cleanEmail)) {
        return reply.status(403).send({
          success: false,
          error: `Access Denied: The email "${cleanEmail}" is not authorized for administrator access. Please contact Central Systems Engineering.`
        });
      }

      // 30-second cooldown per email
      const existing = adminOtpStore.get(cleanEmail);
      if (existing && existing.requestedAt && Date.now() - existing.requestedAt < 30000) {
        const remainingSec = Math.ceil((30000 - (Date.now() - existing.requestedAt)) / 1000);
        return reply.status(429).send({
          success: false,
          error: `Please wait ${remainingSec} seconds before requesting a new verification code.`,
          cooldownRemaining: remainingSec
        });
      }

      // Generate 6-digit cryptographic OTP
      const otpCode = crypto.randomInt(100000, 999999).toString();
      const otpHash = crypto.createHash('sha256').update(otpCode).digest('hex');

      // 10 minutes expiry
      adminOtpStore.set(cleanEmail, {
        otpHash,
        expiresAt: Date.now() + 10 * 60 * 1000,
        attempts: 0,
        requestedAt: Date.now()
      });

      // Dispatch via Brevo
      await emailService.sendAdminLoginOtp(cleanEmail, otpCode, 10);

      const echoOtp = process.env.NODE_ENV === 'development' || process.env.ALLOW_OTP_ECHO === '1';

      return {
        success: true,
        message: `Administrative verification code sent to ${cleanEmail}. Check your inbox.`,
        cooldownSeconds: 30,
        expiresInSeconds: 600,
        ...(echoOtp ? { debugOtp: otpCode } : {})
      };
    } catch (e) {
      fastify.log.error(e);
      return reply.status(500).send({
        success: false,
        error: e.message || 'Failed to dispatch administrative verification code.'
      });
    }
  });

  // Verify Admin Login OTP
  fastify.post('/auth/admin/otp/verify', async (req, reply) => {
    try {
      const { email = '', otp = '' } = req.body || {};
      const cleanEmail = String(email).trim().toLowerCase();
      const cleanOtp = String(otp).trim();

      if (!cleanEmail || !cleanOtp) {
        return reply.status(400).send({
          success: false,
          error: 'Administrator email and 6-digit OTP code are required.'
        });
      }

      const allowedEmails = getAllowedAdminEmails();
      if (!allowedEmails.includes(cleanEmail)) {
        return reply.status(403).send({
          success: false,
          error: 'Access Denied: This email is not authorized for administrator access.'
        });
      }

      const stored = adminOtpStore.get(cleanEmail);
      if (!stored) {
        return reply.status(400).send({
          success: false,
          error: 'No active verification code found for this email. Please request a new code.'
        });
      }

      if (Date.now() > stored.expiresAt) {
        adminOtpStore.delete(cleanEmail);
        return reply.status(400).send({
          success: false,
          error: 'Verification code has expired. Please request a new code.'
        });
      }

      if (stored.attempts >= 5) {
        adminOtpStore.delete(cleanEmail);
        return reply.status(429).send({
          success: false,
          error: 'Too many incorrect attempts. For security reasons, please request a new verification code.'
        });
      }

      const submittedHash = crypto.createHash('sha256').update(cleanOtp).digest('hex');
      const isValid = constantTimeEqual(submittedHash, stored.otpHash);

      if (!isValid) {
        stored.attempts += 1;
        const remainingAttempts = 5 - stored.attempts;
        return reply.status(400).send({
          success: false,
          error: `Incorrect verification code. ${remainingAttempts} attempts remaining.`
        });
      }

      // Valid: Clear OTP entry
      adminOtpStore.delete(cleanEmail);

      // Fetch or sync Admin User record in database
      let adminRecord = null;
      try {
        const dbRes = await query('SELECT * FROM users WHERE role = $1 LIMIT 1', ['admin']);
        if (dbRes.rows.length > 0) {
          adminRecord = dbRes.rows[0];
        }
      } catch (dbErr) {
        fastify.log.warn('Could not query admin record from database: ' + dbErr.message);
      }

      const adminUser = {
        id: adminRecord?.id || '00000000-0000-0000-0000-000000000001',
        role: 'admin',
        name: adminRecord?.full_name || 'Shazu One Central Ops Admin',
        email: cleanEmail,
        phone: adminRecord?.phone || '+919842099999',
        isVerified: true,
        authenticatedVia: 'email_otp',
        authenticatedAt: new Date().toISOString()
      };

      // Create Admin Session Token (valid for SESSION_TTL_HOURS or 168 hours)
      const ttlHours = parseInt(process.env.SESSION_TTL_HOURS, 10) || 168;
      const adminToken = jwtService.signToken({
        id: adminUser.id,
        role: 'admin',
        email: cleanEmail,
        name: adminUser.name
      }, `${ttlHours}h`);
      adminSessionStore.set(adminToken, {
        email: cleanEmail,
        adminId: adminUser.id,
        role: 'admin',
        expiresAt: Date.now() + ttlHours * 60 * 60 * 1000,
        createdAt: Date.now()
      });

      return {
        success: true,
        token: adminToken,
        user: adminUser,
        message: 'Administrator session authenticated successfully.'
      };
    } catch (e) {
      fastify.log.error(e);
      return reply.status(500).send({ success: false, error: e.message });
    }
  });

  // Verify Admin Session
  fastify.get('/auth/admin/session', async (req, reply) => {
    try {
      const authHeader = req.headers.authorization || '';
      const customHeader = req.headers['x-admin-token'] || '';
      const token = authHeader.startsWith('Bearer ')
        ? authHeader.slice(7).trim()
        : customHeader.trim();

      if (!token) {
        return reply.status(401).send({ success: false, error: 'No admin session token provided.' });
      }

      // Check JWT first
      const decoded = jwtService.verifyToken(token);
      if (decoded && decoded.role === 'admin') {
        return {
          success: true,
          authenticated: true,
          email: decoded.email,
          role: 'admin',
          user: decoded
        };
      }

      const session = adminSessionStore.get(token);
      if (!session || Date.now() > session.expiresAt) {
        if (session) adminSessionStore.delete(token);
        return reply.status(401).send({ success: false, error: 'Admin session expired or invalid.' });
      }

      return {
        success: true,
        authenticated: true,
        email: session.email,
        role: 'admin'
      };
    } catch (e) {
      return reply.status(500).send({ success: false, error: e.message });
    }
  });

  // Admin Logout
  fastify.post('/auth/admin/logout', async (req, reply) => {
    try {
      const authHeader = req.headers.authorization || '';
      const customHeader = req.headers['x-admin-token'] || '';
      const token = authHeader.startsWith('Bearer ')
        ? authHeader.slice(7).trim()
        : customHeader.trim();

      if (token && adminSessionStore.has(token)) {
        adminSessionStore.delete(token);
      }

      return {
        success: true,
        message: 'Admin session terminated successfully.'
      };
    } catch (e) {
      return reply.status(500).send({ success: false, error: e.message });
    }
  });

  // Get Admin Auth Configuration (informs UI whether emergency password login is enabled in .env)
  fastify.get('/auth/admin/config', async (req, reply) => {
    const isPasswordLoginEnabled = String(process.env.ENABLE_ADMIN_PASSWORD_LOGIN).trim().toLowerCase() === 'true';
    return {
      success: true,
      passwordLoginEnabled: isPasswordLoginEnabled
    };
  });

  // Emergency Administrator Password Authentication
  fastify.post('/auth/admin/login-password', async (req, reply) => {
    try {
      const isPasswordLoginEnabled = String(process.env.ENABLE_ADMIN_PASSWORD_LOGIN).trim().toLowerCase() === 'true';
      if (!isPasswordLoginEnabled) {
        return reply.status(403).send({
          success: false,
          error: 'Emergency administrator password login is disabled on this server. Contact system administrator.'
        });
      }

      if (!process.env.ADMIN_PASSWORD) {
        return reply.status(503).send({
          success: false,
          error: 'ADMIN_PASSWORD is not configured in backend environment.'
        });
      }

      const { email = '', password = '' } = req.body || {};
      const cleanEmail = String(email).trim().toLowerCase();
      const submittedPassword = String(password).trim();

      if (!cleanEmail || !cleanEmail.includes('@')) {
        return reply.status(400).send({
          success: false,
          error: 'Please enter a valid administrator email address.'
        });
      }

      if (!submittedPassword) {
        return reply.status(400).send({
          success: false,
          error: 'Administrator password is required.'
        });
      }

      const allowedEmails = getAllowedAdminEmails();
      if (!allowedEmails.includes(cleanEmail)) {
        return reply.status(403).send({
          success: false,
          error: `Access Denied: The email "${cleanEmail}" is not authorized for administrator access.`
        });
      }

      // Timing-safe comparison with process.env.ADMIN_PASSWORD
      const isPasswordValid = constantTimeEqual(submittedPassword, process.env.ADMIN_PASSWORD);
      if (!isPasswordValid) {
        return reply.status(401).send({
          success: false,
          error: 'Incorrect administrator password.'
        });
      }

      // Query admin record in database
      let adminRecord = null;
      try {
        const dbRes = await query('SELECT * FROM users WHERE role = $1 LIMIT 1', ['admin']);
        if (dbRes.rows.length > 0) {
          adminRecord = dbRes.rows[0];
        }
      } catch (dbErr) {
        fastify.log.warn('Could not query admin record from database: ' + dbErr.message);
      }

      const adminUser = {
        id: adminRecord?.id || '00000000-0000-0000-0000-000000000001',
        role: 'admin',
        name: adminRecord?.full_name || 'Shazu One Central Ops Admin',
        email: cleanEmail,
        phone: adminRecord?.phone || '+919842099999',
        isVerified: true,
        authenticatedVia: 'emergency_password',
        authenticatedAt: new Date().toISOString()
      };

      const ttlHours = parseInt(process.env.SESSION_TTL_HOURS, 10) || 168;
      const adminToken = jwtService.signToken({
        id: adminUser.id,
        role: 'admin',
        email: cleanEmail,
        name: adminUser.name
      }, `${ttlHours}h`);
      adminSessionStore.set(adminToken, {
        email: cleanEmail,
        adminId: adminUser.id,
        role: 'admin',
        expiresAt: Date.now() + ttlHours * 60 * 60 * 1000,
        createdAt: Date.now()
      });

      return {
        success: true,
        token: adminToken,
        user: adminUser,
        message: 'Administrator authenticated successfully via emergency password override.'
      };
    } catch (e) {
      fastify.log.error(e);
      return reply.status(500).send({ success: false, error: e.message });
    }
  });

  // 5. WhatsApp Gateway Live Connection Status & QR Code (Admin / Diagnostics)
  fastify.get('/auth/whatsapp/status', async (req, reply) => {
    try {
      const status = await whatsAppGateway.getStatus();
      return { success: true, ...status };
    } catch (e) {
      return reply.status(500).send({ success: false, error: e.message });
    }
  });

  // 5b. Request 8-character Pairing Code (for linking without camera / phone-based)
  fastify.post('/auth/whatsapp/pairing-code', async (req, reply) => {
    try {
      const { phone = '' } = req.body || {};
      const cleanPhone = (phone || '').replace(/[^0-9]/g, '');
      if (!cleanPhone || cleanPhone.length < 10) {
        return reply.status(400).send({
          success: false,
          error: 'Please enter a valid business phone number with country code'
        });
      }
      const result = await whatsAppGateway.requestPairingCode(cleanPhone);
      return result;
    } catch (e) {
      return reply.status(400).send({ success: false, error: e.message });
    }
  });

  // 5c. Disconnect / Reset WhatsApp Gateway Session
  fastify.post('/auth/whatsapp/disconnect', async (req, reply) => {
    try {
      const result = await whatsAppGateway.logoutAndReset();
      return result;
    } catch (e) {
      return reply.status(500).send({ success: false, error: e.message });
    }
  });

  // 5d. Send Test WhatsApp OTP to verify delivery
  fastify.post('/auth/whatsapp/test-send', async (req, reply) => {
    try {
      const { phone = '' } = req.body || {};
      const cleanPhone = (phone || '').replace(/[^0-9]/g, '').slice(-10);
      if (!cleanPhone || cleanPhone.length !== 10) {
        return reply.status(400).send({ success: false, error: 'Valid 10-digit mobile number required' });
      }
      const testOtp = Math.floor(100000 + crypto.randomInt(900000)).toString();
      const sendResult = await whatsAppGateway.sendOtpMessage(cleanPhone, testOtp, 'verification');
      return {
        success: true,
        message: `Test OTP sent to +91 ${cleanPhone}`,
        delivered: sendResult.delivered,
        simulated: sendResult.simulated,
        otpCode: testOtp
      };
    } catch (e) {
      return reply.status(500).send({ success: false, error: e.message });
    }
  });

  // 6. Request 6-digit WhatsApp OTP (with 60-second cooldown & 5-minute expiry)
  fastify.post('/auth/otp/request', async (req, reply) => {
    try {
      const turnstile = await verifyTurnstileToken(req, { expectedAction: 'otp_request' });
      if (!turnstile.ok) {
        return reply.status(turnstile.status).send({ success: false, error: turnstile.error });
      }

      const { phone = '', purpose = 'register' } = req.body || {};
      const cleanPhone = (phone || '').replace(/[\s\-\(\)\+]/g, '').slice(-10);

      if (!cleanPhone || cleanPhone.length !== 10) {
        return reply.status(400).send({
          success: false,
          error: 'Please enter a valid 10-digit mobile number'
        });
      }

      // Check 60-second cooldown window
      const recentOtp = await query(`
        SELECT created_at FROM otp_verifications 
        WHERE phone = $1 AND purpose = $2 AND created_at > NOW() - INTERVAL '60 seconds'
        ORDER BY created_at DESC LIMIT 1
      `, [cleanPhone, purpose]);

      if (recentOtp.rows.length > 0) {
        const elapsedSec = Math.floor((Date.now() - new Date(recentOtp.rows[0].created_at).getTime()) / 1000);
        const remainingSec = Math.max(1, 60 - elapsedSec);
        return reply.status(429).send({
          success: false,
          error: `Please wait ${remainingSec} seconds before requesting a new OTP code.`,
          cooldownRemaining: remainingSec
        });
      }

      // Generate secure 6-digit OTP code
      const otpCode = Math.floor(100000 + crypto.randomInt(900000)).toString();
      const otpHash = crypto.createHash('sha256').update(otpCode).digest('hex');

      // Store in DB with 5-minute expiry
      await query(`
        INSERT INTO otp_verifications (phone, otp_hash, purpose, expires_at)
        VALUES ($1, $2, $3, NOW() + INTERVAL '5 minutes')
      `, [cleanPhone, otpHash, purpose]);

      // Dispatch via Baileys WhatsApp Service
      const sendResult = await whatsAppGateway.sendOtpMessage(cleanPhone, otpCode, purpose);

      // Local development must not depend on WhatsApp delivery, so a development server
      // echoes the code back and the app fills it in. The check is deliberately narrow:
      // anything that is not explicitly NODE_ENV=development (a deploy that forgot to set
      // it included) stays silent, and ALLOW_OTP_ECHO=1 opts a staging box in on purpose.
      const echoOtp = process.env.NODE_ENV === 'development' || process.env.ALLOW_OTP_ECHO === '1';

      return {
        success: true,
        message: 'WhatsApp OTP code has been dispatched.',
        cooldownSeconds: 60,
        expiresInSeconds: 300,
        delivered: sendResult.delivered,
        simulated: Boolean(sendResult.simulated),
        ...(echoOtp ? { simulatedOtp: otpCode, demoOtp: otpCode, otp: otpCode } : {})
      };
    } catch (e) {
      fastify.log.error(e);
      return reply.status(500).send({ success: false, error: e.message });
    }
  });

  // Shared phone verification completion (used by both Firebase Phone Auth and DB OTP fallback)
  async function completePhoneVerification(cleanPhone, purpose = 'register') {
    await query(`
      UPDATE users SET is_phone_verified = TRUE 
      WHERE RIGHT(REGEXP_REPLACE(phone, '[^0-9]', '', 'g'), 10) = $1
    `, [cleanPhone]);
    await query(`
      UPDATE technicians SET is_phone_verified = TRUE 
      WHERE RIGHT(REGEXP_REPLACE(phone, '[^0-9]', '', 'g'), 10) = $1
    `, [cleanPhone]);

    const verificationToken = 'vtok_' + Date.now() + '_' + crypto.randomBytes(16).toString('hex');
    verificationTokens.set(verificationToken, {
      phone: cleanPhone,
      purpose,
      createdAt: Date.now(),
      expiresAt: Date.now() + 15 * 60 * 1000
    });

    const custRes = await query(`
      SELECT * FROM users 
      WHERE RIGHT(REGEXP_REPLACE(phone, '[^0-9]', '', 'g'), 10) = $1
      LIMIT 1
    `, [cleanPhone]);

    const techRes = await query(`
      SELECT * FROM technicians 
      WHERE RIGHT(REGEXP_REPLACE(phone, '[^0-9]', '', 'g'), 10) = $1
      LIMIT 1
    `, [cleanPhone]);

    let existingUser = null;
    if (custRes.rows.length > 0) {
      const u = custRes.rows[0];
      let refCount = 0;
      try {
        const refCountRes = await query(`
          SELECT COUNT(*)::int as count FROM users 
          WHERE referred_by = $1 OR (referred_by IS NOT NULL AND RIGHT(REGEXP_REPLACE(referred_by, '[^0-9]', '', 'g'), 10) = $2)
        `, [u.referral_code || '', cleanPhone]);
        refCount = refCountRes.rows[0]?.count || 0;
      } catch (_) {}
      existingUser = formatCustomerUser(u, cleanPhone, refCount);
    } else if (techRes.rows.length > 0) {
      existingUser = formatTechnicianUser(techRes.rows[0], cleanPhone);
    }

    let authToken = null;
    if (existingUser) {
      authToken = jwtService.signToken({
        id: existingUser.id,
        role: existingUser.role,
        phone: existingUser.phone,
        name: existingUser.name,
        locality: existingUser.locality
      });
    }

    return {
      success: true,
      verified: true,
      isExistingUser: Boolean(existingUser),
      hasCustomerAccount: custRes.rows.length > 0,
      hasTechnicianAccount: techRes.rows.length > 0,
      token: authToken,
      user: existingUser,
      verificationToken,
      message: 'Mobile number verified successfully'
    };
  }

  // 7a. Verify Firebase Phone Auth ID Token & mark phone verified
  fastify.post('/auth/otp/verify-firebase', async (req, reply) => {
    try {
      const { idToken = '', phone = '', purpose = 'register' } = req.body || {};
      const verified = await firebaseAuthService.verifyPhoneIdToken(idToken);
      const requestedPhone = (phone || '').replace(/[\s\-\(\)\+]/g, '').slice(-10);
      if (requestedPhone && requestedPhone.length === 10 && requestedPhone !== verified.cleanPhone) {
        return reply.status(400).send({
          success: false,
          error: 'Verified Firebase phone number does not match the entered mobile number.'
        });
      }
      return await completePhoneVerification(verified.cleanPhone, purpose);
    } catch (e) {
      fastify.log.error(e);
      return reply.status(401).send({ success: false, error: e.message || 'Firebase phone verification failed' });
    }
  });

  // 7b-0. Browser-to-App Deep Link Callback for Phone.Email in Capacitor Android
  fastify.get('/auth/phone-email/callback', async (req, reply) => {
    const qs = new URLSearchParams(req.query || {}).toString();
    const deepLink = `shazuone://auth/phone-email${qs ? `?${qs}` : ''}`;
    const safeHref = deepLink.replace(/"/g, '&quot;');
    reply.header('Content-Type', 'text/html; charset=utf-8');
    return `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Returning to Shazu One...</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, sans-serif; display:flex; min-height:100vh; align-items:center; justify-content:center; margin:0; background:#F8FAFC; color:#0F172A; }
    .card { background:#fff; border:1px solid #E2E8F0; border-radius:12px; padding:24px; max-width:340px; text-align:center; }
    .btn { display:inline-block; margin-top:16px; background:#0284C7; color:#fff; text-decoration:none; padding:12px 20px; border-radius:8px; font-weight:700; font-size:14px; }
  </style>
</head>
<body>
  <div class="card">
    <h2 style="margin:0 0 8px;font-size:18px;">Mobile Verified</h2>
    <p style="margin:0;font-size:13px;color:#475569;">Returning you to the Shazu One app...</p>
    <a class="btn" href="${safeHref}">Open Shazu One</a>
  </div>
  <script>window.location.replace(${JSON.stringify(deepLink)});</script>
</body>
</html>`;
  });

  // 7b. Verify Phone.Email user_json_url OR access_token/phtoken & mark phone verified
  fastify.post('/auth/otp/verify-phone-email', async (req, reply) => {
    try {
      const { userJsonUrl = '', accessToken = '', phtoken = '', clientId = '', purpose = 'register' } = req.body || {};
      const token = String(accessToken || phtoken || '').trim();

      let rawPhone = '';
      let countryCode = '+91';
      let firstName = '';
      let lastName = '';

      if (userJsonUrl && typeof userJsonUrl === 'string') {
        let parsedUrl;
        try {
          parsedUrl = new URL(userJsonUrl);
        } catch (_) {
          return reply.status(400).send({ success: false, error: 'Invalid userJsonUrl format' });
        }

        if (parsedUrl.protocol !== 'https:' || parsedUrl.hostname !== 'user.phone.email') {
          return reply.status(400).send({
            success: false,
            error: 'Untrusted Phone.Email verification URL'
          });
        }

        const peRes = await fetch(parsedUrl.toString(), {
          headers: { Accept: 'application/json' }
        });
        if (!peRes.ok) {
          return reply.status(401).send({
            success: false,
            error: `Phone.Email verification failed (${peRes.status})`
          });
        }

        const peData = await peRes.json();
        rawPhone = String(peData?.user_phone_number || '').replace(/\D/g, '');
        countryCode = peData?.user_country_code || '+91';
        firstName = String(peData?.user_first_name || '').trim();
        lastName = String(peData?.user_last_name || '').trim();
      } else if (token) {
        const resolvedClientId = String(clientId || process.env.PHONE_EMAIL_CLIENT_ID || '').trim();
        if (!resolvedClientId) {
          return reply.status(400).send({ success: false, error: 'clientId is required for token verification' });
        }

        const formBody = new URLSearchParams({
          access_token: token,
          client_id: resolvedClientId
        });
        const peRes = await fetch('https://eapi.phone.email/getuser', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
          body: formBody.toString()
        });
        const peData = await peRes.json().catch(() => ({}));
        if (!peRes.ok || Number(peData?.status) !== 200) {
          return reply.status(401).send({
            success: false,
            error: peData?.message || `Phone.Email token verification failed (${peRes.status})`
          });
        }
        rawPhone = String(peData?.phone_no || peData?.user_phone_number || '').replace(/\D/g, '');
        countryCode = peData?.country_code || '+91';
        firstName = String(peData?.first_name || '').trim();
        lastName = String(peData?.last_name || '').trim();
      } else {
        return reply.status(400).send({ success: false, error: 'userJsonUrl or accessToken is required' });
      }

      const cleanPhone = rawPhone.slice(-10);
      if (cleanPhone.length !== 10) {
        return reply.status(400).send({
          success: false,
          error: 'Phone.Email response did not contain a valid 10-digit mobile number'
        });
      }

      const result = await completePhoneVerification(cleanPhone, purpose);
      return {
        ...result,
        phone: cleanPhone,
        countryCode,
        fullName: [firstName, lastName].filter(Boolean).join(' ')
      };
    } catch (e) {
      fastify.log.error(e);
      return reply.status(500).send({ success: false, error: e.message || 'Phone.Email verification failed' });
    }
  });

  // 7. Verify 6-digit OTP & mark phone verified (supports Firebase ID token or DB OTP fallback)
  fastify.post('/auth/otp/verify', async (req, reply) => {
    try {
      const { phone = '', otp = '', purpose = 'register', firebaseIdToken = '' } = req.body || {};

      if (firebaseIdToken) {
        const verified = await firebaseAuthService.verifyPhoneIdToken(firebaseIdToken);
        return await completePhoneVerification(verified.cleanPhone, purpose);
      }

      const cleanPhone = (phone || '').replace(/[\s\-\(\)\+]/g, '').slice(-10);
      const cleanOtp = (otp || '').toString().trim();

      if (!cleanPhone || cleanPhone.length !== 10) {
        return reply.status(400).send({ success: false, error: 'Valid 10-digit mobile number required' });
      }

      if (!cleanOtp || cleanOtp.length !== 6) {
        return reply.status(400).send({ success: false, error: 'Please enter the complete 6-digit OTP code' });
      }

      // Query active non-expired OTP record
      const activeOtpRes = await query(`
        SELECT * FROM otp_verifications
        WHERE phone = $1 AND purpose = $2 AND verified = FALSE AND expires_at > NOW()
        ORDER BY created_at DESC LIMIT 1
      `, [cleanPhone, purpose]);

      if (activeOtpRes.rows.length === 0) {
        return reply.status(400).send({
          success: false,
          error: 'No active OTP found or code has expired. Please request a new OTP.'
        });
      }

      const record = activeOtpRes.rows[0];

      if (record.attempts >= 5) {
        return reply.status(400).send({
          success: false,
          error: 'Too many incorrect attempts. Please request a new OTP code.'
        });
      }

      const inputHash = crypto.createHash('sha256').update(cleanOtp).digest('hex');
      if (inputHash !== record.otp_hash) {
        await query(`UPDATE otp_verifications SET attempts = attempts + 1 WHERE id = $1`, [record.id]);
        return reply.status(400).send({
          success: false,
          error: 'Incorrect OTP code. Please check your message and retry.'
        });
      }

      // Mark OTP as verified
      await query(`UPDATE otp_verifications SET verified = TRUE WHERE id = $1`, [record.id]);

      return await completePhoneVerification(cleanPhone, purpose);
    } catch (e) {
      fastify.log.error(e);
      return reply.status(500).send({ success: false, error: e.message });
    }
  });

  // 8. Password Set / Reset (Using Verification Token from WhatsApp OTP)
  fastify.post('/auth/password/set', async (req, reply) => {
    try {
      const { phone = '', verificationToken = '', newPassword = '', role = 'customer' } = req.body || {};
      const cleanPhone = (phone || '').replace(/[\s\-\(\)\+]/g, '').slice(-10);

      if (!cleanPhone || cleanPhone.length !== 10) {
        return reply.status(400).send({ success: false, error: 'Valid 10-digit mobile number required' });
      }

      if (!newPassword || newPassword.trim().length < 6) {
        return reply.status(400).send({
          success: false,
          error: 'Password must be at least 6 characters in length'
        });
      }

      // Validate verification token
      const tokenRecord = verificationTokens.get(verificationToken);
      if (!tokenRecord || tokenRecord.phone !== cleanPhone || tokenRecord.expiresAt < Date.now()) {
        return reply.status(403).send({
          success: false,
          error: 'Verification session has expired or is invalid. Please verify WhatsApp OTP again.'
        });
      }

      const newHash = hashPassword(newPassword);

      if (role === 'technician' || role === 'partner') {
        await query(`
          UPDATE technicians 
          SET password_hash = $1, is_phone_verified = TRUE 
          WHERE RIGHT(REGEXP_REPLACE(phone, '[^0-9]', '', 'g'), 10) = $2
        `, [newHash, cleanPhone]);
      } else {
        await query(`
          UPDATE users 
          SET password_hash = $1, is_phone_verified = TRUE 
          WHERE RIGHT(REGEXP_REPLACE(phone, '[^0-9]', '', 'g'), 10) = $2
        `, [newHash, cleanPhone]);
      }

      // Also ensure cross-table synchronization if user exists in both
      await query(`
        UPDATE users 
        SET password_hash = $1, is_phone_verified = TRUE 
        WHERE RIGHT(REGEXP_REPLACE(phone, '[^0-9]', '', 'g'), 10) = $2
      `, [newHash, cleanPhone]);

      // Remove token to prevent replay
      verificationTokens.delete(verificationToken);

      return {
        success: true,
        message: 'Password set successfully. You can now log in.'
      };
    } catch (e) {
      fastify.log.error(e);
      return reply.status(500).send({ success: false, error: e.message });
    }
  });

  // 9. Passkey Registration Options (WebAuthn)
  fastify.post('/auth/passkey/register-options', async (req, reply) => {
    try {
      const { phone = '' } = req.body || {};
      const cleanPhone = (phone || '').replace(/[\s\-\(\)\+]/g, '').slice(-10);

      if (!cleanPhone || cleanPhone.length !== 10) {
        return reply.status(400).send({ success: false, error: 'Valid 10-digit mobile number required' });
      }

      // Fetch existing user credentials to prevent re-registering the same key
      const existingCredsRes = await query(`
        SELECT credential_id, transports FROM passkey_credentials WHERE phone = $1
      `, [cleanPhone]);

      const excludeCredentials = existingCredsRes.rows.map(c => ({
        id: c.credential_id,
        transports: c.transports || []
      }));

      const options = await generateRegistrationOptions({
        rpName: 'Shazu One Salem',
        rpID: getExpectedRPID(req),
        userName: `+91 ${cleanPhone}`,
        userID: new Uint8Array(Buffer.from(`user_${cleanPhone}`)),
        attestationType: 'none',
        excludeCredentials,
        authenticatorSelection: {
          residentKey: 'preferred',
          userVerification: 'preferred'
        }
      });

      passkeyChallenges.set(`reg_${cleanPhone}`, {
        challenge: options.challenge,
        createdAt: Date.now()
      });

      return {
        success: true,
        options
      };
    } catch (e) {
      fastify.log.error(e);
      return reply.status(500).send({ success: false, error: e.message });
    }
  });

  // 10. Passkey Registration Verify
  fastify.post('/auth/passkey/register-verify', async (req, reply) => {
    try {
      const { phone = '', response = null } = req.body || {};
      const cleanPhone = (phone || '').replace(/[\s\-\(\)\+]/g, '').slice(-10);

      if (!cleanPhone || !response) {
        return reply.status(400).send({ success: false, error: 'Missing phone or credential payload' });
      }

      const challengeRecord = passkeyChallenges.get(`reg_${cleanPhone}`);
      if (!challengeRecord || (Date.now() - challengeRecord.createdAt > 300000)) {
        return reply.status(400).send({ success: false, error: 'Registration session expired. Please retry.' });
      }

      const allowedOrigins = getAllowedOrigins(req);
      const expectedRPID = getExpectedRPID(req);

      const verification = await verifyRegistrationResponse({
        response,
        expectedChallenge: challengeRecord.challenge,
        expectedOrigin: allowedOrigins,
        expectedRPID
      });

      if (!verification.verified || !verification.registrationInfo) {
        return reply.status(400).send({ success: false, error: 'Passkey verification failed on device.' });
      }

      const { credential } = verification.registrationInfo;
      const publicKeyB64 = Buffer.from(credential.publicKey).toString('base64');

      // Look up user UUID in database to satisfy foreign key fk_passkey_user
      let userRes = await query(`
        SELECT id, full_name, role FROM users 
        WHERE RIGHT(REGEXP_REPLACE(phone, '[^0-9]', '', 'g'), 10) = $1
        LIMIT 1
      `, [cleanPhone]);

      let userId;
      if (userRes.rows.length > 0) {
        userId = userRes.rows[0].id;
      } else {
        // Check if user is a registered technician
        const techRes = await query(`
          SELECT id, full_name FROM technicians 
          WHERE RIGHT(REGEXP_REPLACE(phone, '[^0-9]', '', 'g'), 10) = $1
          LIMIT 1
        `, [cleanPhone]);

        const techName = techRes.rows[0]?.full_name || `Member ${cleanPhone.slice(-4)}`;
        const role = techRes.rows.length > 0 ? 'partner' : 'customer';

        const newUserRes = await query(`
          INSERT INTO users (phone, full_name, role)
          VALUES ($1, $2, $3)
          ON CONFLICT (phone) DO UPDATE SET full_name = EXCLUDED.full_name
          RETURNING id
        `, [`+91${cleanPhone}`, techName, role]);

        userId = newUserRes.rows[0].id;

        if (techRes.rows.length > 0) {
          await query(`UPDATE technicians SET user_id = $1 WHERE id = $2 AND user_id IS NULL`, [userId, techRes.rows[0].id]);
        }
      }

      await query(`
        INSERT INTO passkey_credentials (user_id, phone, credential_id, public_key, counter, transports)
        VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (credential_id) DO UPDATE 
        SET user_id = $1, public_key = $4, counter = $5, transports = $6
      `, [
        userId,
        cleanPhone,
        credential.id,
        publicKeyB64,
        credential.counter || 0,
        credential.transports || []
      ]);

      passkeyChallenges.delete(`reg_${cleanPhone}`);

      return {
        success: true,
        verified: true,
        message: 'Passkey linked successfully. You can now use 1-tap Fingerprint / FaceID to sign in.'
      };
    } catch (e) {
      fastify.log.error(e);
      return reply.status(500).send({ success: false, error: e.message });
    }
  });

  // 11. Passkey Login Options
  fastify.post('/auth/passkey/login-options', async (req, reply) => {
    try {
      const { phone = '' } = req.body || {};
      const cleanPhone = (phone || '').replace(/[\s\-\(\)\+]/g, '').slice(-10);

      let allowCredentials = undefined;
      if (cleanPhone) {
        const credsRes = await query(`
          SELECT credential_id, transports FROM passkey_credentials WHERE phone = $1
        `, [cleanPhone]);
        if (credsRes.rows.length > 0) {
          allowCredentials = credsRes.rows.map(c => ({
            id: c.credential_id,
            transports: c.transports || []
          }));
        }
      }

      const options = await generateAuthenticationOptions({
        rpID: getExpectedRPID(req),
        allowCredentials,
        userVerification: 'preferred'
      });

      passkeyChallenges.set(`auth_${cleanPhone || 'anon'}`, {
        challenge: options.challenge,
        createdAt: Date.now()
      });

      return {
        success: true,
        options
      };
    } catch (e) {
      fastify.log.error(e);
      return reply.status(500).send({ success: false, error: e.message });
    }
  });

  // 12. Passkey Login Verify (1-tap Biometric sign-in)
  fastify.post('/auth/passkey/login-verify', async (req, reply) => {
    try {
      const { phone = '', response = null } = req.body || {};
      const cleanPhone = (phone || '').replace(/[\s\-\(\)\+]/g, '').slice(-10);

      if (!response || !response.id) {
        return reply.status(400).send({ success: false, error: 'Passkey credential payload is missing' });
      }

      const challengeRecord = passkeyChallenges.get(`auth_${cleanPhone || 'anon'}`) || passkeyChallenges.get('auth_anon');
      if (!challengeRecord || (Date.now() - challengeRecord.createdAt > 300000)) {
        return reply.status(400).send({ success: false, error: 'Authentication challenge expired. Please retry.' });
      }

      // Lookup credential in DB
      const credRes = await query(`
        SELECT * FROM passkey_credentials WHERE credential_id = $1 LIMIT 1
      `, [response.id]);

      if (credRes.rows.length === 0) {
        return reply.status(404).send({
          success: false,
          error: 'Passkey not recognized for this account. Please sign in with password first to link this device.'
        });
      }

      const dbCred = credRes.rows[0];
      const credentialPhone = dbCred.phone;

      const allowedOrigins = getAllowedOrigins(req);
      const expectedRPID = getExpectedRPID(req);

      const verification = await verifyAuthenticationResponse({
        response,
        expectedChallenge: challengeRecord.challenge,
        expectedOrigin: allowedOrigins,
        expectedRPID,
        credential: {
          id: dbCred.credential_id,
          publicKey: new Uint8Array(Buffer.from(dbCred.public_key, 'base64')),
          counter: parseInt(dbCred.counter || 0, 10),
          transports: dbCred.transports || []
        }
      });

      if (!verification.verified || !verification.authenticationInfo) {
        return reply.status(401).send({ success: false, error: 'Passkey biometric verification failed.' });
      }

      // Update counter
      await query(`
        UPDATE passkey_credentials 
        SET counter = $1 
        WHERE id = $2
      `, [verification.authenticationInfo.newCounter, dbCred.id]);

      passkeyChallenges.delete(`auth_${cleanPhone || 'anon'}`);

      // Lookup user in DB
      const custRes = await query(`
        SELECT * FROM users 
        WHERE RIGHT(REGEXP_REPLACE(phone, '[^0-9]', '', 'g'), 10) = $1
        LIMIT 1
      `, [credentialPhone]);

      const techRes = await query(`
        SELECT * FROM technicians 
        WHERE RIGHT(REGEXP_REPLACE(phone, '[^0-9]', '', 'g'), 10) = $1
        LIMIT 1
      `, [credentialPhone]);

      let userRecord = null;
      let userRole = 'customer';

      if (techRes.rows.length > 0 && (!custRes.rows[0] || custRes.rows[0].role === 'partner' || custRes.rows[0].role === 'technician')) {
        userRecord = formatTechnicianUser(techRes.rows[0], credentialPhone);
        userRole = 'technician';
      } else if (custRes.rows.length > 0) {
        userRecord = formatCustomerUser(custRes.rows[0], credentialPhone);
        userRole = userRecord.role || 'customer';
      } else if (techRes.rows.length > 0) {
        userRecord = formatTechnicianUser(techRes.rows[0], credentialPhone);
        userRole = 'technician';
      } else {
        return reply.status(404).send({
          success: false,
          error: 'Associated user account could not be found'
        });
      }

      const token = jwtService.signToken({
        id: userRecord.id,
        role: userRole,
        phone: userRecord.phone,
        name: userRecord.name,
        locality: userRecord.locality
      });

      return {
        success: true,
        token,
        user: userRecord,
        message: 'Passkey authentication successful'
      };
    } catch (e) {
      fastify.log.error(e);
      return reply.status(500).send({ success: false, error: e.message });
    }
  });

  // 13. Passkey Status Endpoint (for Customers & Technicians)
  fastify.get('/auth/passkey/status/:phone', async (req, reply) => {
    try {
      const { phone = '' } = req.params;
      const cleanPhone = (phone || '').replace(/[\s\-\(\)\+]/g, '').slice(-10);

      if (!cleanPhone || cleanPhone.length !== 10) {
        return reply.status(400).send({ success: false, error: 'Valid 10-digit mobile number required' });
      }

      const res = await query(`
        SELECT count(*)::int as count, max(created_at) as last_linked 
        FROM passkey_credentials 
        WHERE RIGHT(REGEXP_REPLACE(phone, '[^0-9]', '', 'g'), 10) = $1
      `, [cleanPhone]);

      const count = res.rows[0]?.count || 0;
      const lastLinked = res.rows[0]?.last_linked || null;

      return {
        success: true,
        hasPasskey: count > 0,
        count,
        lastLinked
      };
    } catch (e) {
      fastify.log.error(e);
      return reply.status(500).send({ success: false, error: e.message });
    }
  });

  // 14. Unlink / Delete Passkey for User or Technician
  fastify.post('/auth/passkey/delete', async (req, reply) => {
    try {
      const { phone = '' } = req.body || {};
      const cleanPhone = (phone || '').replace(/[\s\-\(\)\+]/g, '').slice(-10);

      if (!cleanPhone || cleanPhone.length !== 10) {
        return reply.status(400).send({ success: false, error: 'Valid 10-digit mobile number required' });
      }

      await query(`
        DELETE FROM passkey_credentials 
        WHERE RIGHT(REGEXP_REPLACE(phone, '[^0-9]', '', 'g'), 10) = $1
      `, [cleanPhone]);

      return {
        success: true,
        message: 'Passkey credentials unlinked successfully.'
      };
    } catch (e) {
      fastify.log.error(e);
      return reply.status(500).send({ success: false, error: e.message });
    }
  });

  // 15. Real Customer Profile Retrieval directly from PostgreSQL
  fastify.get('/customer/profile', async (req, reply) => {
    try {
      const phoneParam = req.query?.phone ? String(req.query.phone).trim() : '';
      const idParam = req.query?.id ? String(req.query.id).trim() : '';
      const cleanPhone = phoneParam.replace(/[^0-9]/g, '').slice(-10);

      if (!cleanPhone && !idParam) {
        return reply.status(400).send({ success: false, error: 'Customer phone number or user ID required' });
      }

      const userRes = await query(`
        SELECT * FROM users
        WHERE ($1::text <> '' AND id::text = $1)
           OR ($2::text <> '' AND RIGHT(REGEXP_REPLACE(phone, '[^0-9]', '', 'g'), 10) = $2)
        ORDER BY created_at ASC
        LIMIT 1
      `, [idParam, cleanPhone]);

      const u = userRes.rows[0];
      if (!u) {
        return reply.status(404).send({ success: false, error: 'Customer record not found' });
      }

      const userCleanPhone = (u.phone || '').replace(/[^0-9]/g, '').slice(-10);

      // Fetch real aggregate stats and referrals in parallel via Promise.all
      const [bookingsCountRes, refCountRes] = await Promise.all([
        query(`
          SELECT 
            COUNT(*)::int as total_bookings,
            COUNT(CASE WHEN status = 'completed' THEN 1 END)::int as completed_bookings,
            COUNT(CASE WHEN status NOT IN ('completed', 'cancelled') THEN 1 END)::int as active_bookings
          FROM bookings
          WHERE RIGHT(REGEXP_REPLACE(customer_phone, '[^0-9]', '', 'g'), 10) = $1
        `, [userCleanPhone]),
        query(`
          SELECT COUNT(*)::int as count
          FROM users
          WHERE referred_by = $1 AND referral_code IS NOT NULL
        `, [u.referral_code || ''])
      ]);

      const bStats = bookingsCountRes.rows[0] || { total_bookings: 0, completed_bookings: 0, active_bookings: 0 };
      const referralCount = refCountRes.rows[0]?.count || 0;

      return {
        success: true,
        customer: {
          id: u.id,
          role: u.role || 'customer',
          name: u.full_name || 'Customer',
          fullName: u.full_name || 'Customer',
          phone: u.phone,
          rawPhone: userCleanPhone,
          email: u.email || '',
          locality: u.locality || 'Fairlands, Salem',
          address: u.default_address || '',
          defaultAddress: u.default_address || '',
          walletBalance: parseFloat(u.wallet_balance || 0),
          referralCode: u.referral_code || ('SEVA' + (userCleanPhone || '9999').slice(-4).toUpperCase()),
          referredBy: u.referred_by || null,
          totalBookings: parseInt(bStats.total_bookings, 10),
          completedBookings: parseInt(bStats.completed_bookings, 10),
          activeBookings: parseInt(bStats.active_bookings, 10),
          referralCount: parseInt(referralCount, 10),
          createdAt: u.created_at
        }
      };
    } catch (e) {
      fastify.log.error(e);
      return reply.status(500).send({ success: false, error: e.message });
    }
  });

  // 16. Update Customer Profile in PostgreSQL
  fastify.post('/customer/profile/update', async (req, reply) => {
    try {
      const {
        phone = '',
        id = '',
        fullName,
        email,
        locality,
        address
      } = req.body || {};

      const cleanPhone = (phone || '').replace(/[^0-9]/g, '').slice(-10);
      if (!cleanPhone && !id) {
        return reply.status(400).send({ success: false, error: 'Customer phone or ID is required' });
      }

      const updateRes = await query(`
        UPDATE users
        SET
          full_name = COALESCE($1, full_name),
          email = COALESCE($2, email),
          locality = COALESCE($3, locality),
          default_address = COALESCE($4, default_address)
        WHERE ($5::text <> '' AND id::text = $5)
           OR ($6::text <> '' AND RIGHT(REGEXP_REPLACE(phone, '[^0-9]', '', 'g'), 10) = $6)
        RETURNING *;
      `, [
        fullName ? fullName.trim() : null,
        email ? email.trim() : null,
        locality ? locality.trim() : null,
        address ? address.trim() : null,
        id || '',
        cleanPhone || ''
      ]);

      const updated = updateRes.rows[0];
      if (!updated) {
        return reply.status(404).send({ success: false, error: 'Customer record not found for update' });
      }

      return {
        success: true,
        message: 'Customer profile updated successfully',
        customer: {
          id: updated.id,
          role: updated.role || 'customer',
          name: updated.full_name,
          fullName: updated.full_name,
          phone: updated.phone,
          rawPhone: (updated.phone || '').replace(/[^0-9]/g, '').slice(-10),
          email: updated.email || '',
          locality: updated.locality,
          address: updated.default_address,
          defaultAddress: updated.default_address,
          walletBalance: parseFloat(updated.wallet_balance || 0),
          referralCode: updated.referral_code
        }
      };
    } catch (e) {
      fastify.log.error(e);
      return reply.status(500).send({ success: false, error: e.message });
    }
  });

  // 14. Identity introspection endpoint using JWT
  fastify.get('/auth/me', { preHandler: [jwtService.authenticateUser] }, async (req, reply) => {
    try {
      const { id, phone, role } = req.user || {};
      let userRecord = null;
      const cleanPhone = (phone || '').replace(/[^0-9]/g, '').slice(-10);

      if (cleanPhone) {
        if (role === 'technician' || role === 'partner') {
          const techRes = await query(`
            SELECT * FROM technicians 
            WHERE RIGHT(REGEXP_REPLACE(phone, '[^0-9]', '', 'g'), 10) = $1
            LIMIT 1
          `, [cleanPhone]);
          if (techRes.rows.length > 0) {
            userRecord = formatTechnicianUser(techRes.rows[0], cleanPhone);
          }
        } else if (role === 'customer') {
          const custRes = await query(`
            SELECT * FROM users 
            WHERE RIGHT(REGEXP_REPLACE(phone, '[^0-9]', '', 'g'), 10) = $1
            LIMIT 1
          `, [cleanPhone]);
          let refCount = 0;
          if (custRes.rows.length > 0) {
            const u = custRes.rows[0];
            try {
              const refCountRes = await query(`
                SELECT COUNT(*)::int as count FROM users 
                WHERE referred_by = $1 OR (referred_by IS NOT NULL AND RIGHT(REGEXP_REPLACE(referred_by, '[^0-9]', '', 'g'), 10) = $2)
              `, [u.referral_code || '', cleanPhone]);
              refCount = refCountRes.rows[0]?.count || 0;
            } catch (_) {}
            userRecord = formatCustomerUser(u, cleanPhone, refCount);
          }
        }
      }

      return {
        success: true,
        authenticated: true,
        claims: req.user,
        user: userRecord || req.user
      };
    } catch (e) {
      fastify.log.error(e);
      return reply.status(500).send({ success: false, error: e.message });
    }
  });

  // 8. Client Session Sync (graceful session acknowledgement with optional JWT validation)
  fastify.post('/auth/session', { preHandler: [jwtService.optionalAuthenticate] }, async (req, reply) => {
    try {
      const body = req.body || {};
      const phone = body.phone || req.user?.phone || '';
      const role = body.role || req.user?.role || 'customer';
      const name = body.name || req.user?.name || '';

      let legalCompliance = null;
      if (phone && role !== 'admin') {
        const legalCheck = await legalService.hasAcceptedActiveDocument({ phone, role });
        legalCompliance = {
          accepted: legalCheck.accepted,
          documentType: legalCheck.documentType,
          version: legalCheck.version || legalCheck.activeVersion,
          requiredVersion: legalCheck.requiredVersion || legalCheck.activeVersion,
          redirectUrl: legalCheck.redirectUrl || null
        };
      }
      return {
        success: true,
        recorded: Boolean(phone),
        role,
        name,
        user: req.user || null,
        legalCompliance
      };
    } catch (e) {
      fastify.log.error(e);
      return reply.status(500).send({ success: false, error: e.message });
    }
  });
}

module.exports = authRoutes;
