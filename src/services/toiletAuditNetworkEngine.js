/**
 * Pure domain engine for the Public Toilet Availability, Accessibility
 * and Maintenance Audit Network (#4317).
 *
 * Shared cleanly between browser UI and Node ESM serverless handlers.
 * No DOM imports, no network calls, no silent guessing.
 */

import {
  ALLOWED_REVIEW_TRANSITIONS,
  AUDIT_CHECKLIST_ITEMS,
  AUDIT_DIMENSIONS,
  AUDIT_DIMENSION_LABELS,
  AUTHORITY_LEVELS,
  CORRECTION_REASONS,
  DEFAULT_FRESHNESS_INTERVALS_DAYS,
  FIELD_DATA_STATUS,
  FRESHNESS_TIERS,
  RECORD_TYPES,
  REVIEW_ACTIONS,
  SEARCH_CATEGORIES,
  SENSITIVE_PATTERNS,
  SORT_OPTIONS,
  TOILET_AUDIT_SCHEMA_VERSION,
  VALID_JURISDICTION_CODES,
  VERIFICATION_STATUS,
  WORKFLOW_AUTHORITY_STEPS,
} from '../constants/toiletAuditNetwork.js';
import { TOILET_AUDIT_CATALOG_RECORDS } from '../data/toiletAuditNetworkCatalog.js';
import { safeHttpUrl, sanitizePlainText } from '../utils/safeContent.js';

export const STABLE_ID_REGEX = /^PTA-[A-Z0-9]+-[A-Z0-9]+-\d{3}$/;
const ISO_DATE_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

const PRIVATE_KEYS = Object.freeze([
  'internalNotes',
  'privateStaffContacts',
  'contractorContractId',
  'auditAccessToken',
  'reporterName',
  'reporterEmail',
  'reporterPhone',
  'reporterId',
  'reporterUserId',
  'reporterIp',
  'reporterIdentity',
  'userLocationHistory',
  'reporterLocationHistory',
  'deviceInfo',
  'caseFile',
  'rawBytes',
]);

const normalizeText = (value) => (
  typeof value === 'string'
    ? value.trim().toLowerCase().replace(/\s+/g, ' ')
    : ''
);

const normalizeFacilityName = (value) => normalizeText(value)
  .replace(/[^a-z0-9\s]/g, ' ')
  .replace(/\b(public|toilet|toilets|complex|restroom|restrooms|washroom|washrooms|convenience|facility)\b/g, ' ')
  .replace(/\s+/g, ' ')
  .trim();

/**
 * Parses a strict YYYY-MM-DD calendar date (rejecting e.g. 2026-02-30).
 */
export function parseStrictIsoDate(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  const match = ISO_DATE_REGEX.exec(trimmed);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year
    || date.getUTCMonth() !== month - 1
    || date.getUTCDate() !== day
  ) {
    return null;
  }
  return date;
}

/**
 * Checks whether free text contains PII or credentials that must never be stored
 * or published in public notes or correction requests.
 */
export function detectSensitiveContent(text) {
  if (typeof text !== 'string' || !text.trim()) return [];
  const hits = [];
  for (const pattern of SENSITIVE_PATTERNS) {
    if (pattern.regex.test(text)) {
      hits.push({ id: pattern.id, label: pattern.label });
    }
  }
  return hits;
}

/**
 * Evaluates source freshness against configurable volatility-based intervals.
 * Prevents stale, missing-date, or future-dated records from being presented
 * as current verified facts.
 */
