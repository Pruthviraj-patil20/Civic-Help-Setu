import { describe, it, expect } from 'vitest';
import { createPublicToiletAuditNetworkHandler } from '../api/_lib/handlers/public-toilet-audit-network.js';
import { createRateLimiter } from '../api/_lib/abuseGuard.js';
import { REVIEW_ACTIONS } from '../src/constants/toiletAuditNetwork.js';

function createMemoryFirestore() {
  const collections = new Map();
  const ensureCol = (name) => {
    if (!collections.has(name)) collections.set(name, new Map());
    return collections.get(name);
  };
  const makeRef = (colName, docId) => ({
    id: docId,
    async get() {
      const col = ensureCol(colName);
      return { id: docId, exists: col.has(docId), data: () => col.get(docId) };
    },
    async set(data) {
      ensureCol(colName).set(docId, data);
    },
  });
  return {
    collections,
    collection(name) {
      return {
        doc: (id) => makeRef(name, id),
        async get() {
          const docs = [];
          for (const [id, data] of ensureCol(name).entries()) {
            docs.push({ id, exists: true, data: () => data });
          }
          return {
            forEach(cb) {
              docs.forEach(cb);
            },
          };
        },
      };
    },
    async getAll(...refs) {
      return Promise.all(refs.map((r) => r.get()));
    },
    async runTransaction(fn) {
      const tx = {
        get: (ref) => ref.get(),
        set: (ref, data) => ref.set(data),
      };
      return fn(tx);
    },
  };
}

function makeRes() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(k, v) { this.headers[k] = v; },
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
  };
}

