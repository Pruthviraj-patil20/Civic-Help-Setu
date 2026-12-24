import { describe, it, expect } from 'vitest';
import {
  AUTHORITY_LEVELS,
  AUDIT_DIMENSIONS,
  FRESHNESS_TIERS,
  REVIEW_ACTIONS,
  SORT_OPTIONS,
  TOILET_AUDIT_SCHEMA_VERSION,
  VERIFICATION_STATUS,
} from '../constants/toiletAuditNetwork.js';
import { TOILET_AUDIT_CATALOG_RECORDS } from '../data/toiletAuditNetworkCatalog.js';
import {
  FIXTURE_CONFLICTING_RECORD,
  FIXTURE_DUPLICATE_ID_RECORD,
  FIXTURE_FUTURE_VERIFIED_DATE_RECORD,
  FIXTURE_INVALID_CALENDAR_DATE_RECORD,
  FIXTURE_INVALID_URL_AND_JURISDICTION_RECORD,
  FIXTURE_MISSING_FIELDS_RECORD,
  FIXTURE_NEAR_DUPLICATE_FACILITY_RECORD,
  FIXTURE_PII_PAYLOADS,
  FIXTURE_PUB_AFTER_VERIFIED_RECORD,
  FIXTURE_STALE_RECORD,
  FIXTURE_UNAVAILABLE_AUTHORITY_QUERY,
  FIXTURE_VALID_RECORD,
} from '../data/toiletAuditFixtures.js';
import { SEED_PUBLIC_TOILETS } from '../data/publicToilets.js';
import {
  STABLE_ID_REGEX,
  buildEditableAuditSummary,
  detectSensitiveContent,
  evaluateRecordFreshness,
  getAuditCatalog,
  importAuditRecordBatch,
  mapWorkflowToAuthorities,
  migrateV1FacilityToV2AuditRecord,
  parseStrictIsoDate,
  projectPublicAuditRecord,
  searchAuditRecords,
  validateAuditRecord,
  validateCorrectionPayload,
  validateReviewTransition,
} from './toiletAuditNetworkEngine.js';

const NOW = new Date('2026-12-24T12:00:00Z');