export function evaluateRecordFreshness(
  record,
  { now = new Date(), intervalsDays = DEFAULT_FRESHNESS_INTERVALS_DAYS } = {},
) {
  const tier = record?.freshnessTier || FRESHNESS_TIERS.MUNICIPAL_DIRECTORY;
  const mergedIntervals = {
    ...DEFAULT_FRESHNESS_INTERVALS_DAYS,
    ...(intervalsDays && typeof intervalsDays === 'object' ? intervalsDays : {}),
  };
  const rawMaxAge = Number(mergedIntervals[tier]);
  const maxAgeDays = Number.isFinite(rawMaxAge) && rawMaxAge > 0
    ? rawMaxAge
    : DEFAULT_FRESHNESS_INTERVALS_DAYS[FRESHNESS_TIERS.MUNICIPAL_DIRECTORY];

  const nowDate = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const todayUtc = Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), nowDate.getUTCDate());

  const verifiedRaw = record?.source?.lastVerifiedDate;
  const parsedVerified = parseStrictIsoDate(verifiedRaw);
  const status = record?.verificationStatus;

  if (!parsedVerified) {
    return {
      freshnessTier: tier,
      maxAgeDays,
      ageDays: null,
      isStale: true,
      isFutureDated: false,
      reason: 'Missing or invalid last-verified date.',
      canPresentAsCurrentVerified: false,
    };
  }

  const ageDays = Math.floor((todayUtc - parsedVerified.getTime()) / MS_PER_DAY);
  if (ageDays < 0) {
    return {
      freshnessTier: tier,
      maxAgeDays,
      ageDays,
      isStale: true,
      isFutureDated: true,
      reason: `Last-verified date (${verifiedRaw}) is in the future and rejected.`,
      canPresentAsCurrentVerified: false,
    };
  }

  const isStale = ageDays > maxAgeDays;
  const statusAllowsVerified = status === VERIFICATION_STATUS.VERIFIED;
  const canPresentAsCurrentVerified = !isStale && statusAllowsVerified;

  let reason = `Verified ${ageDays} day${ageDays === 1 ? '' : 's'} ago (within ${maxAgeDays}-day ${tier} interval).`;
  if (status === VERIFICATION_STATUS.RETIRED) {
    reason = 'Record is retired and must not be used as current verified guidance.';
  } else if (status === VERIFICATION_STATUS.CONFLICTING) {
    reason = 'Conflicting details exist across official sources; confirm directly with the issuing authority.';
  } else if (status === VERIFICATION_STATUS.UNVERIFIED) {
    reason = 'Record has not been verified from an authoritative source.';
  } else if (status === VERIFICATION_STATUS.NEEDS_VERIFICATION) {
    reason = isStale
      ? `Stale: last verified ${ageDays} days ago (exceeds ${maxAgeDays}-day ${tier} interval) and flagged for re-verification.`
      : 'Flagged for maintainer re-verification.';
  } else if (isStale) {
    reason = `Stale: last verified ${ageDays} days ago (exceeds ${maxAgeDays}-day ${tier} interval). Do not treat as a current verified fact.`;
  }

  return {
    freshnessTier: tier,
    maxAgeDays,
    ageDays,
    isStale,
    isFutureDated: false,
    reason,
    canPresentAsCurrentVerified,
  };
}

/**
 * Validates required fields, dates, URLs, enumerations, jurisdiction references,
 * and zero-PII guarantees on an audit catalog record.
 */
