import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, History, Lock, RefreshCw, ShieldCheck } from 'lucide-react';
import {
  REVIEW_ACTIONS,
  REVIEW_ACTION_LABELS,
  VERIFICATION_STATUS_LABELS,
} from '../../constants/toiletAuditNetwork';
import {
  fetchMaintainerAuditTrail,
  fetchMaintainerReviewQueue,
  submitMaintainerReviewAction,
} from '../../services/toiletAuditNetworkClient';

export default function ToiletAuditReviewQueue({ auth }) {
  const userRole = auth?.user?.role || 'guest';
  const isUiAdmin = userRole === 'admin';
  const getSessionToken = auth?.getSessionToken;

  const [loading, setLoading] = useState(false);
  const [queueError, setQueueError] = useState('');
  const [statusMessage, setStatusMessage] = useState('');
  const [records, setRecords] = useState([]);
  const [pendingCorrections, setPendingCorrections] = useState([]);
  const [auditEntries, setAuditEntries] = useState([]);
  const [reviewerRef, setReviewerRef] = useState('');

  const [selectedId, setSelectedId] = useState('');
  const [action, setAction] = useState(REVIEW_ACTIONS.APPROVE);
  const [lastVerifiedDate, setLastVerifiedDate] = useState('');
  const [reason, setReason] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const loadQueue = useCallback(async () => {
    if (!isUiAdmin || typeof getSessionToken !== 'function') return;
    setLoading(true);
    setQueueError('');
    try {
      const token = await getSessionToken();
      if (!token) {
        setQueueError('Sign in with a maintainer session token to load the review queue.');
        return;
      }
      const [queueRes, auditRes] = await Promise.all([
        fetchMaintainerReviewQueue(token),
        fetchMaintainerAuditTrail(token),
      ]);
      if (!queueRes.ok) {
        setQueueError(queueRes.error || 'Server refused access to the maintainer review queue.');
        return;
      }
      const loadedRecords = queueRes.data?.records || [];
      setRecords(loadedRecords);
      setPendingCorrections(queueRes.data?.pendingCorrections || []);
      setReviewerRef(queueRes.data?.reviewerRef || '');
      if (loadedRecords[0]?.id) {
        setSelectedId((prev) => prev || loadedRecords[0].id);
      }
      if (auditRes.ok) {
        setAuditEntries(auditRes.data?.entries || []);
      }
    } catch {
      setQueueError('Unable to reach the maintainer review endpoint.');
    } finally {
      setLoading(false);
    }
  }, [isUiAdmin, getSessionToken]);

  useEffect(() => {
    if (isUiAdmin) {
      loadQueue();
    }
  }, [isUiAdmin, loadQueue]);

  const selectedRecord = records.find((r) => r.id === selectedId) || null;

  const handleReviewSubmit = async (e) => {
    e.preventDefault();
    setQueueError('');
    setStatusMessage('');

    if (!selectedRecord) {
      setQueueError('Select a source record to review.');
      return;
    }
    if (reason.trim().length < 5) {
      setQueueError('Enter a maintainer review reason (at least 5 characters).');
      return;
    }

    setSubmitting(true);
    try {
      const token = await getSessionToken?.();
      const res = await submitMaintainerReviewAction(token, {
        recordId: selectedRecord.id,
        action,
        reason: reason.trim(),
        expectedRevision: selectedRecord.revision || 1,
        ...(lastVerifiedDate ? { lastVerifiedDate } : {}),
      });
      if (!res.ok) {
        setQueueError(res.error || 'Review action could not be saved.');
        return;
      }
      setStatusMessage(
        `Saved ${action} on ${selectedRecord.id} (rev ${res.data?.review?.revision}). Logged with pseudonymous attribution.`,
      );
      setReason('');
      setLastVerifiedDate('');
      await loadQueue();
    } finally {
      setSubmitting(false);
    }
  };

  if (!isUiAdmin) {
    return (
      <section className="tan-panel" aria-labelledby="tan-review-gate-heading">
        <h2 id="tan-review-gate-heading" className="tan-panel-title">
          <Lock size={18} aria-hidden="true" /> Maintainer Review Queue (Restricted)
        </h2>
        <div className="tan-notice tan-notice--warning" role="status">
          <AlertTriangle size={18} aria-hidden="true" style={{ flexShrink: 0 }} />
          <div>
            <strong>Server-enforced maintainer access required.</strong> Only accounts with{' '}
            <code>publicMetadata.role = &quot;admin&quot;</code> verified on the server by Clerk may
            approve, flag, or retire catalog records. Roles are never inferred from email addresses
            or display names.
          </div>
        </div>
        <p className="tan-muted">
          If you noticed an outdated link, wrong hours, or conflicting portal notice, use the{' '}
          <strong>Summary, Export &amp; Corrections</strong> tab to queue a zero-PII correction request.
        </p>
      </section>
    );
  }

  return (
    <section className="tan-panel" aria-labelledby="tan-review-heading">
      <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', gap: '0.75rem', alignItems: 'center' }}>
        <h2 id="tan-review-heading" className="tan-panel-title" style={{ margin: 0 }}>
          <ShieldCheck size={18} aria-hidden="true" /> Maintainer Source Review Queue
        </h2>
        <button type="button" className="tan-btn" onClick={loadQueue} disabled={loading}>
          <RefreshCw size={15} aria-hidden="true" /> {loading ? 'Refreshing...' : 'Refresh queue'}
        </button>
      </div>
      <p className="tan-muted">
        Approving, correcting, or retiring records updates the live review overlay with optimistic
        concurrency checks and appends an immutable audit entry
        {reviewerRef ? ` attributed to ${reviewerRef}` : ''}.
      </p>

      {queueError && (
        <div className="tan-notice tan-notice--danger" role="alert">
          <AlertTriangle size={17} aria-hidden="true" style={{ flexShrink: 0 }} />
          <span>{queueError}</span>
        </div>
      )}
      {statusMessage && (
        <div className="tan-notice tan-notice--success" role="status" aria-live="polite">
          <CheckCircle2 size={17} aria-hidden="true" style={{ flexShrink: 0 }} />
          <span>{statusMessage}</span>
        </div>
      )}

      <form onSubmit={handleReviewSubmit} style={{ marginTop: '1rem' }}>
        <div className="tan-filter-grid">
          <div className="tan-field">
            <label htmlFor="tan-rev-record">Catalog record</label>
            <select
              id="tan-rev-record"
              className="tan-select"
              value={selectedId}
              onChange={(e) => setSelectedId(e.target.value)}
            >
              {records.map((rec) => (
                <option key={rec.id} value={rec.id}>
                  {rec.id} — {rec.title} ({VERIFICATION_STATUS_LABELS[rec.verificationStatus] || rec.verificationStatus}, rev {rec.revision || 1})
                </option>
              ))}
            </select>
          </div>
          <div className="tan-field">
            <label htmlFor="tan-rev-action">Review action</label>
            <select
              id="tan-rev-action"
              className="tan-select"
              value={action}
              onChange={(e) => setAction(e.target.value)}
            >
              {Object.entries(REVIEW_ACTION_LABELS).map(([val, label]) => (
                <option key={val} value={val}>{label}</option>
              ))}
            </select>
          </div>
          <div className="tan-field">
            <label htmlFor="tan-rev-date">Verified date (optional, YYYY-MM-DD)</label>
            <input
              id="tan-rev-date"
              type="date"
              className="tan-input"
              value={lastVerifiedDate}
              onChange={(e) => setLastVerifiedDate(e.target.value)}
            />
          </div>
        </div>

        <div className="tan-field" style={{ marginTop: '0.85rem' }}>
          <label htmlFor="tan-rev-reason">Mandatory review reason (no personal data)</label>
          <textarea
            id="tan-rev-reason"
            className="tan-textarea"
            maxLength={400}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="Cite the inspected official circular, portal status, or correction basis."
          />
        </div>

        <div className="tan-actions-row">
          <button type="submit" className="tan-btn tan-btn--primary" disabled={submitting || !selectedRecord}>
            {submitting ? 'Saving decision...' : 'Record maintainer decision'}
          </button>
        </div>
      </form>

      <h3 style={{ marginTop: '1.5rem', fontSize: '1rem' }}>
        Pending zero-PII correction requests ({pendingCorrections.length})
      </h3>
      {pendingCorrections.length === 0 ? (
        <p className="tan-muted">No pending correction requests in your jurisdiction.</p>
      ) : (
        <div className="tan-table-wrap" role="region" aria-label="Pending correction requests" tabIndex={0}>
          <table className="tan-table">
            <thead>
              <tr>
                <th scope="col">Receipt</th>
                <th scope="col">Record ID</th>
                <th scope="col">Reason</th>
                <th scope="col">Summary</th>
                <th scope="col">Submitted</th>
              </tr>
            </thead>
            <tbody>
              {pendingCorrections.map((item) => (
                <tr key={item.receiptCode}>
                  <td><code>{item.receiptCode}</code></td>
                  <td><code>{item.recordId}</code></td>
                  <td>{item.reasonCode}</td>
                  <td>{item.summary}</td>
                  <td>{item.submittedAt ? String(item.submittedAt).slice(0, 10) : '-'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <h3 style={{ marginTop: '1.5rem', fontSize: '1rem', display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
        <History size={16} aria-hidden="true" /> Append-only review audit trail ({auditEntries.length})
      </h3>
      {auditEntries.length === 0 ? (
        <p className="tan-muted">No maintainer review changes recorded yet.</p>
      ) : (
        <div className="tan-table-wrap" role="region" aria-label="Review audit log" tabIndex={0}>
          <table className="tan-table">
            <thead>
              <tr>
                <th scope="col">Timestamp</th>
                <th scope="col">Record</th>
                <th scope="col">Action</th>
                <th scope="col">Status Change</th>
                <th scope="col">Reviewer</th>
                <th scope="col">Reason</th>
              </tr>
            </thead>
            <tbody>
              {auditEntries.map((entry) => (
                <tr key={entry.auditId}>
                  <td>{entry.timestamp ? String(entry.timestamp).slice(0, 19).replace('T', ' ') : '-'}</td>
                  <td><code>{entry.recordId}</code> (rev {entry.nextRevision})</td>
                  <td>{entry.action}</td>
                  <td>{entry.previousStatus} → {entry.nextStatus}</td>
                  <td><code>{entry.reviewerRef}</code></td>
                  <td>{entry.reason}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