describe('public-toilet-audit-network API handler (#4317)', () => {
  it('returns public catalog with live overlay status on GET (and degrades cleanly to unavailable when DB missing)', async () => {
    const db = createMemoryFirestore();
    const handler = createPublicToiletAuditNetworkHandler({ getStore: async () => db });
    const res = makeRes();
    await handler({ method: 'GET', url: '/api/public-toilet-audit-network', headers: {} }, res);
    expect(res.statusCode).toBe(200);
    expect(res.body.liveReviewStatus).toBe('connected');
    expect(res.body.records.length).toBe(12);

    const noDbHandler = createPublicToiletAuditNetworkHandler({ getStore: async () => null });
    const partialRes = makeRes();
    await noDbHandler({ method: 'GET', url: '/api/public-toilet-audit-network', headers: {} }, partialRes);
    expect(partialRes.statusCode).toBe(200);
    expect(partialRes.body.liveReviewStatus).toBe('unavailable');
    expect(partialRes.body.records.length).toBe(12);
  });

  it('validates, rate-limits, and queues zero-PII corrections', async () => {
    const db = createMemoryFirestore();
    const handler = createPublicToiletAuditNetworkHandler({
      getStore: async () => db,
      rateLimiter: createRateLimiter({ limit: 2, windowMs: 60000 }),
      now: () => new Date('2026-12-24T12:00:00.000Z'),
    });

    // Reject PII
    const piiRes = makeRes();
    await handler({
      method: 'POST',
      url: '/api/public-toilet-audit-network/corrections',
      headers: { 'x-vercel-forwarded-for': '10.0.0.1' },
      body: {
        recordId: 'PTA-KA-BBMP-001',
        reasonCode: 'stale_source_url',
        summary: 'Call me on 9876543210 about the new URL.',
      },
    }, piiRes);
    expect(piiRes.statusCode).toBe(400);

    // Valid correction #1
    const okRes = makeRes();
    await handler({
      method: 'POST',
      url: '/api/public-toilet-audit-network/corrections',
      headers: { 'x-vercel-forwarded-for': '10.0.0.1' },
      body: {
        recordId: 'PTA-KA-BBMP-001',
        reasonCode: 'conflicting_official_circular',
        summary: 'Portal notice links to updated municipal complaint portal URL.',
        referenceUrl: 'https://bbmp.gov.in/',
      },
    }, okRes);
    expect(okRes.statusCode).toBe(201);
    expect(okRes.body.receiptCode).toMatch(/^PTA-COR-[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{4}$/);
    expect(okRes.body.message).toContain('does NOT submit');

    // Rate limit 3rd call from same trusted IP
    const rlRes = makeRes();
    await handler({
      method: 'POST',
      url: '/api/public-toilet-audit-network/corrections',
      headers: { 'x-vercel-forwarded-for': '10.0.0.1' },
      body: {
        recordId: 'PTA-KA-BBMP-001',
        reasonCode: 'stale_source_url',
        summary: 'Another valid factual note about URL.',
      },
    }, rlRes);
    expect(rlRes.statusCode).toBe(429);
    expect(rlRes.headers['Retry-After']).toBeDefined();

    // Missing trusted Vercel headers must NOT share an "unknown" bucket or collide at same timestamp
    const noHeader1 = makeRes();
    await handler({
      method: 'POST',
      url: '/api/public-toilet-audit-network/corrections',
      headers: {},
      body: {
        recordId: 'PTA-KA-BBMP-001',
        reasonCode: 'stale_source_url',
        summary: 'First same-millisecond correction without edge header.',
      },
    }, noHeader1);
    const noHeader2 = makeRes();
    await handler({
      method: 'POST',
      url: '/api/public-toilet-audit-network/corrections',
      headers: { 'x-forwarded-for': '203.0.113.5' },
      body: {
        recordId: 'PTA-KA-BBMP-001',
        reasonCode: 'incorrect_hours_or_status',
        summary: 'Second same-millisecond correction with untrusted header.',
      },
    }, noHeader2);
    expect(noHeader1.statusCode).toBe(201);
    expect(noHeader2.statusCode).toBe(201);
    expect(noHeader2.body.receiptCode).not.toBe(noHeader1.body.receiptCode);
    expect(noHeader1.body.receiptCode).not.toBe(okRes.body.receiptCode);
    expect(db.collections.get('publicToiletAuditCorrections').size).toBe(3);
  });

  it('enforces server-side RBAC, jurisdiction scope, optimistic concurrency (409), and audit logging', async () => {
    const db = createMemoryFirestore();
    const actors = {
      citizenAdminEmail: { ok: true, actorId: 'user_cit', role: 'citizen', jurisdiction: '*', email: 'admin@civic.gov.in' },
      scopedAdmin: { ok: true, actorId: 'user_mh', role: 'admin', jurisdiction: 'IN-MH-BMC' },
      globalAdmin: { ok: true, actorId: 'user_global', role: 'admin', jurisdiction: '*' },
    };

    const handler = createPublicToiletAuditNetworkHandler({
      getStore: async () => db,
      now: () => new Date('2026-12-24T12:00:00.000Z'),
      verifyActor: async (req) => {
        const key = req.headers?.authorization?.replace('Bearer ', '');
        if (!key || !actors[key]) return { ok: false, status: 401, error: 'Authentication required.' };
        return actors[key];
      },
    });

    // Unauthenticated -> 401
    const unauth = makeRes();
    await handler({ method: 'GET', url: '/api/public-toilet-audit-network/reviews', headers: {} }, unauth);
    expect(unauth.statusCode).toBe(401);

    // Citizen with admin@ email -> 403
    const forbidden = makeRes();
    await handler({
      method: 'GET',
      url: '/api/public-toilet-audit-network/reviews',
      headers: { authorization: 'Bearer citizenAdminEmail' },
    }, forbidden);
    expect(forbidden.statusCode).toBe(403);

    // Scoped admin cannot review another jurisdiction -> 403
    const wrongJurisdiction = makeRes();
    await handler({
      method: 'POST',
      url: '/api/public-toilet-audit-network/review',
      headers: { authorization: 'Bearer scopedAdmin' },
      body: {
        recordId: 'PTA-KA-BBMP-001',
        action: REVIEW_ACTIONS.APPROVE,
        reason: 'Trying to approve Bengaluru from Mumbai scope.',
        expectedRevision: 1,
      },
    }, wrongJurisdiction);
    expect(wrongJurisdiction.statusCode).toBe(403);

    // Future lastVerifiedDate relative to injected handler clock -> 400
    const futureRes = makeRes();
    await handler({
      method: 'POST',
      url: '/api/public-toilet-audit-network/review',
      headers: { authorization: 'Bearer globalAdmin' },
      body: {
        recordId: 'PTA-KA-BBMP-001',
        action: REVIEW_ACTIONS.APPROVE,
        reason: 'Testing injected clock future-date rejection.',
        lastVerifiedDate: '2026-12-25',
        expectedRevision: 1,
      },
    }, futureRes);
    expect(futureRes.statusCode).toBe(400);

    // Global admin approves conflicting BBMP record -> 200 rev 2 + audit entry
    const approved = makeRes();
    await handler({
      method: 'POST',
      url: '/api/public-toilet-audit-network/review',
      headers: { authorization: 'Bearer globalAdmin' },
      body: {
        recordId: 'PTA-KA-BBMP-001',
        action: REVIEW_ACTIONS.APPROVE,
        reason: 'Verified active municipal portal URL from published circular.',
        lastVerifiedDate: '2026-12-20',
        expectedRevision: 1,
      },
    }, approved);
    expect(approved.statusCode).toBe(200);
    expect(approved.body.review.revision).toBe(2);
    expect(approved.body.auditEntry.reviewerRef).toMatch(/^rev-[a-f0-9]{12}$/);

    // Stale expectedRevision -> 409 conflict
    const conflict = makeRes();
    await handler({
      method: 'POST',
      url: '/api/public-toilet-audit-network/review',
      headers: { authorization: 'Bearer globalAdmin' },
      body: {
        recordId: 'PTA-KA-BBMP-001',
        action: REVIEW_ACTIONS.MARK_NEEDS_CORRECTION,
        reason: 'Stale client revision attempt.',
        expectedRevision: 1,
      },
    }, conflict);
    expect(conflict.statusCode).toBe(409);

    // Audit trail returns pseudonymous record change
    const audit = makeRes();
    await handler({
      method: 'GET',
      url: '/api/public-toilet-audit-network/audit',
      headers: { authorization: 'Bearer globalAdmin' },
    }, audit);
    expect(audit.statusCode).toBe(200);
    expect(audit.body.entries).toHaveLength(1);
    expect(audit.body.entries[0].recordId).toBe('PTA-KA-BBMP-001');
  });
});