export function validateAuditRecord(record, { now = new Date() } = {}) {
  const errors = [];
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return { valid: false, errors: ['Record must be a non-null object.'] };
  }

  if (typeof record.id !== 'string' || !STABLE_ID_REGEX.test(record.id)) {
    errors.push(`Invalid stable record ID "${record.id}"; expected format PTA-<AREA>-<BODY>-<NNN>.`);
  }

  if (record.schemaVersion !== TOILET_AUDIT_SCHEMA_VERSION) {
    errors.push(`Unsupported schemaVersion "${record.schemaVersion}"; expected ${TOILET_AUDIT_SCHEMA_VERSION}.`);
  }

  if (!Number.isInteger(record.recordVersion) || record.recordVersion < 1) {
    errors.push('recordVersion must be a positive integer.');
  }

  if (!Object.values(RECORD_TYPES).includes(record.recordType)) {
    errors.push(`Invalid recordType: ${record.recordType}`);
  }

  if (typeof record.title !== 'string' || record.title.trim().length < 4) {
    errors.push('title is required (minimum 4 characters).');
  }

  if (!Object.values(AUTHORITY_LEVELS).includes(record.authorityLevel)) {
    errors.push(`Invalid authorityLevel: ${record.authorityLevel}`);
  }

  if (!record.jurisdictionCode || !Object.prototype.hasOwnProperty.call(VALID_JURISDICTION_CODES, record.jurisdictionCode)) {
    errors.push(`Invalid or unregistered jurisdictionCode: ${record.jurisdictionCode}`);
  }

  if (!record.jurisdiction || typeof record.jurisdiction !== 'object' || !record.jurisdiction.state) {
    errors.push('jurisdiction object with a non-empty state is required.');
  }

  if (!Object.values(VERIFICATION_STATUS).includes(record.verificationStatus)) {
    errors.push(`Invalid verificationStatus: ${record.verificationStatus}`);
  }

  if (!Object.values(FRESHNESS_TIERS).includes(record.freshnessTier)) {
    errors.push(`Invalid freshnessTier: ${record.freshnessTier}`);
  }

  if (!Array.isArray(record.categories) || record.categories.length === 0) {
    errors.push('categories must be a non-empty array.');
  } else {
    const validCategories = new Set(Object.values(SEARCH_CATEGORIES));
    const bad = record.categories.filter((c) => !validCategories.has(c));
    if (bad.length > 0) {
      errors.push(`Invalid category value(s): ${bad.join(', ')}`);
    }
  }

  const src = record.source;
  if (!src || typeof src !== 'object') {
    errors.push('source provenance object is required.');
  } else {
    if (typeof src.title !== 'string' || src.title.trim().length < 3) {
      errors.push('source.title is required.');
    }
    if (typeof src.issuingAuthority !== 'string' || src.issuingAuthority.trim().length < 2) {
      errors.push('source.issuingAuthority is required.');
    }
    if (typeof src.jurisdiction !== 'string' || src.jurisdiction.trim().length < 2) {
      errors.push('source.jurisdiction is required.');
    }
    if (!safeHttpUrl(src.url)) {
      errors.push('source.url must be a valid http(s) URL without embedded credentials or control characters.');
    }

    const parsedVerified = parseStrictIsoDate(src.lastVerifiedDate);
    if (!parsedVerified) {
      errors.push('source.lastVerifiedDate must be a valid YYYY-MM-DD calendar date.');
    } else {
      const nowDate = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
      const todayUtc = Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), nowDate.getUTCDate());
      if (parsedVerified.getTime() > todayUtc) {
        errors.push(`source.lastVerifiedDate (${src.lastVerifiedDate}) cannot be in the future.`);
      }
    }

    if (src.publicationDate !== null && src.publicationDate !== undefined) {
      const parsedPub = parseStrictIsoDate(src.publicationDate);
      if (!parsedPub) {
        errors.push('source.publicationDate must be null or a valid YYYY-MM-DD calendar date.');
      } else if (parsedVerified && parsedPub.getTime() > parsedVerified.getTime()) {
        errors.push('source.publicationDate cannot be later than source.lastVerifiedDate.');
      }
    }
  }

  if (record.contactDestination?.url && !safeHttpUrl(record.contactDestination.url)) {
    errors.push('contactDestination.url must be a valid http(s) URL.');
  }

  // Zero-PII check across public narrative fields
  const textToScan = [
    record.title,
    record.plainLanguageTitle,
    record.procedure,
    record.eligibility,
    ...(Array.isArray(record.officialRequirements) ? record.officialRequirements : []),
    ...(Array.isArray(record.explanatoryTips) ? record.explanatoryTips : []),
  ].filter(Boolean).join(' ');

  const piiHits = detectSensitiveContent(textToScan);
  if (piiHits.length > 0) {
    errors.push(`Record contains prohibited sensitive content: ${piiHits.map((h) => h.label).join(', ')}.`);
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}

/**
 * Strips any internal, staff-private, or reporter-identity fields from a record
 * before serving public views.
 */
export function projectPublicAuditRecord(record, options = {}) {
  if (!record || typeof record !== 'object') return null;
  const clone = JSON.parse(JSON.stringify(record));
  for (const key of PRIVATE_KEYS) {
    delete clone[key];
  }
  const freshness = evaluateRecordFreshness(clone, options);
  return {
    ...clone,
    freshness,
  };
}

/**
 * Applies optional server-side maintainer review overlay cleanly without mutating
 * the bundled catalog.
 */
export function getAuditCatalog({
  records = TOILET_AUDIT_CATALOG_RECORDS,
  reviewOverlay = {},
  now = new Date(),
  intervalsDays = DEFAULT_FRESHNESS_INTERVALS_DAYS,
} = {}) {
  return records.map((base) => {
    const overlay = reviewOverlay && reviewOverlay[base.id];
    const merged = overlay && typeof overlay === 'object'
      ? {
          ...base,
          verificationStatus: Object.values(VERIFICATION_STATUS).includes(overlay.status)
            ? overlay.status
            : base.verificationStatus,
          revision: Number.isInteger(overlay.revision) ? overlay.revision : (base.revision || 1),
          lastReviewedAt: overlay.updatedAt || base.lastReviewedAt || null,
          lastReviewReason: overlay.reason || null,
          lastReviewedByRef: overlay.reviewerRef || null,
          source: overlay.lastVerifiedDate && parseStrictIsoDate(overlay.lastVerifiedDate)
            ? { ...base.source, lastVerifiedDate: overlay.lastVerifiedDate }
            : base.source,
        }
      : {
          ...base,
          revision: Number.isInteger(base.revision) ? base.revision : 1,
          lastReviewedAt: null,
          lastReviewReason: null,
          lastReviewedByRef: null,
        };

    return projectPublicAuditRecord(merged, { now, intervalsDays });
  });
}

