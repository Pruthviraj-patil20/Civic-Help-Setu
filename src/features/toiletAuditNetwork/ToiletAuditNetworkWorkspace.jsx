import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ClipboardCheck,
  Copy,
  Download,
  ExternalLink,
  FileText,
  Filter,
  Info,
  Printer,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  Upload,
} from 'lucide-react';
import StandardPageHeader from '../../components/common/StandardPageHeader';
import UntranslatedBadge from '../../components/common/UntranslatedBadge';
import { useOptionalAuth } from '../../context/AuthContext';
import { useLanguage } from '../../context/LanguageContext';
import {
  AUDIT_CHECKLIST_ITEMS,
  AUDIT_DIMENSIONS,
  AUDIT_DIMENSION_LABELS,
  AUTHORITY_LEVEL_LABELS,
  CORRECTION_REASON_LABELS,
  FIELD_DATA_STATUS_LABELS,
  RECORD_TYPE_LABELS,
  SEARCH_CATEGORY_LABELS,
  SORT_OPTIONS,
  SORT_OPTION_LABELS,
  TOILET_AUDIT_CATALOG_VERSION,
  TOILET_AUDIT_SCHEMA_VERSION,
  VERIFICATION_STATUS,
  VERIFICATION_STATUS_LABELS,
} from '../../constants/toiletAuditNetwork';
import { TOILET_AUDIT_CATALOG_RECORDS } from '../../data/toiletAuditNetworkCatalog';
import {
  buildEditableAuditSummary,
  detectSensitiveContent,
  getAuditCatalog,
  mapWorkflowToAuthorities,
  searchAuditRecords,
  validateCorrectionPayload,
} from '../../services/toiletAuditNetworkEngine';
import {
  PDF_METADATA_EXPOSURE_NOTE,
  VISIBLE_PIXEL_EXPOSURE_NOTE,
  clearScopedAuditDraft,
  loadScopedAuditDraft,
  saveScopedAuditDraft,
  validateAndSanitizeAuditEvidence,
} from '../../services/toiletAuditEvidenceService';
import {
  fetchAuditCatalogOverlay,
  submitAuditCorrectionRequest,
} from '../../services/toiletAuditNetworkClient';
import { safeHttpUrl } from '../../utils/safeContent';
import ToiletAuditReviewQueue from './ToiletAuditReviewQueue';
import './toiletAuditNetwork.css';

const TABS = [
  { id: 'directory', labelKey: 'toiletAuditNetwork.tabs.directory', fallback: '1. Directory & Source Audit' },
  { id: 'checklist', labelKey: 'toiletAuditNetwork.tabs.checklist', fallback: '2. Checklist & Private Evidence' },
  { id: 'summary', labelKey: 'toiletAuditNetwork.tabs.summary', fallback: '3. Summary, Export & Corrections' },
  { id: 'review', labelKey: 'toiletAuditNetwork.tabs.review', fallback: '4. Maintainer Review Queue' },
];

const INITIAL_FILTERS = {
  query: '',
  authorityLevel: 'all',
  state: 'all',
  category: 'all',
  recordType: 'all',
  verificationStatus: 'all',
  freshnessFilter: 'all',
  sortBy: SORT_OPTIONS.RELEVANCE,
};

const STATES = ['India (Central)', 'Karnataka', 'Delhi', 'Maharashtra', 'Telangana'];

function ExternalOfficialLink({ href, label }) {
  const safe = safeHttpUrl(href);
  if (!safe) return <span>{label || 'Official URL unavailable'}</span>;
  return (
    <a
      href={safe}
      target="_blank"
      rel="noopener noreferrer"
      className="tan-external-link"
    >
      <span>{label || safe}</span>
      <ExternalLink size={13} aria-hidden="true" />
      <span className="sr-only"> (leaves Civic Help Setu)</span>
      <span aria-hidden="true" style={{ fontSize: '0.75rem', fontWeight: 500 }}>
        (leaves Civic Help Setu)
      </span>
    </a>
  );
}

