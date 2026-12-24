/**
 * Serverless API handler for Public Toilet Availability, Accessibility and
 * Maintenance Audit Network (#4317).
 *
 * Mounted at /api/public-toilet-audit-network via api/[...path].js:
 *   GET  /api/public-toilet-audit-network              Public catalog + live review overlay status (no PII)
 *   POST /api/public-toilet-audit-network/corrections  Rate-limited, zero-PII correction request queue
 *   GET  /api/public-toilet-audit-network/reviews      Maintainer-only (Clerk admin) review queue & corrections
 *   GET  /api/public-toilet-audit-network/audit        Maintainer-only append-only review audit trail
 *   POST /api/public-toilet-audit-network/review       Maintainer-only approve / correct / retire / reopen
 *
 * Security invariants:
 *  - Role comes strictly from verified Clerk JWT + server-fetched publicMetadata (`admin` / `citizen`).
 *  - Never infers privilege from email or display name.
 *  - Jurisdiction scoping enforced server-side when metadata restricts jurisdiction.
 *  - Public endpoints return sanitized records only — never citizen summaries, IPs, or staff contacts.
 *  - Optimistic concurrency (`expectedRevision`) prevents silent overwrite of concurrent reviews (409).
 *  - Rate limiting and single-flight dedup guard public submission endpoints.
 */

import { createHash, randomBytes } from 'node:crypto';
import { defaultVerifyApprovalActor } from './agent-approval-inbox.js';
import { getFirestoreAdmin } from '../firebaseAdmin.js';
import { createRateLimiter, createSingleFlight, clientKey } from '../abuseGuard.js';
import {
  TOILET_AUDIT_CATALOG_VERSION,
  TOILET_AUDIT_SCHEMA_VERSION,
  VERIFICATION_STATUS,
} from '../../../src/constants/toiletAuditNetwork.js';
import { TOILET_AUDIT_CATALOG_RECORDS } from '../../../src/data/toiletAuditNetworkCatalog.js';
import {
  getAuditCatalog,
  validateCorrectionPayload,
  validateReviewTransition,
} from '../../../src/services/toiletAuditNetworkEngine.js';

const REVIEWS_COLLECTION = 'publicToiletAuditReviews';
const CORRECTIONS_COLLECTION = 'publicToiletAuditCorrections';
const AUDIT_COLLECTION = 'publicToiletAuditLog';

const defaultRateLimiter = createRateLimiter({ limit: 10, windowMs: 60 * 1000 });
const defaultSingleFlight = createSingleFlight();

const pseudonymousReviewerRef = (actorId) => (
  `rev-${createHash('sha256').update(String(actorId || '')).digest('hex').slice(0, 12)}`
);

function parseBody(raw) {
  if (raw === undefined || raw === null || raw === '') return { value: {} };
  if (typeof raw === 'string') {
    if (raw.length > 16 * 1024) return { tooLarge: true };
    try {
      return { value: JSON.parse(raw) };
    } catch {
      return { invalidJson: true };
    }
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) return { invalidJson: true };
  if (JSON.stringify(raw).length > 16 * 1024) return { tooLarge: true };
  return { value: raw };
}

function getAction(req) {
  const rawUrl = String(req.url || '/');
  const pathname = rawUrl.split('?')[0];
  return pathname
    .replace(/^\/api\/(?:v\d+\/)?public-toilet-audit-network\/?/, '')
    .replace(/^\/+|\/+$/g, '');
}

function isJurisdictionPermitted(actorJurisdiction, record) {
  if (!actorJurisdiction || actorJurisdiction === '*') return true;
  const scope = String(actorJurisdiction).trim().toLowerCase();
  if (!scope) return false;
  const candidates = [
    record?.id,
    record?.jurisdictionCode,
    record?.jurisdiction?.state,
    record?.jurisdiction?.district,
    record?.jurisdiction?.municipality,
  ]
    .filter(Boolean)
    .map((v) => String(v).trim().toLowerCase());
  return candidates.includes(scope);
}

function makeReceiptCode(recordId, timestamp, summary = '') {
  const entropy = randomBytes(8).toString('hex');
  const digest = createHash('sha256')
    .update(`${recordId}|${timestamp}|${summary}|${entropy}|TOILET_AUDIT_CORRECTION`)
    .digest('hex')
    .toUpperCase();
  return `PTA-COR-${digest.slice(0, 4)}-${digest.slice(4, 8)}-${digest.slice(8, 12)}`;
}