/**
 * Validates and imports a batch of audit records while preventing duplicate IDs
 * and near-duplicate facility entries (never silently overwriting existing records).
 */
export function importAuditRecordBatch(existingRecords = [], incomingRecords = [], { now = new Date() } = {}) {
  const existing = Array.isArray(existingRecords) ? [...existingRecords] : [];
  const incoming = Array.isArray(incomingRecords) ? incomingRecords : [];

  const seenIds = new Set(existing.map((r) => r.id));
  const accepted = [];
  const rejected = [];

  const facilitySignature = (rec) => {
    if (rec?.recordType !== RECORD_TYPES.FACILITY_AUDIT) return null;
    const state = normalizeText(rec?.jurisdiction?.state);
    const ward = normalizeText(rec?.jurisdiction?.ward);
    const name = normalizeFacilityName(rec?.title);
    if (!state || !name) return null;
    return `${state}|${ward}|${name}`;
  };

  const seenFacilityKeys = new Set(existing.map(facilitySignature).filter(Boolean));

  for (const candidate of incoming) {
    const validation = validateAuditRecord(candidate, { now });
    if (!validation.valid) {
      rejected.push({ id: candidate?.id || null, reason: 'validation_failed', errors: validation.errors });
      continue;
    }

    if (seenIds.has(candidate.id)) {
      rejected.push({ id: candidate.id, reason: 'duplicate_id', errors: [`Record ID "${candidate.id}" already exists.`] });
      continue;
    }

    const sig = facilitySignature(candidate);
    if (sig && seenFacilityKeys.has(sig)) {
      rejected.push({
        id: candidate.id,
        reason: 'near_duplicate_facility',
        errors: [`Facility "${candidate.title}" matches an existing record in the same state/ward.`],
      });
      continue;
    }

    seenIds.add(candidate.id);
    if (sig) seenFacilityKeys.add(sig);
    accepted.push(candidate);
  }

  return {
    records: [...existing, ...accepted],
    accepted,
    rejected,
  };
}

/**
 * Schema migration helper: upgrades a legacy v1 publicToilets.js facility object
 * into a versioned v2 audit record (`schemaVersion: '2.0.0'`).
 * Never guesses missing dates or unverified portal links.
 */