function downloadTextFile(filename, content, mimeType = 'text/plain;charset=utf-8') {
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return;
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

export default function ToiletAuditNetworkWorkspace({
  initialOverlayFetch = fetchAuditCatalogOverlay,
  initialCorrectionSubmit = submitAuditCorrectionRequest,
  evidenceValidator = validateAndSanitizeAuditEvidence,
}) {
  const auth = useOptionalAuth();
  const { t } = useLanguage?.() || { t: (_key, fallback) => fallback };
  const userId = auth?.user?.id || null;

  const [activeTab, setActiveTab] = useState('directory');
  const tabRefs = useRef({});

  // Catalog + live overlay state (loading / ok / partial / network_error / server_error)
  const [overlayState, setOverlayState] = useState('loading');
  const [overlayMessage, setOverlayMessage] = useState('');
  const [overlayRecords, setOverlayRecords] = useState(() => getAuditCatalog({ records: TOILET_AUDIT_CATALOG_RECORDS }));
  const [liveStatusLabel, setLiveStatusLabel] = useState('checking');

  // Search & filters
  const [filters, setFilters] = useState(INITIAL_FILTERS);

  // Checklist & private evidence state (no account required)
  const [selectedRecordId, setSelectedRecordId] = useState(TOILET_AUDIT_CATALOG_RECORDS[0]?.id || '');
  const [issueCategory, setIssueCategory] = useState(AUDIT_DIMENSIONS.CLEANLINESS);
  const [observationDate, setObservationDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [checkedItems, setCheckedItems] = useState([]);
  const [observationNotes, setObservationNotes] = useState('');
  const [evidenceInventory, setEvidenceInventory] = useState([]);
  const [evidenceError, setEvidenceError] = useState('');
  const [evidenceProcessing, setEvidenceProcessing] = useState(false);
  const [draftMessage, setDraftMessage] = useState('');

  // Summary, review gate & export
  const [editableSummary, setEditableSummary] = useState(() => buildEditableAuditSummary({
    record: overlayRecords.find((r) => r.id === selectedRecordId) || null,
    issueCategory,
    observationDate,
    checkedItems: [],
    observationNotes: '',
    evidenceInventory: [],
  }));
  const [summaryReviewed, setSummaryReviewed] = useState(false);
  const [exportStatus, setExportStatus] = useState('');

  // Public correction request form
  const [correctionRecordId, setCorrectionRecordId] = useState(TOILET_AUDIT_CATALOG_RECORDS[0]?.id || '');
  const [correctionReason, setCorrectionReason] = useState('stale_source_url');
  const [correctionSummary, setCorrectionSummary] = useState('');
  const [correctionUrl, setCorrectionUrl] = useState('');
  const [correctionHoneypot, setCorrectionHoneypot] = useState('');
  const [correctionErrors, setCorrectionErrors] = useState([]);
  const [correctionReceipt, setCorrectionReceipt] = useState(null);
  const [correctionSubmitting, setCorrectionSubmitting] = useState(false);

  const loadOverlay = useCallback(async () => {
    setOverlayState('loading');
    setOverlayMessage('');
    const result = await initialOverlayFetch();
    if (result.state === 'ok' && Array.isArray(result.data?.records)) {
      setOverlayRecords(result.data.records);
      setLiveStatusLabel('connected');
      setOverlayState('ok');
    } else if (result.state === 'partial' && Array.isArray(result.data?.records)) {
      setOverlayRecords(result.data.records);
      setLiveStatusLabel('partial');
      setOverlayMessage(result.message || 'Live review overlay unavailable; displaying bundled catalog records.');
      setOverlayState('partial');
    } else if (result.state === 'server_error') {
      setLiveStatusLabel('server_error');
      setOverlayMessage(result.message || 'Server error loading live updates. Bundled catalog remains readable.');
      setOverlayState('server_error');
    } else {
      setLiveStatusLabel('offline_bundled');
      setOverlayMessage(result.message || 'Network unavailable. Showing offline-safe bundled catalog records.');
      setOverlayState('network_error');
    }
  }, [initialOverlayFetch]);

  useEffect(() => {
    loadOverlay();
  }, [loadOverlay]);

  const selectedRecord = useMemo(
    () => overlayRecords.find((r) => r.id === selectedRecordId) || null,
    [overlayRecords, selectedRecordId],
  );

  // Sync generated editable summary only when user explicitly clicks Regenerate or selects a facility
  const regenerateSummary = useCallback(() => {
    const generated = buildEditableAuditSummary({
      record: selectedRecord,
      issueCategory,
      observationDate,
      checkedItems,
      observationNotes,
      evidenceInventory,
    });
    setEditableSummary(generated);
    setSummaryReviewed(false);
    setExportStatus('');
  }, [selectedRecord, issueCategory, observationDate, checkedItems, observationNotes, evidenceInventory]);

  const searchResults = useMemo(
    () => searchAuditRecords(overlayRecords, filters),
    [overlayRecords, filters],
  );

  const workflowSteps = useMemo(
    () => mapWorkflowToAuthorities(issueCategory),
    [issueCategory],
  );

  const notePiiHits = useMemo(
    () => detectSensitiveContent(observationNotes),
    [observationNotes],
  );

  const activeFilterChips = useMemo(() => {
    const chips = [];
    if (filters.query.trim()) chips.push({ key: 'query', label: `Search: "${filters.query.trim()}"` });
    if (filters.authorityLevel !== 'all') {
      chips.push({ key: 'authorityLevel', label: `Authority: ${AUTHORITY_LEVEL_LABELS[filters.authorityLevel] || filters.authorityLevel}` });
    }
    if (filters.state !== 'all') chips.push({ key: 'state', label: `State: ${filters.state}` });
    if (filters.category !== 'all') {
      chips.push({ key: 'category', label: `Category: ${SEARCH_CATEGORY_LABELS[filters.category] || filters.category}` });
    }
    if (filters.recordType !== 'all') {
      chips.push({ key: 'recordType', label: `Type: ${RECORD_TYPE_LABELS[filters.recordType] || filters.recordType}` });
    }
    if (filters.verificationStatus !== 'all') {
      chips.push({ key: 'verificationStatus', label: `Status: ${VERIFICATION_STATUS_LABELS[filters.verificationStatus] || filters.verificationStatus}` });
    }
    if (filters.freshnessFilter !== 'all') {
      chips.push({ key: 'freshnessFilter', label: `Freshness: ${filters.freshnessFilter === 'current_verified' ? 'Current verified only' : 'Stale only'}` });
    }
    return chips;
  }, [filters]);

  const clearSingleFilter = (key) => {
    setFilters((prev) => ({
      ...prev,
      [key]: key === 'query' ? '' : 'all',
    }));
  };

  const resetAllFilters = () => setFilters(INITIAL_FILTERS);

  const handleTabKeyDown = (event, index) => {
    let nextIndex;
    if (event.key === 'ArrowRight') nextIndex = (index + 1) % TABS.length;
    else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + TABS.length) % TABS.length;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = TABS.length - 1;
    else return;
    event.preventDefault();
    const targetTab = TABS[nextIndex];
    setActiveTab(targetTab.id);
    tabRefs.current[targetTab.id]?.focus();
  };

  const handleSelectRecordForAudit = (recordId) => {
    setSelectedRecordId(recordId);
    setCorrectionRecordId(recordId);
    const nextRecord = overlayRecords.find((r) => r.id === recordId) || null;
    setEditableSummary(
      buildEditableAuditSummary({
        record: nextRecord,
        issueCategory,
        observationDate,
        checkedItems,
        observationNotes,
        evidenceInventory,
      }),
    );
    setSummaryReviewed(false);
    setExportStatus('');
    setActiveTab('checklist');
  };

  const toggleChecklistItem = (id) => {
    setCheckedItems((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));
    setSummaryReviewed(false);
  };

  const handleEvidenceSelect = async (event) => {
    setEvidenceError('');
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    if (evidenceInventory.length >= 5) {
      setEvidenceError('Maximum of 5 local evidence references reached. Remove an item first.');
      return;
    }

    setEvidenceProcessing(true);
    try {
      const result = await evidenceValidator(file);
      if (!result.ok) {
        setEvidenceError(result.reason || 'File was safely rejected.');
        return;
      }
      setEvidenceInventory((prev) => [...prev, result.item]);
      setSummaryReviewed(false);
    } catch {
      setEvidenceError('Could not process the selected file safely. You can continue without attachments.');
    } finally {
      setEvidenceProcessing(false);
    }
  };

  const removeEvidence = (id) => {
    setEvidenceInventory((prev) => prev.filter((item) => item.id !== id));
    setSummaryReviewed(false);
  };

  const handleSaveDraft = () => {
    const res = saveScopedAuditDraft(userId, {
      selectedRecordId,
      issueCategory,
      observationDate,
      checkedItems,
      observationNotes,
      editableSummary,
      evidenceInventory,
    });
    setDraftMessage(
      res.ok
        ? `Draft saved privately in this browser (${userId ? 'signed-in account scope' : 'guest scope'}). Raw files are not stored.`
        : (res.reason || 'Could not save draft.'),
    );
  };

  const handleLoadDraft = () => {
    const res = loadScopedAuditDraft(userId);
    if (!res.ok) {
      setDraftMessage(res.reason || 'Unable to load saved draft.');
      return;
    }
    if (!res.draft) {
      setDraftMessage('No saved draft found for the current user scope.');
      return;
    }
    setSelectedRecordId(res.draft.selectedRecordId || TOILET_AUDIT_CATALOG_RECORDS[0]?.id || '');
    setIssueCategory(res.draft.issueCategory || AUDIT_DIMENSIONS.CLEANLINESS);
    setObservationDate(res.draft.observationDate || '');
    setCheckedItems(Array.isArray(res.draft.checkedItems) ? res.draft.checkedItems : []);
    setObservationNotes(res.draft.observationNotes || '');
    setEditableSummary(res.draft.editableSummary || '');
    setEvidenceInventory(Array.isArray(res.draft.evidenceInventory) ? res.draft.evidenceInventory : []);
    setSummaryReviewed(false);
    setDraftMessage(`Loaded saved draft from ${String(res.draft.savedAt || '').slice(0, 16).replace('T', ' ')}.`);
  };

  const handleClearDraft = () => {
    clearScopedAuditDraft(userId);
    setDraftMessage('Saved browser draft cleared for the current user scope.');
  };

  const handleCopySummary = async () => {
    if (!summaryReviewed) return;
    try {
      await navigator.clipboard.writeText(editableSummary);
      setExportStatus('Summary copied to clipboard. Remember Civic Help Setu has not submitted this to any authority.');
    } catch {
      setExportStatus('Clipboard unavailable. Select the text inside the editable box to copy manually.');
    }
  };

  const handleDownloadTxt = () => {
    if (!summaryReviewed) return;
    downloadTextFile(`public-toilet-audit-${selectedRecord?.id || 'draft'}.txt`, editableSummary);
    setExportStatus('TXT summary downloaded with full source provenance.');
  };

  const handleDownloadJson = () => {
    if (!summaryReviewed) return;
    const bundle = {
      schemaVersion: TOILET_AUDIT_SCHEMA_VERSION,
      catalogVersion: TOILET_AUDIT_CATALOG_VERSION,
      submissionClaim: false,
      notice: 'Editable preparation checklist only. Not submitted to any government authority.',
      generatedAt: new Date().toISOString(),
      sourceRecord: selectedRecord
        ? {
            id: selectedRecord.id,
            title: selectedRecord.title,
            authorityLevel: selectedRecord.authorityLevel,
            source: selectedRecord.source,
            verificationStatus: selectedRecord.verificationStatus,
            freshness: selectedRecord.freshness,
          }
        : null,
      observation: {
        issueCategory,
        observationDate,
        checkedItems,
        neutralSummary: editableSummary,
      },
      evidenceInventory,
    };
    downloadTextFile(
      `public-toilet-audit-${selectedRecord?.id || 'draft'}.json`,
      JSON.stringify(bundle, null, 2),
      'application/json;charset=utf-8',
    );
    setExportStatus('JSON audit bundle downloaded with source context preserved.');
  };

  const handlePrint = () => {
    if (!summaryReviewed) return;
    if (typeof window !== 'undefined' && typeof window.print === 'function') {
      window.print();
    }
  };

  const handleCorrectionSubmit = async (e) => {
    e.preventDefault();
    setCorrectionErrors([]);
    setCorrectionReceipt(null);

    const payload = {
      recordId: correctionRecordId,
      reasonCode: correctionReason,
      summary: correctionSummary,
      referenceUrl: correctionUrl,
      website_trap: correctionHoneypot,
    };

    const validation = validateCorrectionPayload(payload, overlayRecords);
    if (!validation.valid) {
      setCorrectionErrors(validation.errors);
      return;
    }

    setCorrectionSubmitting(true);
    try {
      const res = await initialCorrectionSubmit(payload);
      if (!res.ok) {
        setCorrectionErrors([res.error || 'Correction request could not be queued.']);
        return;
      }
      setCorrectionReceipt(res.data);
      setCorrectionSummary('');
      setCorrectionUrl('');
    } finally {
      setCorrectionSubmitting(false);
    }
  };

  const groupedChecklist = useMemo(() => {
    return Object.values(AUDIT_DIMENSIONS).map((dim) => ({
      dimension: dim,
      label: AUDIT_DIMENSION_LABELS[dim],
      items: AUDIT_CHECKLIST_ITEMS.filter((item) => item.dimension === dim),
    }));
  }, []);

  return (
    <div className="tan-workspace">
      <StandardPageHeader
        eyebrow={t('toiletAuditNetwork.eyebrow', 'Civic Sanitation Audit Network · #4317')}
        eyebrowIcon={<ShieldCheck size={16} />}
        title={t('toiletAuditNetwork.title', 'Public Toilet Availability, Accessibility & Maintenance Audit Network')}
        subtitle={t(
          'toiletAuditNetwork.subtitle',
          'Search authoritative public toilet standards, multi-state facility audit records, and official authority pathways; prepare neutral checklists and private local evidence; and queue source corrections for maintainer review.',
        )}
        badgeText={t('toiletAuditNetwork.badge', 'Source-Verified · Zero-PII · Not a Submission Portal')}
        badgeType="accent"
      />

      <UntranslatedBadge />

      {/* Integrated navigation back to existing Civic Help Setu toilet capabilities */}
      <nav className="tan-crosslinks" aria-label="Related public toilet tools">
        <a href="/public-toilets" className="tan-crosslink">Status Board &amp; Map</a>
        <a href="/public-toilet-reporter" className="tan-crosslink">Quick Anonymous Reporter</a>
        <a href="/toilet-inspections" className="tan-crosslink">Staff Inspection Workflow</a>
        <a href="/services/public-toilet-directory" className="tan-crosslink">Service Guide</a>
      </nav>

      {/* Boundary & Non-Submission Notice */}
      <div className="tan-notice tan-notice--info" role="note">
        <Info size={18} aria-hidden="true" style={{ flexShrink: 0, marginTop: '2px' }} />
        <div>
          <strong>Informational &amp; preparation workspace only.</strong> Civic Help Setu does{' '}
          <strong>not</strong> submit complaints or applications to any municipality or ministry, and
          never guarantees live toilet opening status. Official requirements and links remain in
          English; interface labels follow app language settings without machine-translating legal text.
        </div>
      </div>

      {/* Live Overlay States */}
      {overlayState === 'loading' && (
        <div role="status" aria-live="polite" className="tan-notice tan-notice--info">
          <RefreshCw size={16} aria-hidden="true" style={{ flexShrink: 0 }} />
          <span>Checking live maintainer review overlay (bundled catalog ready below)...</span>
        </div>
      )}
      {overlayState === 'partial' && (
        <div role="status" aria-live="polite" className="tan-notice tan-notice--warning">
          <AlertTriangle size={16} aria-hidden="true" style={{ flexShrink: 0 }} />
          <span><strong>Partial data:</strong> {overlayMessage}</span>
          <button type="button" className="tan-btn" onClick={loadOverlay} style={{ marginLeft: 'auto' }}>
            Retry
          </button>
        </div>
      )}
      {(overlayState === 'network_error' || overlayState === 'server_error') && (
        <div role="alert" className="tan-notice tan-notice--danger">
          <AlertTriangle size={16} aria-hidden="true" style={{ flexShrink: 0 }} />
          <span>
            <strong>{overlayState === 'server_error' ? 'Server error:' : 'Network notice:'}</strong>{' '}
            {overlayMessage}
          </span>
          <button type="button" className="tan-btn" onClick={loadOverlay} style={{ marginLeft: 'auto' }}>
            Retry
          </button>
        </div>
      )}

      {/* Keyboard-accessible Tablist */}
      <div role="tablist" aria-label="Public toilet audit network sections" className="tan-tablist">
        {TABS.map((tab, idx) => (
          <button
            key={tab.id}
            ref={(el) => { tabRefs.current[tab.id] = el; }}
            id={`tan-tab-${tab.id}`}
            role="tab"
            type="button"
            aria-selected={activeTab === tab.id}
            aria-controls={`tan-panel-${tab.id}`}
            tabIndex={activeTab === tab.id ? 0 : -1}
            className="tan-tab"
            onClick={() => setActiveTab(tab.id)}
            onKeyDown={(e) => handleTabKeyDown(e, idx)}
          >
            {t(tab.labelKey, tab.fallback)}
          </button>
        ))}
      </div>

      {/* TAB 1: DIRECTORY & SOURCE AUDIT */}
      <div
        id="tan-panel-directory"
        role="tabpanel"
        aria-labelledby="tan-tab-directory"
        hidden={activeTab !== 'directory'}
      >
        <section className="tan-panel" aria-labelledby="tan-authorities-heading">
          <h2 id="tan-authorities-heading" className="tan-panel-title">
            <ShieldCheck size={18} aria-hidden="true" /> Authority Mapping Across Workflow Steps
          </h2>
          <p className="tan-muted">
            Each step maps to its responsible Central, State, District, Municipal, or Institutional
            authority. Verify active submission portals directly — links open externally.
          </p>
          <div className="tan-steps-grid">
            {workflowSteps.map((step) => (
              <article
                key={step.id}
                className={`tan-step-card ${step.highlighted ? 'is-highlighted' : ''}`}
              >
                <span className="tan-badge">
                  Step {step.step} · {AUTHORITY_LEVEL_LABELS[step.authorityLevel]}
                </span>
                <strong>{step.title}</strong>
                <span className="tan-muted">{step.responsibleBody}</span>
                <p style={{ margin: '0.2rem 0', fontSize: '0.82rem' }}>{step.actionSummary}</p>
                <ExternalOfficialLink href={step.officialUrl} label={step.officialDestinationLabel} />
              </article>
            ))}
          </div>
        </section>

        <section className="tan-panel" aria-labelledby="tan-search-heading">
          <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem' }}>
            <h2 id="tan-search-heading" className="tan-panel-title" style={{ margin: 0 }}>
              <Filter size={18} aria-hidden="true" /> Search &amp; Combined Filters
            </h2>
            <button type="button" className="tan-btn" onClick={resetAllFilters}>
              <RotateCcw size={14} aria-hidden="true" /> Reset all filters
            </button>
          </div>
          <p className="tan-muted">
            Search by plain-language phrase (e.g. &quot;broken lock&quot;, &quot;wheelchair ramp&quot;,
            &quot;no water&quot;), authority (BBMP, NDMC, BMC, MoHUA), location, category, or record ID
            (<code>PTA-KA-BBMP-001</code>). Catalog v{TOILET_AUDIT_CATALOG_VERSION} · schema v{TOILET_AUDIT_SCHEMA_VERSION} · live status: <strong>{liveStatusLabel}</strong>.
          </p>

          <div className="tan-filter-grid">
            <div className="tan-field" style={{ gridColumn: '1 / -1' }}>
              <label htmlFor="tan-search-input">Search phrase, authority, location, category, or record ID</label>
              <div style={{ position: 'relative' }}>
                <Search
                  size={16}
                  aria-hidden="true"
                  style={{ position: 'absolute', left: '0.75rem', top: '50%', transform: 'translateY(-50%)', color: 'var(--text-muted)' }}
                />
                <input
                  id="tan-search-input"
                  type="search"
                  className="tan-input"
                  style={{ paddingLeft: '2.3rem' }}
                  value={filters.query}
                  onChange={(e) => setFilters((prev) => ({ ...prev, query: e.target.value }))}
                  placeholder="Try: wheelchair ramp, NDMC, Koramangala, 1916, or PTA-IN-MOHUA-001"
                />
              </div>
            </div>

            <div className="tan-field">
              <label htmlFor="tan-filter-authority">Authority level</label>
              <select
                id="tan-filter-authority"
                className="tan-select"
                value={filters.authorityLevel}
                onChange={(e) => setFilters((prev) => ({ ...prev, authorityLevel: e.target.value }))}
              >
                <option value="all">All authority levels</option>
                {Object.entries(AUTHORITY_LEVEL_LABELS).map(([val, label]) => (
                  <option key={val} value={val}>{label}</option>
                ))}
              </select>
            </div>

            <div className="tan-field">
              <label htmlFor="tan-filter-state">State / UT / Central</label>
              <select
                id="tan-filter-state"
                className="tan-select"
                value={filters.state}
                onChange={(e) => setFilters((prev) => ({ ...prev, state: e.target.value }))}
              >
                <option value="all">All jurisdictions</option>
                {STATES.map((st) => (
                  <option key={st} value={st}>{st}</option>
                ))}
              </select>
            </div>

            <div className="tan-field">
              <label htmlFor="tan-filter-category">Audit dimension / category</label>
              <select
                id="tan-filter-category"
                className="tan-select"
                value={filters.category}
                onChange={(e) => setFilters((prev) => ({ ...prev, category: e.target.value }))}
              >
                <option value="all">All categories</option>
                {Object.entries(SEARCH_CATEGORY_LABELS).map(([val, label]) => (
                  <option key={val} value={val}>{label}</option>
                ))}
              </select>
            </div>

            <div className="tan-field">
              <label htmlFor="tan-filter-type">Record type</label>
              <select
                id="tan-filter-type"
                className="tan-select"
                value={filters.recordType}
                onChange={(e) => setFilters((prev) => ({ ...prev, recordType: e.target.value }))}
              >
                <option value="all">All types</option>
                {Object.entries(RECORD_TYPE_LABELS).map(([val, label]) => (
                  <option key={val} value={val}>{label}</option>
                ))}
              </select>
            </div>

            <div className="tan-field">
              <label htmlFor="tan-filter-status">Verification status</label>
              <select
                id="tan-filter-status"
                className="tan-select"
                value={filters.verificationStatus}
                onChange={(e) => setFilters((prev) => ({ ...prev, verificationStatus: e.target.value }))}
              >
                <option value="all">All statuses</option>
                {Object.entries(VERIFICATION_STATUS_LABELS).map(([val, label]) => (
                  <option key={val} value={val}>{label}</option>
                ))}
              </select>
            </div>

            <div className="tan-field">
              <label htmlFor="tan-filter-freshness">Freshness filter</label>
              <select
                id="tan-filter-freshness"
                className="tan-select"
                value={filters.freshnessFilter}
                onChange={(e) => setFilters((prev) => ({ ...prev, freshnessFilter: e.target.value }))}
              >
                <option value="all">All (show stale warnings)</option>
                <option value="current_verified">Current verified only</option>
                <option value="stale_only">Stale / needs re-verification</option>
              </select>
            </div>

            <div className="tan-field">
              <label htmlFor="tan-filter-sort">Order results by</label>
              <select
                id="tan-filter-sort"
                className="tan-select"
                value={filters.sortBy}
                onChange={(e) => setFilters((prev) => ({ ...prev, sortBy: e.target.value }))}
              >
                {Object.entries(SORT_OPTION_LABELS).map(([val, label]) => (
                  <option key={val} value={val}>{label}</option>
                ))}
              </select>
            </div>
          </div>

          {activeFilterChips.length > 0 && (
            <div className="tan-chip-row" aria-label="Active filters">
              <strong style={{ fontSize: '0.82rem' }}>Active filters:</strong>
              {activeFilterChips.map((chip) => (
                <span key={chip.key} className="tan-chip">
                  <span>{chip.label}</span>
                  <button
                    type="button"
                    aria-label={`Remove ${chip.label} filter`}
                    onClick={() => clearSingleFilter(chip.key)}
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
          )}

          <p aria-live="polite" style={{ marginTop: '0.85rem', marginBottom: 0, fontSize: '0.88rem', fontWeight: 600 }}>
            Showing {searchResults.length} of {overlayRecords.length} catalog records.
          </p>
        </section>

        {overlayState === 'loading' && overlayRecords.length === 0 ? (
          <div role="status" aria-label="Loading catalog">
            <div className="tan-skeleton" />
            <div className="tan-skeleton" />
          </div>
        ) : searchResults.length === 0 ? (
          <section className="tan-panel" style={{ textAlign: 'center' }}>
            <AlertTriangle size={28} aria-hidden="true" />
            <h3 style={{ margin: '0.5rem 0' }}>No matching records or unavailable authority</h3>
            <p className="tan-muted" style={{ maxWidth: '560px', margin: '0 auto 1rem' }}>
              Your search or selected filters did not match any verified entry in the bundled catalog.
              Other municipalities are not guessed — check{' '}
              <ExternalOfficialLink href="https://sbmurban.org/" label="SBM-Urban" /> or{' '}
              <ExternalOfficialLink href="https://services.india.gov.in/" label="Government Services Portal" />.
            </p>
            <button type="button" className="tan-btn tan-btn--primary" onClick={resetAllFilters}>
              Reset all filters
            </button>
          </section>
        ) : (
          <div className="tan-records-list">
            {searchResults.map(({ record, matchScore, matchedFields, matchDisclaimer }) => {
              const isStale = Boolean(record.freshness?.isStale);
              const isConflicting = record.verificationStatus === VERIFICATION_STATUS.CONFLICTING;
              const badgeTone = record.freshness?.canPresentAsCurrentVerified
                ? 'tan-badge--ok'
                : isConflicting
                  ? 'tan-badge--danger'
                  : 'tan-badge--warn';
              const BadgeIcon = record.freshness?.canPresentAsCurrentVerified ? CheckCircle2 : ShieldAlert;

              return (
                <article
                  key={record.id}
                  className={`tan-record-card ${isStale ? 'is-stale' : ''} ${isConflicting ? 'is-conflicting' : ''}`}
                >
                  <div className="tan-badge-row">
                    <span className="tan-badge"><code>{record.id}</code></span>
                    <span className="tan-badge">{AUTHORITY_LEVEL_LABELS[record.authorityLevel]}</span>
                    <span className="tan-badge">{RECORD_TYPE_LABELS[record.recordType]}</span>
                    <span className={`tan-badge ${badgeTone}`}>
                      <BadgeIcon size={13} aria-hidden="true" />
                      <span>
                        {record.freshness?.canPresentAsCurrentVerified
                          ? 'Current verified source'
                          : isConflicting
                            ? 'Conflicting sources — verify before acting'
                            : isStale
                              ? 'Stale — not shown as current verified fact'
                              : (VERIFICATION_STATUS_LABELS[record.verificationStatus] || record.verificationStatus)}
                      </span>
                    </span>
                  </div>

                  <h3 style={{ margin: '0.2rem 0', fontSize: '1.1rem' }}>{record.title}</h3>
                  {record.plainLanguageTitle && (
                    <p style={{ margin: '0.15rem 0 0.5rem', fontWeight: 500, color: 'var(--text-secondary)' }}>
                      Plain language: {record.plainLanguageTitle}
                    </p>
                  )}

                  {!record.freshness?.canPresentAsCurrentVerified && (
                    <div className={`tan-notice ${isConflicting ? 'tan-notice--danger' : 'tan-notice--warning'}`} role="note">
                      <AlertTriangle size={16} aria-hidden="true" style={{ flexShrink: 0, marginTop: '2px' }} />
                      <div>
                        <strong>{isConflicting ? 'Source conflict flagged:' : 'Freshness warning:'}</strong>{' '}
                        {record.conflictNote || record.freshness?.reason}
                      </div>
                    </div>
                  )}

                  {/* Match explanation (never implies eligibility or live compliance) */}
                  <div className="tan-muted" style={{ marginBottom: '0.65rem', fontSize: '0.82rem' }}>
                    <strong>Matched on:</strong> {matchedFields.join(', ')} (score {matchScore}).{' '}
                    <span>{matchDisclaimer}</span>
                  </div>

                  {/* Provenance block */}
                  <div className="tan-sep-box" style={{ marginBottom: '0.75rem' }}>
                    <h4>Source Provenance</h4>
                    <div><strong>Title:</strong> {record.source?.title}</div>
                    <div><strong>Issuing Authority:</strong> {record.source?.issuingAuthority}</div>
                    <div><strong>Jurisdiction:</strong> {record.source?.jurisdiction} ({record.jurisdictionCode})</div>
                    <div>
                      <strong>Official URL:</strong>{' '}
                      <ExternalOfficialLink href={record.source?.url} label={record.source?.url} />
                    </div>
                    <div>
                      <strong>Publication date:</strong>{' '}
                      {record.source?.publicationDate || 'Not verified (null)'}
                      {record.source?.publicationDateNote ? ` — ${record.source.publicationDateNote}` : ''}
                    </div>
                    <div>
                      <strong>Last verified:</strong> {record.source?.lastVerifiedDate || 'Not recorded'} ·{' '}
                      <span>Freshness tier: <code>{record.freshness?.freshnessTier}</code> ({record.freshness?.maxAgeDays}d max)</span>
                    </div>
                  </div>

                  {/* 6-Dimension Audit Breakdown (for facility_audit records) */}
                  {record.auditDimensions && (
                    <div className="tan-dimensions-grid" aria-label="Six audit dimensions">
                      {Object.values(AUDIT_DIMENSIONS).map((dim) => {
                        const info = record.auditDimensions[dim];
                        if (!info) return null;
                        return (
                          <div key={dim} className="tan-dim-item">
                            <strong>{AUDIT_DIMENSION_LABELS[dim]}</strong>
                            <div style={{ margin: '0.2rem 0' }}>{info.summary}</div>
                            <span className="tan-muted" style={{ fontSize: '0.75rem' }}>
                              Data status: <strong>{FIELD_DATA_STATUS_LABELS[info.dataStatus] || info.dataStatus}</strong>
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {/* Strictly separated content blocks */}
                  <div className="tan-separation-grid">
                    <div className="tan-sep-box">
                      <h4>Official Requirements</h4>
                      <p style={{ margin: '0 0 0.3rem' }}><strong>Procedure:</strong> {record.procedure || 'Missing — check official source.'}</p>
                      <p style={{ margin: '0 0 0.3rem' }}><strong>Eligibility:</strong> {record.eligibility || 'Missing — check official source.'}</p>
                      <p style={{ margin: '0 0 0.3rem' }}><strong>Fees:</strong> {record.fees || 'Not published / missing.'}</p>
                      <p style={{ margin: '0 0 0.4rem' }}><strong>Deadlines:</strong> {record.deadlines || 'Not specified — confirm on official portal.'}</p>
                      {Array.isArray(record.officialRequirements) && record.officialRequirements.length > 0 && (
                        <ul>
                          {record.officialRequirements.map((reqText) => <li key={reqText}>{reqText}</li>)}
                        </ul>
                      )}
                    </div>

                    <div className="tan-sep-box">
                      <h4>Explanatory Tips (Non-Binding)</h4>
                      {Array.isArray(record.explanatoryTips) && record.explanatoryTips.length > 0 ? (
                        <ul>
                          {record.explanatoryTips.map((tip) => <li key={tip}>{tip}</li>)}
                        </ul>
                      ) : (
                        <p className="tan-muted" style={{ margin: 0 }}>No explanatory tips recorded.</p>
                      )}
                    </div>

                    <div className="tan-sep-box">
                      <h4>User Observations (Unverified)</h4>
                      {Array.isArray(record.userObservations) && record.userObservations.length > 0 ? (
                        <ul>
                          {record.userObservations.map((obs) => (
                            <li key={obs.label}><strong>{obs.label}:</strong> {obs.text}</li>
                          ))}
                        </ul>
                      ) : (
                        <p className="tan-muted" style={{ margin: 0 }}>
                          No public user observations embedded here. View moderated community reports separately on{' '}
                          <a href="/public-toilets">/public-toilets</a>.
                        </p>
                      )}
                    </div>

                    <div className="tan-sep-box">
                      <h4>Maintainer Notes</h4>
                      {Array.isArray(record.maintainerNotes) && record.maintainerNotes.length > 0 ? (
                        <ul>
                          {record.maintainerNotes.map((note) => <li key={note}>{note}</li>)}
                        </ul>
                      ) : (
                        <p className="tan-muted" style={{ margin: 0 }}>No maintainer notes recorded.</p>
                      )}
                    </div>
                  </div>

                  <div className="tan-actions-row tan-no-print">
                    <button
                      type="button"
                      className="tan-btn tan-btn--primary"
                      onClick={() => handleSelectRecordForAudit(record.id)}
                    >
                      <ClipboardCheck size={15} aria-hidden="true" /> Audit in Checklist
                    </button>
                    {record.contactDestination?.url && (
                      <ExternalOfficialLink
                        href={record.contactDestination.url}
                        label={record.contactDestination.helpline
                          ? `${record.contactDestination.label} (${record.contactDestination.helpline})`
                          : record.contactDestination.label}
                      />
                    )}
                    <button
                      type="button"
                      className="tan-btn"
                      onClick={() => {
                        setCorrectionRecordId(record.id);
                        setActiveTab('summary');
                      }}
                    >
                      Report wrong detail
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </div>

      {/* TAB 2: CHECKLIST & PRIVATE EVIDENCE */}
      <div
        id="tan-panel-checklist"
        role="tabpanel"
        aria-labelledby="tan-tab-checklist"
        hidden={activeTab !== 'checklist'}
      >
        <section className="tan-panel" aria-labelledby="tan-checklist-heading">
          <h2 id="tan-checklist-heading" className="tan-panel-title">
            <ClipboardCheck size={18} aria-hidden="true" /> Neutral Audit Checklist (No Account Required)
          </h2>
          <p className="tan-muted">
            Do not enter names, phone numbers, residential addresses, Aadhaar, PAN, OTPs, passwords,
            or payment credentials. Drafts saved below stay isolated in your browser under{' '}
            <code>{userId ? 'signed-in user scope' : 'guest scope'}</code>.
          </p>

          <div className="tan-filter-grid">
            <div className="tan-field">
              <label htmlFor="tan-chk-record">Target catalog record</label>
              <select
                id="tan-chk-record"
                className="tan-select"
                value={selectedRecordId}
                onChange={(e) => {
                  setSelectedRecordId(e.target.value);
                  setEditableSummary('');
                  setSummaryReviewed(false);
                }}
              >
                <option value="">General observation (no catalog record)</option>
                {overlayRecords.map((rec) => (
                  <option key={rec.id} value={rec.id}>{rec.id} — {rec.title}</option>
                ))}
              </select>
            </div>
            <div className="tan-field">
              <label htmlFor="tan-chk-category">Primary issue category</label>
              <select
                id="tan-chk-category"
                className="tan-select"
                value={issueCategory}
                onChange={(e) => {
                  setIssueCategory(e.target.value);
                  setSummaryReviewed(false);
                }}
              >
                {Object.entries(AUDIT_DIMENSION_LABELS).map(([val, label]) => (
                  <option key={val} value={val}>{label}</option>
                ))}
              </select>
            </div>
            <div className="tan-field">
              <label htmlFor="tan-chk-date">Date observed</label>
              <input
                id="tan-chk-date"
                type="date"
                className="tan-input"
                value={observationDate}
                onChange={(e) => {
                  setObservationDate(e.target.value);
                  setSummaryReviewed(false);
                }}
              />
            </div>
          </div>

          <div style={{ marginTop: '1rem' }}>
            {groupedChecklist.map((group) => (
              <fieldset key={group.dimension} className="tan-checklist-group">
                <legend>{group.label}</legend>
                {group.items.map((item) => (
                  <label key={item.id} className="tan-check-label">
                    <input
                      type="checkbox"
                      checked={checkedItems.includes(item.id)}
                      onChange={() => toggleChecklistItem(item.id)}
                    />
                    <span>
                      <strong>{item.label}</strong>
                      <span className="tan-muted" style={{ display: 'block', fontSize: '0.8rem' }}>
                        {item.plainHint}
                      </span>
                    </span>
                  </label>
                ))}
              </fieldset>
            ))}
          </div>

          <div className="tan-field">
            <label htmlFor="tan-chk-notes">Neutral observation notes (reported observation — unverified)</label>
            <textarea
              id="tan-chk-notes"
              className="tan-textarea"
              maxLength={1200}
              value={observationNotes}
              onChange={(e) => {
                setObservationNotes(e.target.value);
                setSummaryReviewed(false);
              }}
              placeholder="Example: At 18:30 on observation date, entrance ramp was clear, stall 2 latch was broken, and corridor light was off."
            />
            <span className="tan-muted" style={{ fontSize: '0.78rem' }}>
              {observationNotes.length}/1200 characters · Use neutral factual wording; avoid naming staff or making allegations.
            </span>
          </div>

          {notePiiHits.length > 0 && (
            <div className="tan-notice tan-notice--danger" role="alert" style={{ marginTop: '0.75rem' }}>
              <AlertTriangle size={16} aria-hidden="true" style={{ flexShrink: 0 }} />
              <span>
                Possible sensitive content detected ({notePiiHits.map((h) => h.label).join(', ')}).
                Remove it before saving or sharing.
              </span>
            </div>
          )}

          {/* Private local-only evidence section */}
          <div className="tan-sep-box" style={{ marginTop: '1rem' }}>
            <h3 style={{ margin: '0 0 0.4rem', fontSize: '0.96rem', display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
              <Upload size={16} aria-hidden="true" /> Optional Private Evidence (Local Browser Only)
            </h3>
            <div className="tan-notice tan-notice--warning" role="note">
              <ShieldAlert size={16} aria-hidden="true" style={{ flexShrink: 0, marginTop: '2px' }} />
              <div>
                <strong>Retention &amp; privacy before you attach a file:</strong> Files remain
                private in your browser memory during this session and are{' '}
                <strong>never uploaded to Civic Help Setu servers</strong> or published publicly.
                Only non-binary inventory metadata (sanitized filename, type, size, stripping status)
                is saved if you click <em>Save draft</em>. Never attach photos showing people, faces,
                identity documents, or private addresses.
              </div>
            </div>
            <p className="tan-muted" style={{ margin: '0.35rem 0 0.6rem', fontSize: '0.8rem' }}>
              {VISIBLE_PIXEL_EXPOSURE_NOTE} {PDF_METADATA_EXPOSURE_NOTE}
            </p>

            <div className="tan-field">
              <label htmlFor="tan-evidence-input">Attach JPEG, PNG, WebP, or PDF (max 5 MB, up to 5 items)</label>
              <input
                id="tan-evidence-input"
                type="file"
                accept=".jpg,.jpeg,.png,.webp,.pdf,image/jpeg,image/png,image/webp,application/pdf"
                onChange={handleEvidenceSelect}
                disabled={evidenceProcessing}
                style={{ minHeight: '44px' }}
              />
            </div>

            {evidenceProcessing && (
              <p role="status" className="tan-muted">Validating file and removing image metadata...</p>
            )}
            {evidenceError && (
              <div role="alert" className="tan-notice tan-notice--danger" style={{ marginTop: '0.6rem' }}>
                <AlertTriangle size={16} aria-hidden="true" style={{ flexShrink: 0 }} />
                <span>{evidenceError}</span>
              </div>
            )}

            {evidenceInventory.length > 0 && (
              <ul style={{ listStyle: 'none', padding: 0, margin: '0.75rem 0 0', display: 'grid', gap: '0.5rem' }}>
                {evidenceInventory.map((ev) => (
                  <li
                    key={ev.id}
                    style={{
                      display: 'flex',
                      flexWrap: 'wrap',
                      justifyContent: 'space-between',
                      gap: '0.5rem',
                      padding: '0.65rem',
                      borderRadius: '0.5rem',
                      border: '1px solid var(--border-main)',
                      background: 'var(--bg-surface)',
                    }}
                  >
                    <div>
                      <strong>{ev.sanitizedName}</strong> ({ev.mimeType}, {Math.max(1, Math.round((ev.byteLength || 0) / 1024))} KB)
                      <div className="tan-muted" style={{ fontSize: '0.78rem' }}>
                        <strong>{ev.metadataStripped ? 'Metadata stripped locally' : 'Manual metadata check required'}:</strong>{' '}
                        {ev.metadataNotice}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="tan-btn"
                      onClick={() => removeEvidence(ev.id)}
                      aria-label={`Remove ${ev.sanitizedName}`}
                    >
                      <Trash2 size={14} aria-hidden="true" /> Remove
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="tan-actions-row">
            <button type="button" className="tan-btn tan-btn--primary" onClick={handleSaveDraft}>
              Save draft (local browser)
            </button>
            <button type="button" className="tan-btn" onClick={handleLoadDraft}>
              Load saved draft
            </button>
            <button type="button" className="tan-btn" onClick={handleClearDraft}>
              Clear saved draft
            </button>
            <button
              type="button"
              className="tan-btn"
              onClick={() => {
                regenerateSummary();
                setActiveTab('summary');
              }}
            >
              Build Editable Summary →
            </button>
          </div>
          {draftMessage && (
            <p role="status" aria-live="polite" className="tan-muted" style={{ marginTop: '0.6rem' }}>
              {draftMessage}
            </p>
          )}
        </section>
      </div>

      {/* TAB 3: EDITABLE SUMMARY, EXPORT & CORRECTIONS */}
      <div
        id="tan-panel-summary"
        role="tabpanel"
        aria-labelledby="tan-tab-summary"
        hidden={activeTab !== 'summary'}
      >
        <section className="tan-panel" aria-labelledby="tan-summary-heading">
          <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem' }}>
            <h2 id="tan-summary-heading" className="tan-panel-title" style={{ margin: 0 }}>
              <FileText size={18} aria-hidden="true" /> Editable Summary &amp; Export
            </h2>
            <button type="button" className="tan-btn tan-no-print" onClick={regenerateSummary}>
              <RefreshCw size={14} aria-hidden="true" /> Regenerate from checklist
            </button>
          </div>
          <p className="tan-muted">
            Includes issue category, observation date, sanitized evidence inventory, and full official
            source context. Edit directly before copying, downloading, or printing.
          </p>

          <div className="tan-field">
            <label htmlFor="tan-editable-summary">Editable preparation summary (review before sharing)</label>
            <textarea
              id="tan-editable-summary"
              className="tan-textarea"
              style={{ minHeight: '260px', fontFamily: 'monospace', fontSize: '0.84rem' }}
              value={editableSummary}
              onChange={(e) => {
                setEditableSummary(e.target.value);
                setSummaryReviewed(false);
              }}
            />
          </div>

          <label className="tan-check-label tan-no-print" style={{ marginTop: '0.75rem' }}>
            <input
              id="tan-review-gate-checkbox"
              type="checkbox"
              checked={summaryReviewed}
              onChange={(e) => setSummaryReviewed(e.target.checked)}
            />
            <span>
              <strong>Required before export:</strong> I have reviewed this editable summary,
              removed any names, faces, phone numbers, case files, or allegations, and understand
              Civic Help Setu has <strong>not</strong> submitted this to any authority.
            </span>
          </label>

          <div className="tan-actions-row tan-no-print">
            <button
              type="button"
              className="tan-btn tan-btn--primary"
              disabled={!summaryReviewed || !editableSummary.trim()}
              onClick={handleCopySummary}
            >
              <Copy size={15} aria-hidden="true" /> Copy summary
            </button>
            <button
              type="button"
              className="tan-btn"
              disabled={!summaryReviewed || !editableSummary.trim()}
              onClick={handleDownloadTxt}
            >
              <Download size={15} aria-hidden="true" /> Download TXT
            </button>
            <button
              type="button"
              className="tan-btn"
              disabled={!summaryReviewed || !editableSummary.trim()}
              onClick={handleDownloadJson}
            >
              <Download size={15} aria-hidden="true" /> Download JSON
            </button>
            <button
              type="button"
              className="tan-btn"
              disabled={!summaryReviewed || !editableSummary.trim()}
              onClick={handlePrint}
            >
              <Printer size={15} aria-hidden="true" /> Print checklist
            </button>
          </div>
          {exportStatus && (
            <p role="status" aria-live="polite" className="tan-muted" style={{ marginTop: '0.6rem' }}>
              {exportStatus}
            </p>
          )}
        </section>

        {/* Zero-PII correction request form */}
        <section className="tan-panel tan-no-print" aria-labelledby="tan-correction-heading">
          <h2 id="tan-correction-heading" className="tan-panel-title">
            <AlertTriangle size={18} aria-hidden="true" /> Request a Record Correction (Zero-PII)
          </h2>
          <p className="tan-muted">
            Flag outdated URLs, changed hours, accessibility errors, or conflicting official notices.
            Corrections queue for Civic Help Setu maintainer review — they do <strong>not</strong>{' '}
            auto-edit live records or lodge a municipal complaint.
          </p>

          {correctionErrors.length > 0 && (
            <div role="alert" className="tan-notice tan-notice--danger">
              <AlertTriangle size={16} aria-hidden="true" style={{ flexShrink: 0 }} />
              <ul style={{ margin: 0, paddingLeft: '1.1rem' }}>
                {correctionErrors.map((err) => <li key={err}>{err}</li>)}
              </ul>
            </div>
          )}

          {correctionReceipt && (
            <div role="status" aria-live="polite" className="tan-notice tan-notice--success">
              <CheckCircle2 size={18} aria-hidden="true" style={{ flexShrink: 0 }} />
              <div>
                <strong>Queued for maintainer review:</strong> receipt{' '}
                <code>{correctionReceipt.receiptCode}</code>. {correctionReceipt.message}
              </div>
            </div>
          )}

          <form onSubmit={handleCorrectionSubmit} noValidate>
            <input
              type="text"
              name="website_trap"
              value={correctionHoneypot}
              onChange={(e) => setCorrectionHoneypot(e.target.value)}
              tabIndex={-1}
              autoComplete="off"
              aria-hidden="true"
              style={{ display: 'none' }}
            />
            <div className="tan-filter-grid">
              <div className="tan-field">
                <label htmlFor="tan-corr-record">Catalog record to flag</label>
                <select
                  id="tan-corr-record"
                  className="tan-select"
                  value={correctionRecordId}
                  onChange={(e) => setCorrectionRecordId(e.target.value)}
                >
                  {overlayRecords.map((rec) => (
                    <option key={rec.id} value={rec.id}>{rec.id} — {rec.title}</option>
                  ))}
                </select>
              </div>
              <div className="tan-field">
                <label htmlFor="tan-corr-reason">Correction reason</label>
                <select
                  id="tan-corr-reason"
                  className="tan-select"
                  value={correctionReason}
                  onChange={(e) => setCorrectionReason(e.target.value)}
                >
                  {Object.entries(CORRECTION_REASON_LABELS).map(([val, label]) => (
                    <option key={val} value={val}>{label}</option>
                  ))}
                </select>
              </div>
            </div>

            <div className="tan-field" style={{ marginTop: '0.75rem' }}>
              <label htmlFor="tan-corr-url">Optional supporting official URL (https://)</label>
              <input
                id="tan-corr-url"
                type="url"
                className="tan-input"
                value={correctionUrl}
                onChange={(e) => setCorrectionUrl(e.target.value)}
                placeholder="https://..."
              />
            </div>

            <div className="tan-field" style={{ marginTop: '0.75rem' }}>
              <label htmlFor="tan-corr-summary">Factual correction summary (no personal info)</label>
              <textarea
                id="tan-corr-summary"
                className="tan-textarea"
                maxLength={500}
                value={correctionSummary}
                onChange={(e) => setCorrectionSummary(e.target.value)}
                placeholder="Describe what changed or conflicts with an official public source. Never enter phone numbers, emails, Aadhaar, or names."
              />
            </div>

            <div className="tan-actions-row">
              <button type="submit" className="tan-btn tan-btn--primary" disabled={correctionSubmitting}>
                {correctionSubmitting ? 'Queuing correction...' : 'Queue correction for review'}
              </button>
            </div>
          </form>
        </section>
      </div>

      {/* TAB 4: MAINTAINER REVIEW QUEUE */}
      <div
        id="tan-panel-review"
        role="tabpanel"
        aria-labelledby="tan-tab-review"
        hidden={activeTab !== 'review'}
      >
        <ToiletAuditReviewQueue auth={auth} />
      </div>
    </div>
  );
}