export function createPublicToiletAuditNetworkHandler({
  verifyActor = defaultVerifyApprovalActor,
  getStore = getFirestoreAdmin,
  rateLimiter = defaultRateLimiter,
  singleFlight = defaultSingleFlight,
  catalogRecords = TOILET_AUDIT_CATALOG_RECORDS,
  now = () => new Date(),
} = {}) {
  return async function handler(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'application/json');

    const method = String(req.method || 'GET').toUpperCase();
    const action = getAction(req);
    const reply = (status, body) => res.status(status).json(body);

    try {
      // 1. Public GET /api/public-toilet-audit-network
      if (method === 'GET' && action === '') {
        let reviewOverlay = {};
        let liveReviewStatus = 'unavailable';

        try {
          const db = await getStore();
          if (db) {
            const refs = catalogRecords.map((row) => db.collection(REVIEWS_COLLECTION).doc(row.id));
            const docs = typeof db.getAll === 'function'
              ? await db.getAll(...refs)
              : await Promise.all(refs.map((r) => r.get()));
            docs.forEach((doc) => {
              if (doc && doc.exists) {
                const data = doc.data() || {};
                reviewOverlay[doc.id] = {
                  status: data.status,
                  revision: data.revision,
                  updatedAt: data.updatedAt,
                  lastVerifiedDate: data.lastVerifiedDate,
                  reason: data.reason,
                  reviewerRef: data.reviewerRef,
                };
              }
            });
            liveReviewStatus = 'connected';
          }
        } catch {
          liveReviewStatus = 'unavailable';
        }

        const currentTime = now();
        const records = getAuditCatalog({
          records: catalogRecords,
          reviewOverlay,
          now: currentTime,
        });

        return reply(200, {
          ok: true,
          service: 'public-toilet-audit-network',
          schemaVersion: TOILET_AUDIT_SCHEMA_VERSION,
          catalogVersion: TOILET_AUDIT_CATALOG_VERSION,
          liveReviewStatus,
          generatedAt: currentTime.toISOString(),
          records,
        });
      }

      // 2. Public POST /api/public-toilet-audit-network/corrections
      if (method === 'POST' && action === 'corrections') {
        const key = clientKey(req.headers || {});
        if (key) {
          const rate = rateLimiter.take(key);
          if (!rate.allowed) {
            res.setHeader('Retry-After', String(rate.retryAfterSeconds));
            return reply(429, {
              ok: false,
              error: 'Too many correction requests from this network. Please wait before trying again.',
              retryAfterSeconds: rate.retryAfterSeconds,
            });
          }
        }

        const parsed = parseBody(req.body);
        if (parsed.tooLarge) return reply(413, { ok: false, error: 'Request payload too large.' });
        if (parsed.invalidJson) return reply(400, { ok: false, error: 'Invalid JSON request body.' });

        const validation = validateCorrectionPayload(parsed.value, catalogRecords);
        if (!validation.valid) {
          return reply(400, { ok: false, error: 'Validation failed.', errors: validation.errors });
        }

        const db = await getStore();
        if (!db) {
          return reply(503, {
            ok: false,
            error: 'Correction queue storage is currently unavailable. Your request was NOT submitted.',
          });
        }

        const dedupKey = `corr:${validation.sanitized.recordId}:${validation.sanitized.reasonCode}:${createHash('sha256').update(validation.sanitized.summary).digest('hex').slice(0, 16)}`;
        const result = await singleFlight.run(dedupKey, async () => {
          const timestamp = now().toISOString();
          const receiptCode = makeReceiptCode(
            validation.sanitized.recordId,
            timestamp,
            validation.sanitized.summary,
          );
          const entry = {
            receiptCode,
            recordId: validation.sanitized.recordId,
            reasonCode: validation.sanitized.reasonCode,
            summary: validation.sanitized.summary,
            referenceUrl: validation.sanitized.referenceUrl || null,
            status: 'pending_review',
            submittedAt: timestamp,
            schemaVersion: TOILET_AUDIT_SCHEMA_VERSION,
          };
          await db.collection(CORRECTIONS_COLLECTION).doc(receiptCode).set(entry);
          return entry;
        });

        return reply(201, {
          ok: true,
          receiptCode: result.receiptCode,
          status: result.status,
          submittedAt: result.submittedAt,
          message: 'Correction queued for Civic Help Setu maintainer review. This does NOT submit a complaint to any government authority.',
        });
      }

      // 3. Maintainer-only endpoints: enforce Clerk JWT + server-side `admin` role
      if (
        (method === 'GET' && (action === 'reviews' || action === 'audit'))
        || (method === 'POST' && action === 'review')
      ) {
        const actor = await verifyActor(req);
        if (!actor || !actor.ok) {
          return reply(actor?.status || 401, {
            ok: false,
            error: actor?.error || 'Authentication required.',
          });
        }
        if (actor.role !== 'admin') {
          return reply(403, {
            ok: false,
            error: 'Maintainer permission (admin role in Clerk publicMetadata) is required.',
          });
        }

        const db = await getStore();
        if (!db) {
          return reply(503, { ok: false, error: 'Review database is unavailable.' });
        }

        if (method === 'GET' && action === 'reviews') {
          const [reviewsSnap, correctionsSnap] = await Promise.all([
            db.collection(REVIEWS_COLLECTION).get(),
            db.collection(CORRECTIONS_COLLECTION).get(),
          ]);
          const reviewOverlay = {};
          reviewsSnap.forEach((doc) => {
            reviewOverlay[doc.id] = doc.data();
          });

          const permittedCatalog = catalogRecords
            .filter((rec) => isJurisdictionPermitted(actor.jurisdiction, rec));
          const records = getAuditCatalog({
            records: permittedCatalog,
            reviewOverlay,
            now: now(),
          });
          const permittedIds = new Set(permittedCatalog.map((r) => r.id));

          const corrections = [];
          correctionsSnap.forEach((doc) => {
            const data = doc.data();
            if (permittedIds.has(data.recordId)) corrections.push(data);
          });
          corrections.sort((a, b) => String(b.submittedAt || '').localeCompare(String(a.submittedAt || '')));

          return reply(200, {
            ok: true,
            reviewerRef: pseudonymousReviewerRef(actor.actorId),
            jurisdiction: actor.jurisdiction || '*',
            records,
            pendingCorrections: corrections.filter((c) => c.status === 'pending_review'),
          });
        }

        if (method === 'GET' && action === 'audit') {
          const snap = await db.collection(AUDIT_COLLECTION).get();
          const entries = [];
          snap.forEach((doc) => entries.push(doc.data()));
          entries.sort((a, b) => String(b.timestamp || '').localeCompare(String(a.timestamp || '')));
          return reply(200, {
            ok: true,
            entries: entries.slice(0, 100),
          });
        }

        if (method === 'POST' && action === 'review') {
          const parsed = parseBody(req.body);
          if (parsed.tooLarge) return reply(413, { ok: false, error: 'Request payload too large.' });
          if (parsed.invalidJson) return reply(400, { ok: false, error: 'Invalid JSON request body.' });

          const body = parsed.value || {};
          const recordId = typeof body.recordId === 'string' ? body.recordId.trim() : '';
          const catalogRecord = catalogRecords.find((r) => r.id === recordId);
          if (!catalogRecord) {
            return reply(404, { ok: false, error: 'Audit catalog record not found.' });
          }

          if (!isJurisdictionPermitted(actor.jurisdiction, catalogRecord)) {
            return reply(403, {
              ok: false,
              error: `Your maintainer jurisdiction (${actor.jurisdiction}) does not cover ${recordId}.`,
            });
          }

          const reviewRef = db.collection(REVIEWS_COLLECTION).doc(recordId);
          const currentTime = now();
          const timestamp = currentTime.toISOString();
          const reviewerRef = pseudonymousReviewerRef(actor.actorId);

          const outcome = await db.runTransaction(async (tx) => {
            const snap = await tx.get(reviewRef);
            const current = snap.exists ? snap.data() : null;
            const currentStatus = current?.status || catalogRecord.verificationStatus || VERIFICATION_STATUS.UNVERIFIED;
            const currentRevision = Number.isInteger(current?.revision) ? current.revision : 1;

            if (body.expectedRevision !== undefined && Number(body.expectedRevision) !== currentRevision) {
              return { conflict: true, currentRevision };
            }

            const transition = validateReviewTransition({
              currentStatus,
              action: body.action,
              reason: body.reason,
              lastVerifiedDate: body.lastVerifiedDate ?? null,
              now: currentTime,
            });
            if (!transition.valid) {
              return { invalid: true, errors: transition.errors };
            }

            const nextRevision = currentRevision + 1;
            const nextReviewDoc = {
              recordId,
              status: transition.nextStatus,
              revision: nextRevision,
              reason: transition.sanitizedReason,
              reviewerRef,
              reviewerRole: actor.role,
              updatedAt: timestamp,
              lastVerifiedDate: transition.sanitizedLastVerifiedDate
                || current?.lastVerifiedDate
                || catalogRecord.source?.lastVerifiedDate
                || null,
            };

            const auditId = `aud-${recordId}-${nextRevision}-${currentTime.getTime()}`;
            const auditEntry = {
              auditId,
              recordId,
              action: body.action,
              previousStatus: currentStatus,
              nextStatus: transition.nextStatus,
              previousRevision: currentRevision,
              nextRevision,
              reason: transition.sanitizedReason,
              reviewerRef,
              reviewerRole: actor.role,
              jurisdiction: catalogRecord.jurisdictionCode,
              timestamp,
            };

            tx.set(reviewRef, nextReviewDoc);
            tx.set(db.collection(AUDIT_COLLECTION).doc(auditId), auditEntry);

            return { ok: true, review: nextReviewDoc, auditEntry };
          });

          if (outcome.conflict) {
            return reply(409, {
              ok: false,
              error: `Conflict: record was updated concurrently (current revision ${outcome.currentRevision}). Reload and retry.`,
              currentRevision: outcome.currentRevision,
            });
          }
          if (outcome.invalid) {
            return reply(400, { ok: false, error: 'Invalid review transition.', errors: outcome.errors });
          }

          return reply(200, outcome);
        }
      }

      if (action === '' || action === 'corrections' || action === 'reviews' || action === 'audit' || action === 'review') {
        res.setHeader('Allow', 'GET, POST');
        return reply(405, { ok: false, error: 'Method not allowed.' });
      }

      return reply(404, { ok: false, error: 'Route not found.' });
    } catch {
      return reply(500, { ok: false, error: 'Internal server error handling toilet audit request.' });
    }
  };
}

export default createPublicToiletAuditNetworkHandler();