export function migrateV1FacilityToV2AuditRecord(v1Facility, { id, jurisdictionCode } = {}) {
  if (!v1Facility || typeof v1Facility !== 'object') {
    throw new Error('Legacy v1 facility object is required.');
  }

  const state = v1Facility.jurisdiction?.state || '';
  const stateCodeMap = {
    Karnataka: 'IN-KA-BBMP',
    Delhi: 'IN-DL-NDMC',
    Maharashtra: 'IN-MH-BMC',
    Telangana: 'IN-TS-GHMC',
  };
  const resolvedCode = jurisdictionCode || stateCodeMap[state] || 'IN-CENTRAL';
  const generatedId = id || `PTA-MIG-V1-${String(v1Facility.id || '001').replace(/[^A-Za-z0-9]/g, '').slice(-3).toUpperCase().padStart(3, '0')}`;
  const lastVerifiedRaw = v1Facility.verificationSource?.lastVerifiedAt
    || v1Facility.verificationSource?.lastAuditDate
    || null;

  return {
    id: STABLE_ID_REGEX.test(generatedId) ? generatedId : 'PTA-MIG-V1-001',
    schemaVersion: TOILET_AUDIT_SCHEMA_VERSION,
    recordVersion: 1,
    migratedFromSchemaVersion: v1Facility.schemaVersion || 1,
    linkedFacilityId: v1Facility.id || null,
    recordType: RECORD_TYPES.FACILITY_AUDIT,
    title: sanitizePlainText(v1Facility.name || 'Migrated Public Toilet Facility', { max: 160, multiline: false }),
    plainLanguageTitle: `Migrated facility record (${v1Facility.jurisdiction?.ward || state || 'unknown ward'})`,
    authorityLevel: resolvedCode === 'IN-KA-BMRCL' ? AUTHORITY_LEVELS.INSTITUTIONAL : AUTHORITY_LEVELS.MUNICIPAL,
    jurisdictionCode: resolvedCode,
    jurisdiction: {
      scope: 'municipal',
      state: state || 'Unknown',
      district: v1Facility.jurisdiction?.district || null,
      municipality: v1Facility.managingAuthority || null,
      ward: v1Facility.jurisdiction?.ward || null,
    },
    categories: [
      SEARCH_CATEGORIES.OPENING_STATUS,
      SEARCH_CATEGORIES.ACCESSIBILITY,
      SEARCH_CATEGORIES.WATER,
      SEARCH_CATEGORIES.CLEANLINESS,
    ],
    keywords: [v1Facility.name, v1Facility.jurisdiction?.ward, v1Facility.jurisdiction?.district].filter(Boolean),
    source: {
      title: v1Facility.verificationSource?.auditingBody || 'Migrated legacy public toilet record',
      issuingAuthority: v1Facility.managingAuthority || 'Unspecified authority',
      jurisdiction: v1Facility.jurisdiction?.district || state || 'Unspecified',
      url: 'https://sbmurban.org/',
      publicationDate: null,
      publicationDateNote: 'Migrated from v1 schema which did not store publicationDate or source URL.',
      lastVerifiedDate: parseStrictIsoDate(lastVerifiedRaw) ? lastVerifiedRaw : null,
    },
    verificationStatus: parseStrictIsoDate(lastVerifiedRaw)
      ? VERIFICATION_STATUS.NEEDS_VERIFICATION
      : VERIFICATION_STATUS.UNVERIFIED,
    freshnessTier: FRESHNESS_TIERS.MUNICIPAL_DIRECTORY,
    officialRequirements: [],
    explanatoryTips: ['Migrated from v1 facility directory; maintainer must verify source URL and fields before marking verified.'],
    userObservations: [],
    maintainerNotes: ['Automatic migration sets needs_verification/unverified until reviewed.'],
    fieldStatuses: {
      sourceUrl: FIELD_DATA_STATUS.UNVERIFIED,
      publicationDate: FIELD_DATA_STATUS.MISSING,
    },
  };
}

/**
 * Plain-language phrase, authority, location, category, and record-ID search
 * with combined filters, deterministic ordering, and explicit match explanations.
 *
 * A match indicates informational relevance ONLY — never service availability,
 * statutory compliance, or eligibility.
 */