describe('toiletAuditNetworkEngine (#4317)', () => {
  it('validates every record in the bundled multi-state catalog with zero duplicates', () => {
    const ids = new Set();
    for (const record of TOILET_AUDIT_CATALOG_RECORDS) {
      const validation = validateAuditRecord(record, { now: NOW });
      expect(validation.errors, `${record.id}: ${validation.errors.join('; ')}`).toEqual([]);
      expect(validation.valid).toBe(true);
      expect(STABLE_ID_REGEX.test(record.id)).toBe(true);
      expect(ids.has(record.id)).toBe(false);
      ids.add(record.id);
      // Separate arrays for official requirements, explanatory tips, user observations, maintainer notes
      expect(Array.isArray(record.officialRequirements)).toBe(true);
      expect(Array.isArray(record.explanatoryTips)).toBe(true);
      expect(Array.isArray(record.userObservations)).toBe(true);
      expect(Array.isArray(record.maintainerNotes)).toBe(true);
    }
  });

  it('rejects missing fields, impossible dates, future dates, pub > verified, bad URLs, and invalid jurisdictions', () => {
    expect(validateAuditRecord(FIXTURE_VALID_RECORD, { now: NOW }).valid).toBe(true);

    const missing = validateAuditRecord(FIXTURE_MISSING_FIELDS_RECORD, { now: NOW });
    expect(missing.valid).toBe(false);
    expect(missing.errors.some((e) => e.includes('jurisdiction'))).toBe(true);
    expect(missing.errors.some((e) => e.includes('source.url'))).toBe(true);

    const badDate = validateAuditRecord(FIXTURE_INVALID_CALENDAR_DATE_RECORD, { now: NOW });
    expect(badDate.valid).toBe(false);
    expect(badDate.errors.some((e) => e.includes('lastVerifiedDate'))).toBe(true);
    expect(badDate.errors.some((e) => e.includes('publicationDate'))).toBe(true);

    const futureDate = validateAuditRecord(FIXTURE_FUTURE_VERIFIED_DATE_RECORD, { now: NOW });
    expect(futureDate.valid).toBe(false);
    expect(futureDate.errors.some((e) => e.includes('future'))).toBe(true);

    const pubAfter = validateAuditRecord(FIXTURE_PUB_AFTER_VERIFIED_RECORD, { now: NOW });
    expect(pubAfter.valid).toBe(false);
    expect(pubAfter.errors.some((e) => e.includes('later than'))).toBe(true);

    const badUrl = validateAuditRecord(FIXTURE_INVALID_URL_AND_JURISDICTION_RECORD, { now: NOW });
    expect(badUrl.valid).toBe(false);
    expect(badUrl.errors.some((e) => e.includes('authorityLevel'))).toBe(true);
    expect(badUrl.errors.some((e) => e.includes('jurisdictionCode'))).toBe(true);
    expect(badUrl.errors.some((e) => e.includes('http(s)'))).toBe(true);

    expect(parseStrictIsoDate('2026-02-28')).not.toBeNull();
    expect(parseStrictIsoDate('2026-02-29')).toBeNull();
  });

  it('enforces configurable freshness intervals and prevents stale or conflicting records from presenting as current verified facts', () => {
    const staleEval = evaluateRecordFreshness(FIXTURE_STALE_RECORD, { now: NOW });
    expect(staleEval.isStale).toBe(true);
    expect(staleEval.canPresentAsCurrentVerified).toBe(false);

    // Override interval to 365 days -> no longer stale under custom config
    const customEval = evaluateRecordFreshness(FIXTURE_STALE_RECORD, {
      now: NOW,
      intervalsDays: { [FRESHNESS_TIERS.LIVE_STATUS]: 365 },
    });
    expect(customEval.isStale).toBe(false);
    expect(customEval.canPresentAsCurrentVerified).toBe(true);

    const conflictEval = evaluateRecordFreshness(FIXTURE_CONFLICTING_RECORD, { now: NOW });
    expect(conflictEval.canPresentAsCurrentVerified).toBe(false);
    expect(conflictEval.reason).toContain('Conflicting');

    const futureEval = evaluateRecordFreshness(FIXTURE_FUTURE_VERIFIED_DATE_RECORD, { now: NOW });
    expect(futureEval.isFutureDated).toBe(true);
    expect(futureEval.canPresentAsCurrentVerified).toBe(false);
  });

  it('prevents duplicate IDs and near-duplicate facilities during batch imports', () => {
    const batch = importAuditRecordBatch(
      TOILET_AUDIT_CATALOG_RECORDS,
      [
        FIXTURE_VALID_RECORD,
        FIXTURE_DUPLICATE_ID_RECORD,
        FIXTURE_NEAR_DUPLICATE_FACILITY_RECORD,
        FIXTURE_MISSING_FIELDS_RECORD,
      ],
      { now: NOW },
    );

    expect(batch.accepted).toHaveLength(1);
    expect(batch.accepted[0].id).toBe(FIXTURE_VALID_RECORD.id);
    expect(batch.rejected).toHaveLength(3);
    expect(batch.rejected.map((r) => r.reason)).toEqual(
      expect.arrayContaining(['duplicate_id', 'near_duplicate_facility', 'validation_failed']),
    );
  });

  it('migrates legacy v1 facilities to v2 audit records without guessing missing source URLs or publication dates', () => {
    const migrated = migrateV1FacilityToV2AuditRecord(SEED_PUBLIC_TOILETS[0]);
    expect(migrated.schemaVersion).toBe(TOILET_AUDIT_SCHEMA_VERSION);
    expect(migrated.migratedFromSchemaVersion).toBe(1);
    expect(migrated.source.publicationDate).toBeNull();
    expect(migrated.verificationStatus).toBe(VERIFICATION_STATUS.NEEDS_VERIFICATION);
  });

  it('maps workflow steps across all five authority levels and highlights active dimension', () => {
    const steps = mapWorkflowToAuthorities(AUDIT_DIMENSIONS.ACCESSIBILITY);
    const levels = new Set(steps.map((s) => s.authorityLevel));
    expect(levels.has(AUTHORITY_LEVELS.CENTRAL)).toBe(true);
    expect(levels.has(AUTHORITY_LEVELS.STATE)).toBe(true);
    expect(levels.has(AUTHORITY_LEVELS.DISTRICT)).toBe(true);
    expect(levels.has(AUTHORITY_LEVELS.MUNICIPAL)).toBe(true);
    expect(levels.has(AUTHORITY_LEVELS.INSTITUTIONAL)).toBe(true);
    expect(steps.some((s) => s.highlighted)).toBe(true);
  });

  it('supports plain-language, authority, location, category, and ID search with match explanations and unavailable authority fallback', () => {
    const catalog = getAuditCatalog({ now: NOW });

    const byId = searchAuditRecords(catalog, { query: 'PTA-IN-MOHUA-001', now: NOW });
    expect(byId[0].record.id).toBe('PTA-IN-MOHUA-001');
    expect(byId[0].matchedFields).toContain('id (exact)');
    expect(byId[0].matchDisclaimer).toContain('does not confirm');

    const byPhrase = searchAuditRecords(catalog, { query: 'wheelchair ramp', state: 'Karnataka', now: NOW });
    expect(byPhrase.length).toBeGreaterThan(0);
    expect(byPhrase.every((r) => r.record.jurisdiction.state === 'Karnataka')).toBe(true);

    const staleOnly = searchAuditRecords(catalog, { freshnessFilter: 'stale_only', now: NOW });
    expect(staleOnly.some((r) => r.record.id === 'PTA-MH-BMC-001')).toBe(true);

    const verifiedOnly = searchAuditRecords(catalog, { freshnessFilter: 'current_verified', now: NOW });
    expect(verifiedOnly.some((r) => r.record.id === 'PTA-MH-BMC-001')).toBe(false);
    expect(verifiedOnly.some((r) => r.record.id === 'PTA-KA-BBMP-001')).toBe(false);

    const unavailable = searchAuditRecords(catalog, {
      query: FIXTURE_UNAVAILABLE_AUTHORITY_QUERY.query,
      state: FIXTURE_UNAVAILABLE_AUTHORITY_QUERY.state,
      now: NOW,
    });
    expect(unavailable).toHaveLength(0);

    const sortedId = searchAuditRecords(catalog, { sortBy: SORT_OPTIONS.ID_ASC, now: NOW });
    expect(sortedId[0].record.id.localeCompare(sortedId[1].record.id)).toBeLessThanOrEqual(0);
  });

  it('strips internal/private fields in public projections and rejects PII payloads', () => {
    const raw = {
      ...FIXTURE_VALID_RECORD,
      internalNotes: 'secret',
      privateStaffContacts: ['9999999999'],
      reporterName: 'Alice',
      userLocationHistory: [{ lat: 12, lng: 77 }],
    };
    const projected = projectPublicAuditRecord(raw, { now: NOW });
    expect(projected.internalNotes).toBeUndefined();
    expect(projected.privateStaffContacts).toBeUndefined();
    expect(projected.reporterName).toBeUndefined();
    expect(projected.userLocationHistory).toBeUndefined();

    for (const sample of FIXTURE_PII_PAYLOADS) {
      expect(detectSensitiveContent(sample).length, `Expected PII hit for: ${sample}`).toBeGreaterThan(0);
    }
  });

  it('validates zero-PII corrections, review transitions, and editable summary provenance', () => {
    expect(validateCorrectionPayload({
      recordId: 'PTA-KA-BBMP-001',
      reasonCode: 'conflicting_official_circular',
      summary: 'Portal notice shows updated municipal complaint destination link.',
      referenceUrl: 'https://bbmp.gov.in/',
    }).valid).toBe(true);

    expect(validateCorrectionPayload({
      recordId: 'PTA-KA-BBMP-001',
      reasonCode: 'stale_source_url',
      summary: 'Call me at 9876543210 for updated portal link please.',
    }).valid).toBe(false);

    expect(validateCorrectionPayload({
      recordId: 'PTA-KA-BBMP-001',
      reasonCode: 'stale_source_url',
      summary: 'Valid factual summary text here',
      website_trap: 'spam',
    }).valid).toBe(false);

    expect(validateReviewTransition({
      currentStatus: VERIFICATION_STATUS.VERIFIED,
      action: REVIEW_ACTIONS.APPROVE,
      reason: 'Already verified record.',
    }).valid).toBe(false);

    expect(validateReviewTransition({
      currentStatus: VERIFICATION_STATUS.CONFLICTING,
      action: REVIEW_ACTIONS.APPROVE,
      reason: 'Confirmed active portal URL directly on official municipal notice.',
      lastVerifiedDate: '2026-12-20',
      now: NOW,
    }).nextStatus).toBe(VERIFICATION_STATUS.VERIFIED);

    expect(validateReviewTransition({
      currentStatus: VERIFICATION_STATUS.CONFLICTING,
      action: REVIEW_ACTIONS.APPROVE,
      reason: 'Testing future verified date rejection with injected clock.',
      lastVerifiedDate: '2026-12-25',
      now: NOW,
    }).valid).toBe(false);

    const catalog = getAuditCatalog({ now: NOW });
    const summary = buildEditableAuditSummary({
      record: catalog.find((r) => r.id === 'PTA-IN-MOHUA-001'),
      issueCategory: AUDIT_DIMENSIONS.WATER,
      observationDate: '2026-12-24',
      checkedItems: ['chk-water-running'],
      observationNotes: 'Tap in stall 1 had no water pressure at 10:00.',
      evidenceInventory: [{ sanitizedName: 'sanitized-evidence.jpg', mimeType: 'image/jpeg', byteLength: 2048, metadataNotice: 'EXIF stripped locally.' }],
      now: NOW,
    });
    expect(summary).toContain('NOT been submitted');
    expect(summary).toContain('PTA-IN-MOHUA-001');
    expect(summary).toContain('https://sbmurban.org/');
    expect(summary).toContain('sanitized-evidence.jpg');
    expect(summary).toContain('Water & handwashing');
  });
});