export function searchAuditRecords(
  records = [],
  {
    query = '',
    authorityLevel = 'all',
    state = 'all',
    category = 'all',
    recordType = 'all',
    verificationStatus = 'all',
    freshnessFilter = 'all', // all | current_verified | stale_only
    sortBy = SORT_OPTIONS.RELEVANCE,
    now = new Date(),
    intervalsDays = DEFAULT_FRESHNESS_INTERVALS_DAYS,
  } = {},
) {
  const q = normalizeText(query);
  const tokens = q ? q.split(' ').filter((t) => t.length >= 2) : [];

  const results = [];

  for (const raw of records) {
    const record = raw.freshness ? raw : projectPublicAuditRecord(raw, { now, intervalsDays });

    if (authorityLevel && authorityLevel !== 'all' && record.authorityLevel !== authorityLevel) continue;
    if (state && state !== 'all') {
      const targetState = normalizeText(state);
      const recordState = normalizeText(record.jurisdiction?.state);
      if (recordState !== targetState && !recordState.includes(targetState)) continue;
    }
    if (category && category !== 'all') {
      if (!Array.isArray(record.categories) || !record.categories.includes(category)) continue;
    }
    if (recordType && recordType !== 'all' && record.recordType !== recordType) continue;
    if (verificationStatus && verificationStatus !== 'all' && record.verificationStatus !== verificationStatus) continue;

    if (freshnessFilter === 'current_verified' && !record.freshness?.canPresentAsCurrentVerified) continue;
    if (freshnessFilter === 'stale_only' && !record.freshness?.isStale) continue;

    let score = 0;
    const matchedFields = new Set();

    if (q) {
      const idText = normalizeText(record.id);
      const titleText = normalizeText(record.title);
      const plainText = normalizeText(record.plainLanguageTitle);
      const authorityText = normalizeText([
        record.source?.issuingAuthority,
        record.jurisdiction?.municipality,
        record.contactDestination?.label,
        record.contactDestination?.helpline,
      ].filter(Boolean).join(' '));
      const locationText = normalizeText([
        record.jurisdiction?.state,
        record.jurisdiction?.district,
        record.jurisdiction?.municipality,
        record.jurisdiction?.ward,
      ].filter(Boolean).join(' '));
      const keywordText = normalizeText((record.keywords || []).join(' '));
      const categoryText = normalizeText((record.categories || []).join(' ').replace(/_/g, ' '));
      const bodyText = normalizeText([
        record.procedure,
        record.eligibility,
        ...(record.officialRequirements || []),
        ...(record.explanatoryTips || []),
        ...(record.auditDimensions ? Object.values(record.auditDimensions).map((d) => d?.summary) : []),
      ].filter(Boolean).join(' '));

      if (idText === q) {
        score += 120;
        matchedFields.add('id (exact)');
      } else if (idText.includes(q)) {
        score += 80;
        matchedFields.add('id');
      }

      if (titleText.includes(q) || plainText.includes(q)) {
        score += 50;
        matchedFields.add('title');
      }
      if (authorityText.includes(q)) {
        score += 40;
        matchedFields.add('authority / helpline');
      }
      if (locationText.includes(q)) {
        score += 35;
        matchedFields.add('location');
      }
      if (keywordText.includes(q)) {
        score += 30;
        matchedFields.add('plain-language keywords');
      }
      if (categoryText.includes(q)) {
        score += 20;
        matchedFields.add('category');
      }
      if (bodyText.includes(q)) {
        score += 10;
        matchedFields.add('audit details / procedure');
      }

      // Multi-token partial phrase matching
      if (tokens.length > 0) {
        let tokenHits = 0;
        for (const token of tokens) {
          let hit = false;
          if (idText.includes(token)) { score += 18; matchedFields.add('id'); hit = true; }
          if (titleText.includes(token) || plainText.includes(token)) { score += 12; matchedFields.add('title'); hit = true; }
          if (authorityText.includes(token)) { score += 10; matchedFields.add('authority / helpline'); hit = true; }
          if (locationText.includes(token)) { score += 9; matchedFields.add('location'); hit = true; }
          if (keywordText.includes(token)) { score += 8; matchedFields.add('plain-language keywords'); hit = true; }
          if (categoryText.includes(token)) { score += 6; matchedFields.add('category'); hit = true; }
          if (bodyText.includes(token)) { score += 3; matchedFields.add('audit details / procedure'); hit = true; }
          if (hit) tokenHits += 1;
        }
        if (score === 0 || tokenHits < tokens.length) {
          // Require all meaningful query tokens to match somewhere unless full phrase hit already
          if (matchedFields.size === 0 || (tokens.length > 1 && tokenHits === 0)) continue;
          if (tokenHits < tokens.length && !titleText.includes(q) && !bodyText.includes(q) && !keywordText.includes(q)) {
            continue;
          }
        }
      } else if (score === 0) {
        continue;
      }
    } else {
      matchedFields.add('all active records (browse)');
    }

    // Verified fresh records get a subtle deterministic ranking bonus only during relevance sort
    const freshnessBonus = record.freshness?.canPresentAsCurrentVerified ? 5 : 0;

    results.push({
      record,
      matchScore: score + (q ? freshnessBonus : 0),
      matchedFields: Array.from(matchedFields),
      matchDisclaimer: 'Match reflects informational relevance only — it does not confirm live availability, statutory compliance, or eligibility.',
    });
  }

  results.sort((a, b) => {
    if (sortBy === SORT_OPTIONS.VERIFIED_NEWEST) {
      const da = a.record.source?.lastVerifiedDate || '';
      const db = b.record.source?.lastVerifiedDate || '';
      if (db !== da) return db.localeCompare(da);
      return a.record.id.localeCompare(b.record.id);
    }
    if (sortBy === SORT_OPTIONS.TITLE_ASC) {
      const cmp = a.record.title.localeCompare(b.record.title);
      return cmp !== 0 ? cmp : a.record.id.localeCompare(b.record.id);
    }
    if (sortBy === SORT_OPTIONS.ID_ASC) {
      return a.record.id.localeCompare(b.record.id);
    }
    // Default: relevance descending, then ID ascending (predictable tie-break)
    if (b.matchScore !== a.matchScore) return b.matchScore - a.matchScore;
    return a.record.id.localeCompare(b.record.id);
  });

  return results;
}

/**
 * Returns the authority mapping steps for an audit journey, optionally highlighting
 * steps relevant to a selected dimension.
 */
export function mapWorkflowToAuthorities(selectedDimension = null) {
  return WORKFLOW_AUTHORITY_STEPS.map((step) => ({
    ...step,
    highlighted: Boolean(
      selectedDimension
      && (
        (selectedDimension === AUDIT_DIMENSIONS.ACCESSIBILITY && step.id === 'accessibility_non_compliance_escalation')
        || (selectedDimension === AUDIT_DIMENSIONS.MAINTENANCE_RESPONSE && step.id === 'file_local_maintenance_grievance')
        || (selectedDimension === AUDIT_DIMENSIONS.OPENING_STATUS && step.id === 'locate_and_check_status')
      )
    ),
  }));
}

/**
 * Validates a zero-PII public correction request payload (client & server shared).
 */
export function validateCorrectionPayload(payload, catalogRecords = TOILET_AUDIT_CATALOG_RECORDS) {
  const errors = [];
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { valid: false, errors: ['Correction payload must be a JSON object.'] };
  }

  if (payload.website_trap || payload.bot_honey) {
    errors.push('Automated submission detected.');
  }

  const forbiddenKeys = [
    'reporterName', 'reporterEmail', 'reporterPhone', 'reporterId',
    'reporterUserId', 'reporterIp', 'userLocationHistory', 'password', 'otp',
  ];
  if (forbiddenKeys.some((key) => payload[key] !== undefined)) {
    errors.push('Correction requests must not include personal identity, location history, or credentials.');
  }

  const recordId = sanitizePlainText(payload.recordId || '', { max: 40, multiline: false });
  if (!recordId || !catalogRecords.some((r) => r.id === recordId)) {
    errors.push('Select a valid catalog record ID.');
  }

  const reasonCode = sanitizePlainText(payload.reasonCode || '', { max: 60, multiline: false });
  if (!CORRECTION_REASONS.includes(reasonCode)) {
    errors.push('Select a valid correction reason.');
  }

  const summary = sanitizePlainText(payload.summary || '', { max: 500, multiline: true });
  if (summary.length < 10) {
    errors.push('Provide a factual description (at least 10 characters).');
  } else {
    const hits = detectSensitiveContent(summary);
    if (hits.length > 0) {
      errors.push(`Remove sensitive information before submitting: ${hits.map((h) => h.label).join(', ')}.`);
    }
  }

  let referenceUrl = '';
  if (payload.referenceUrl && String(payload.referenceUrl).trim()) {
    referenceUrl = safeHttpUrl(String(payload.referenceUrl).trim());
    if (!referenceUrl) {
      errors.push('Optional supporting source URL must be a valid http(s) link.');
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    sanitized: {
      recordId,
      reasonCode,
      summary,
      referenceUrl,
    },
  };
}

/**
 * Validates maintainer review workflow transitions (optimistic concurrency +
 * mandatory attribution reason + zero PII).
 */
export function validateReviewTransition({
  currentStatus = VERIFICATION_STATUS.UNVERIFIED,
  action,
  reason,
  lastVerifiedDate = null,
  now = new Date(),
}) {
  const errors = [];
  if (!Object.values(REVIEW_ACTIONS).includes(action)) {
    errors.push(`Invalid review action: ${action}`);
  } else {
    const allowed = ALLOWED_REVIEW_TRANSITIONS[currentStatus] || [];
    if (!allowed.includes(action)) {
      errors.push(`Cannot perform "${action}" when record status is "${currentStatus}".`);
    }
  }

  const cleanReason = sanitizePlainText(reason || '', { max: 400, multiline: true });
  if (cleanReason.length < 5) {
    errors.push('A maintainer review reason (at least 5 characters) is required.');
  } else {
    const hits = detectSensitiveContent(cleanReason);
    if (hits.length > 0) {
      errors.push(`Review reason contains prohibited sensitive data: ${hits.map((h) => h.label).join(', ')}.`);
    }
  }

  let cleanDate = null;
  if (lastVerifiedDate !== null && lastVerifiedDate !== undefined && String(lastVerifiedDate).trim() !== '') {
    const parsed = parseStrictIsoDate(String(lastVerifiedDate).trim());
    if (!parsed) {
      errors.push('lastVerifiedDate must be a valid YYYY-MM-DD calendar date.');
    } else {
      const today = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
      const todayUtc = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
      if (parsed.getTime() > todayUtc) {
        errors.push('lastVerifiedDate cannot be in the future.');
      } else {
        cleanDate = String(lastVerifiedDate).trim();
      }
    }
  }

  const nextStatusMap = {
    [REVIEW_ACTIONS.APPROVE]: VERIFICATION_STATUS.VERIFIED,
    [REVIEW_ACTIONS.MARK_NEEDS_CORRECTION]: VERIFICATION_STATUS.NEEDS_VERIFICATION,
    [REVIEW_ACTIONS.RETIRE]: VERIFICATION_STATUS.RETIRED,
    [REVIEW_ACTIONS.REOPEN]: VERIFICATION_STATUS.NEEDS_VERIFICATION,
  };

  return {
    valid: errors.length === 0,
    errors,
    nextStatus: nextStatusMap[action] || currentStatus,
    sanitizedReason: cleanReason,
    sanitizedLastVerifiedDate: cleanDate,
  };
}

/**
 * Generates an editable, neutral preparation summary preserving full source
 * context, evidence inventory (metadata only), and non-submission disclosure.
 */
export function buildEditableAuditSummary({
  record = null,
  issueCategory = AUDIT_DIMENSIONS.CLEANLINESS,
  observationDate = '',
  checkedItems = [],
  observationNotes = '',
  evidenceInventory = [],
  now = new Date(),
} = {}) {
  const generatedAt = now instanceof Date && !Number.isNaN(now.getTime())
    ? now.toISOString().slice(0, 10)
    : 'date-not-recorded';

  const categoryLabel = AUDIT_DIMENSION_LABELS[issueCategory] || issueCategory || 'Not selected';
  const checklistLabels = AUDIT_CHECKLIST_ITEMS
    .filter((item) => checkedItems.includes(item.id))
    .map((item) => `- [x] (${AUDIT_DIMENSION_LABELS[item.dimension]}) ${item.label}`);

  const evidenceLines = (Array.isArray(evidenceInventory) && evidenceInventory.length > 0)
    ? evidenceInventory.map((item, idx) => (
        `- ${idx + 1}. ${item.sanitizedName} (${item.mimeType}, ${Math.max(1, Math.round((item.byteLength || 0) / 1024))} KB) — ${item.metadataNotice || 'local only'}`
      ))
    : ['- No evidence files attached (files remain optional and local-only).'];

  const sourceLines = record
    ? [
        `Record ID: ${record.id} (schema ${record.schemaVersion}, rev ${record.revision || record.recordVersion || 1})`,
        `Title: ${record.title}`,
        `Issuing Authority: ${record.source?.issuingAuthority || 'Not recorded'}`,
        `Jurisdiction: ${record.source?.jurisdiction || 'Not recorded'}`,
        `Official Source URL: ${record.source?.url || 'Not recorded'}`,
        `Publication Date: ${record.source?.publicationDate || 'Not verified (see source note)'}`,
        `Last Verified Date: ${record.source?.lastVerifiedDate || 'Not recorded'}`,
        `Freshness Status: ${record.freshness?.canPresentAsCurrentVerified ? 'Current verified source' : `Flagged — ${record.freshness?.reason || 'unverified/stale'}`}`,
      ]
    : [
        'Record ID: None selected (general audit observation)',
        'Official Source URL: Verify directly at https://sbmurban.org/ or your municipal portal',
      ];

  const sanitizedNotes = sanitizePlainText(observationNotes || '', { max: 1200, multiline: true });

  return [
    'PUBLIC TOILET AUDIT — EDITABLE PREPARATION SUMMARY (UNVERIFIED OBSERVATION)',
    'Notice: Prepared in Civic Help Setu for personal reference only. This has NOT been submitted to any government authority.',
    '',
    `Generated on: ${generatedAt}`,
    `Observation date: ${observationDate || 'Not entered'}`,
    `Primary issue category: ${categoryLabel}`,
    '',
    'OFFICIAL SOURCE CONTEXT',
    ...sourceLines,
    '',
    'CHECKED AUDIT ITEMS',
    ...(checklistLabels.length > 0 ? checklistLabels : ['- No checklist items marked yet.']),
    '',
    'REPORTED OBSERVATION (NEUTRAL / UNVERIFIED — NOT AN OFFICIAL INSPECTION)',
    sanitizedNotes || 'No observation text entered. Describe only observable facility conditions without names, faces, phone numbers, or allegations.',
    '',
    'PRIVATE EVIDENCE INVENTORY (STORED LOCALLY IN BROWSER ONLY)',
    ...evidenceLines,
    '',
    'NEXT STEP',
    'Review and remove any personal details before copying, printing, or pasting into the official municipal portal, Swachhata-MoHUA (1969), or CPGRAMS (https://pgportal.gov.in/).',
  ].join('\n');
}
