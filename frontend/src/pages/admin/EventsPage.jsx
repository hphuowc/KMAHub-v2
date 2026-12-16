import { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { KmaApi, isAbortError } from '../../core/api.js';
import { downloadCsv, formatEventTimeRange } from '../../core/dataStore.js';
import {
  broadcastEventsChanged,
  subscribeEventsChanged,
  formatMetaSeparator,
} from '../../core/listUtils.js';
import { useTableSelection } from '../../hooks/useTableSelection.js';
import { useFeedback } from '../../context/FeedbackContext.jsx';
import Modal from '../../components/Modal.jsx';
import Pagination from '../../components/Pagination.jsx';
import BulkSelectionBar from '../../components/BulkSelectionBar.jsx';
import LoadErrorState from '../../components/LoadErrorState.jsx';
import EventStatusBadge from '../../components/EventStatusBadge.jsx';

function normalizeConfirmTitle(val) {
  return String(val || '')
    .trim()
    .replace(/\s+/g, ' ');
}

export default function EventsPage() {
  const { toast, confirm } = useFeedback();
  const [searchParams, setSearchParams] = useSearchParams();

  const [events, setEvents] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [bulkBusy, setBulkBusy] = useState(false);
  const [busyEventIds, setBusyEventIds] = useState(() => new Set());
  const reqSeqRef = useRef(0);
  const initialUrlPageRef = useRef(Math.max(1, parseInt(searchParams.get('page') || '1', 10) || 1));
  const urlPageAppliedRef = useRef(false);

  const addBusyEvent = useCallback((id) => {
    setBusyEventIds((prev) => {
      const next = new Set(prev);
      next.add(id);
      return next;
    });
  }, []);

  const removeBusyEvent = useCallback((id) => {
    setBusyEventIds((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
  }, []);

  const [statusFilter, setStatusFilter] = useState(() => {
    const raw = searchParams.get('status') || 'all';
    return ['all', 'upcoming', 'ongoing', 'ended'].includes(raw) ? raw : 'all';
  }); // all | upcoming | ongoing | ended
  const [modFilter, setModFilter] = useState(() => {
    const raw = searchParams.get('mod') || 'all';
    return ['all', 'approved', 'locked'].includes(raw) ? raw : 'all';
  }); // all | approved | locked
  const [searchTerm, setSearchTerm] = useState(() => searchParams.get('q') || '');
  const [detailEvent, setDetailEvent] = useState(null);

  const [reasonModal, setReasonModal] = useState(null);
  const [reasonText, setReasonText] = useState('');
  const [confirmTitleText, setConfirmTitleText] = useState('');
  const [reasonError, setReasonError] = useState('');
  const [reasonSubmitting, setReasonSubmitting] = useState(false);

  const [btcOptions, setBtcOptions] = useState([]);
  const [btcOptionsLoading, setBtcOptionsLoading] = useState(false);
  const [transferModalEvent, setTransferModalEvent] = useState(null);
  const [transferTargetId, setTransferTargetId] = useState('');
  const [transferReason, setTransferReason] = useState('');
  const [transferError, setTransferError] = useState('');
  const [transferSubmitting, setTransferSubmitting] = useState(false);

  const loadEvents = useCallback(async (silent = false) => {
    const reqId = ++reqSeqRef.current;
    if (!silent) {
      setLoading(true);
      setLoadError('');
    }
    try {
      const res = await KmaApi.get('/admin/events');
      if (reqSeqRef.current !== reqId) return;
      if (Array.isArray(res)) setEvents(res);
      setLoadError('');
    } catch (err) {
      if (isAbortError(err) || reqSeqRef.current !== reqId) return;
      if (!silent) {
        const msg = err.message || 'Không thể tải danh sách sự kiện toàn trường.';
        setLoadError(msg);
        toast.error(msg);
      }
    } finally {
      if (!silent && reqSeqRef.current === reqId) setLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    document.title = 'Giám sát sự kiện — KMA Hub';
    loadEvents(false);
    return subscribeEventsChanged(() => loadEvents(true));
  }, [loadEvents]);

  const filtered = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return events.filter((ev) => {
      const mod = ev.moderation_status || 'approved';
      const modOk = modFilter === 'all' || mod === modFilter;

      const evStatus = ev.status || 'upcoming';
      const statusOk =
        statusFilter === 'all' ||
        (statusFilter === 'upcoming' && evStatus === 'upcoming') ||
        (statusFilter === 'ongoing' && evStatus === 'ongoing') ||
        (statusFilter === 'ended' && (evStatus === 'ended' || evStatus === 'cancelled'));

      const qOk =
        !q ||
        (ev.title || '').toLowerCase().includes(q) ||
        (ev.organizer_name || '').toLowerCase().includes(q) ||
        (ev.location_name || '').toLowerCase().includes(q);
      return modOk && statusOk && qOk;
    });
  }, [events, statusFilter, modFilter, searchTerm]);

  const {
    page,
    setPage,
    pageSize,
    setPageSize,
    pagedItems: paged,
    selectedIds,
    setSelectedIds,
    selectableIds: filteredIds,
    selectablePageIds: pageIds,
    allPageSelected,
    somePageSelected,
    allFilteredSelected,
    toggleSelectPage,
    toggleSelectRow,
    selectAllFiltered,
    clearSelection,
  } = useTableSelection(filtered, {
    getId: (ev) => ev.id,
  });

  const lastSyncedSearchRef = useRef(searchParams.toString());

  useEffect(() => {
    if (!loading && !urlPageAppliedRef.current) {
      urlPageAppliedRef.current = true;
      if (initialUrlPageRef.current > 1) setPage(initialUrlPageRef.current);
    }
  }, [loading, setPage]);

  useEffect(() => {
    const current = searchParams.toString();
    if (current === lastSyncedSearchRef.current) return;
    lastSyncedSearchRef.current = current;
    const rawStatus = searchParams.get('status') || 'all';
    setStatusFilter(['all', 'upcoming', 'ongoing', 'ended'].includes(rawStatus) ? rawStatus : 'all');
    const rawMod = searchParams.get('mod') || 'all';
    setModFilter(['all', 'approved', 'locked'].includes(rawMod) ? rawMod : 'all');
    setSearchTerm(searchParams.get('q') || '');
    const urlPage = Math.max(1, parseInt(searchParams.get('page') || '1', 10) || 1);
    setPage(urlPage);
  }, [searchParams, setPage]);

  useEffect(() => {
    const next = new URLSearchParams(lastSyncedSearchRef.current);
    if (statusFilter !== 'all') next.set('status', statusFilter);
    else next.delete('status');
    if (modFilter !== 'all') next.set('mod', modFilter);
    else next.delete('mod');
    if (searchTerm.trim()) next.set('q', searchTerm.trim());
    else next.delete('q');
    if (urlPageAppliedRef.current) {
      if (page > 1) next.set('page', String(page));
      else next.delete('page');
    }
    const nextStr = next.toString();
    if (nextStr !== lastSyncedSearchRef.current) {
      lastSyncedSearchRef.current = nextStr;
      setSearchParams(next, { replace: true });
    }
  }, [statusFilter, modFilter, searchTerm, page, setSearchParams]);

  const openReasonModal = (config) => {
    setReasonText('');
    setConfirmTitleText('');
    setReasonError('');
    setReasonModal(config);
  };

  const closeReasonModal = () => {
    if (reasonSubmitting) return;
    setReasonModal(null);
    setReasonText('');
    setConfirmTitleText('');
    setReasonError('');
  };

  const executeBulkAction = async (action, ids, reason) => {
    const verb = action === 'delete' ? 'xóa' : action === 'lock' ? 'tạm khóa' : 'mở khóa';
    setBulkBusy(true);
    let totalSucceeded = 0;
    let totalSkipped = 0;
    try {
      const CHUNK = 500;
      for (let i = 0; i < ids.length; i += CHUNK) {
        const chunkIds = ids.slice(i, i + CHUNK);
        const res = await KmaApi.post('/admin/events/bulk-action', {
          action,
          event_ids: chunkIds,
          reason,
        });
        totalSucceeded += Number(res?.succeeded_count ?? 0);
        totalSkipped += Number(res?.skipped_count ?? 0);
      }

      await loadEvents();
      setSelectedIds(new Set());
      broadcastEventsChanged();

      if (totalSucceeded > 0 && totalSkipped > 0) {
        const forceHint =
          action === 'delete'
            ? ' Sự kiện đã phát sinh điểm danh cần xóa cưỡng bức riêng từng sự kiện.'
            : '';
        toast.warning(
          `Đã ${verb} thành công ${totalSucceeded} sự kiện (bỏ qua ${totalSkipped} sự kiện).${forceHint}`
        );
      } else if (totalSucceeded > 0) {
        toast.success(`Đã ${verb} thành công ${totalSucceeded} sự kiện.`);
      } else {
        const forceHint =
          action === 'delete'
            ? ' Các sự kiện đã phát sinh điểm danh chỉ có thể xóa cưỡng bức từng sự kiện.'
            : '';
        toast.warning(`Không có sự kiện nào được ${verb} (bỏ qua ${totalSkipped}).${forceHint}`);
      }
      return true;
    } catch (err) {
      if (totalSucceeded > 0) {
        await loadEvents(true);
        broadcastEventsChanged();
      }
      toast.error(err.message || `Không thể thực hiện thao tác ${verb} hàng loạt.`);
      return false;
    } finally {
      setBulkBusy(false);
    }
  };

  const openTransferModal = async (ev) => {
    setTransferModalEvent(ev);
    setTransferTargetId('');
    setTransferReason('');
    setTransferError('');
    setBtcOptionsLoading(true);
    try {
      const res = await KmaApi.get('/admin/users?role=btc&status=active');
      const items = Array.isArray(res) ? res : Array.isArray(res?.items) ? res.items : [];
      const activeBtcs = items.filter(
        (u) => u && u.role === 'btc' && u.is_active !== false && String(u.id) !== String(ev.organizer_id)
      );
      setBtcOptions(activeBtcs);
    } catch (err) {
      setBtcOptions([]);
      setTransferError(err.message || 'Không thể tải danh sách tài khoản BTC đang hoạt động.');
    } finally {
      setBtcOptionsLoading(false);
    }
  };

  const closeTransferModal = () => {
    if (transferSubmitting) return;
    setTransferModalEvent(null);
    setTransferTargetId('');
    setTransferReason('');
    setTransferError('');
  };

  const handleTransferSubmit = async (e) => {
    e.preventDefault();
    if (!transferModalEvent || transferSubmitting) return;
    if (!transferTargetId) {
      setTransferError('Vui lòng chọn Ban Tổ Chức nhận bàn giao.');
      return;
    }
    setTransferError('');
    setTransferSubmitting(true);
    try {
      const updated = await KmaApi.patch(
        `/admin/events/${encodeURIComponent(transferModalEvent.id)}/transfer-organizer`,
        {
          new_organizer_id: transferTargetId,
          reason: transferReason.trim() || undefined,
        }
      );
      setEvents((prev) => prev.map((item) => (item.id === transferModalEvent.id ? updated : item)));
      if (detailEvent?.id === transferModalEvent.id) {
        setDetailEvent(updated);
      }
      broadcastEventsChanged();
      toast.success(`Đã chuyển quyền phụ trách sự kiện "${transferModalEvent.title}" thành công.`);
      setTransferModalEvent(null);
      setTransferTargetId('');
      setTransferReason('');
    } catch (err) {
      const msg = err.message || 'Không thể chuyển quyền phụ trách sự kiện.';
      setTransferError(msg);
      toast.error(msg);
    } finally {
      setTransferSubmitting(false);
    }
  };

  const handleToggleLockEvent = async (ev) => {
    if (busyEventIds.has(ev.id)) return;
    const isLocked = ev.moderation_status === 'locked';
    if (isLocked) {
      addBusyEvent(ev.id);
      try {
        const updated = await KmaApi.patch(
          `/admin/events/${encodeURIComponent(ev.id)}/moderation`,
          { moderation_status: 'approved', reason: 'Admin mở khóa sự kiện.' }
        );
        setEvents((prev) => prev.map((item) => (item.id === ev.id ? updated : item)));
        broadcastEventsChanged();
        toast.success(`Đã mở khóa sự kiện "${ev.title}".`);
      } catch (err) {
        toast.error(err.message || 'Không thể mở khóa sự kiện.');
      } finally {
        removeBusyEvent(ev.id);
      }
      return;
    }

    openReasonModal({
      mode: 'lock',
      event: ev,
      title: `Tạm khóa sự kiện — ${ev.title}`,
      message: 'Nhập lý do tạm khóa để thông báo cho Ban Tổ Chức:',
      placeholder: 'Nhập lý do tạm khóa sự kiện...',
      confirmText: 'Tạm khóa sự kiện',
      danger: false,
    });
  };

  const handleDeleteEvent = (ev) => {
    if (busyEventIds.has(ev.id)) return;
    const isForceDelete = !ev.can_delete;

    if (isForceDelete) {
      const regCount = ev.current_seats ?? 0;
      const attCount = ev.attended_count ?? 0;
      openReasonModal({
        mode: 'delete',
        force: true,
        expectedTitle: ev.title,
        event: ev,
        title: `Xóa cưỡng bức sự kiện — ${ev.title}`,
        warningTitle: 'Cảnh báo xóa vĩnh viễn dữ liệu điểm danh & ĐRL',
        warningBody:
          (ev.delete_block_reason || 'Sự kiện đã phát sinh dữ liệu điểm danh hoặc đang diễn ra.') +
          ` Hiện có ${regCount} sinh viên đăng ký (${attCount} SV đã điểm danh hợp lệ). Xóa cưỡng bức sẽ xóa sạch toàn bộ bản ghi điểm danh, đơn bù, ảnh minh chứng và điểm rèn luyện liên quan — không thể hoàn tác!`,
        message: 'Nhập lý do xóa cưỡng bức (ví dụ: Dọn sự kiện test hệ thống) để ghi nhật ký kiểm toán:',
        placeholder: 'Nhập lý do xóa cưỡng bức...',
        confirmText: 'Xóa cưỡng bức vĩnh viễn',
        danger: true,
      });
      return;
    }

    const regNote =
      (ev.current_seats ?? 0) > 0
        ? ` Hiện có ${ev.current_seats} sinh viên đã đăng ký sẽ nhận được thông báo hủy.`
        : '';
    openReasonModal({
      mode: 'delete',
      force: false,
      event: ev,
      title: `Xóa sự kiện — ${ev.title}`,
      message: `Hành động này sẽ xóa vĩnh viễn sự kiện khỏi hệ thống.${regNote} Nhập lý do xóa để lưu nhật ký và thông báo cho BTC:`,
      placeholder: 'Nhập lý do xóa sự kiện...',
      confirmText: 'Xóa vĩnh viễn',
      danger: true,
    });
  };

  const handleReasonSubmit = async (e) => {
    e.preventDefault();
    if (!reasonModal || reasonSubmitting) return;
    if (reasonModal.force) {
      const expected = normalizeConfirmTitle(reasonModal.expectedTitle);
      if (normalizeConfirmTitle(confirmTitleText) !== expected) {
        setReasonError(`Vui lòng nhập chính xác tên sự kiện "${expected}" để xác nhận.`);
        return;
      }
    }
    const trimmed = reasonText.trim();
    if (!trimmed) {
      setReasonError('Vui lòng nhập lý do trước khi xác nhận.');
      return;
    }
    setReasonError('');
    setReasonSubmitting(true);

    try {
      if (reasonModal.mode === 'lock' && reasonModal.event) {
        const ev = reasonModal.event;
        addBusyEvent(ev.id);
        try {
          const updated = await KmaApi.patch(
            `/admin/events/${encodeURIComponent(ev.id)}/moderation`,
            { moderation_status: 'locked', reason: trimmed }
          );
          setEvents((prev) => prev.map((item) => (item.id === ev.id ? updated : item)));
          broadcastEventsChanged();
          toast.warning(`Đã tạm khóa sự kiện "${ev.title}".`);
          setReasonModal(null);
          setReasonText('');
          setConfirmTitleText('');
        } finally {
          removeBusyEvent(ev.id);
        }
      } else if (reasonModal.mode === 'delete' && reasonModal.event) {
        const ev = reasonModal.event;
        addBusyEvent(ev.id);
        try {
          const qs = new URLSearchParams({ reason: trimmed });
          if (reasonModal.force) {
            qs.set('force', 'true');
            qs.set('confirm_title', confirmTitleText.trim());
          }
          const res = await KmaApi.del(
            `/admin/events/${encodeURIComponent(ev.id)}?${qs.toString()}`
          );
          setEvents((prev) => prev.filter((item) => item.id !== ev.id));
          setSelectedIds((prev) => {
            if (!prev.has(ev.id)) return prev;
            const next = new Set(prev);
            next.delete(ev.id);
            return next;
          });
          if (detailEvent?.id === ev.id) {
            setDetailEvent(null);
          }
          broadcastEventsChanged();
          toast.success(res?.message || `Đã xóa sự kiện "${ev.title}".`);
          setReasonModal(null);
          setReasonText('');
          setConfirmTitleText('');
        } finally {
          removeBusyEvent(ev.id);
        }
      } else if (reasonModal.mode === 'bulk_lock' && reasonModal.ids) {
        const ok = await executeBulkAction('lock', reasonModal.ids, trimmed);
        if (ok) {
          setReasonModal(null);
          setReasonText('');
          setConfirmTitleText('');
        }
      } else if (reasonModal.mode === 'bulk_delete' && reasonModal.ids) {
        const ok = await executeBulkAction('delete', reasonModal.ids, trimmed);
        if (ok) {
          setReasonModal(null);
          setReasonText('');
          setConfirmTitleText('');
        }
      }
    } catch (err) {
      const msg = err.message || 'Không thể hoàn tất thao tác quản trị sự kiện.';
      setReasonError(msg);
      toast.error(msg);
    } finally {
      setReasonSubmitting(false);
    }
  };

  const handleBulkAction = async (action) => {
    const ids = Array.from(selectedIds);
    if (ids.length === 0) return;

    if (action === 'lock') {
      openReasonModal({
        mode: 'bulk_lock',
        ids,
        title: `Tạm khóa ${ids.length} sự kiện đã chọn`,
        message: 'Nhập lý do tạm khóa để thông báo cho Ban Tổ Chức:',
        placeholder: 'Nhập lý do tạm khóa...',
        confirmText: 'Tạm khóa đã chọn',
        danger: false,
      });
      return;
    }
    if (action === 'delete') {
      openReasonModal({
        mode: 'bulk_delete',
        ids,
        title: `Xóa ${ids.length} sự kiện đã chọn`,
        message:
          'Các sự kiện chưa phát sinh dữ liệu điểm danh sẽ bị xóa vĩnh viễn (các sự kiện đã có dữ liệu bảo vệ sẽ được bỏ qua). Nhập lý do xóa:',
        placeholder: 'Nhập lý do xóa...',
        confirmText: 'Xóa đã chọn',
        danger: true,
      });
      return;
    }
    if (action === 'unlock') {
      const ok = await confirm({
        title: `Mở khóa ${ids.length} sự kiện đã chọn`,
        message: `Công khai trở lại ${ids.length} sự kiện đã chọn trên toàn hệ thống?`,
        confirmText: 'Mở khóa đã chọn',
      });
      if (!ok) return;
      await executeBulkAction('unlock', ids, 'Admin mở khóa hàng loạt sự kiện.');
    }
  };

  const handleExportSchoolCsv = () => {
    downloadCsv(
      'giam_sat_su_kien_toan_truong_kma.csv',
      ['Mã sự kiện', 'Tên sự kiện', 'Đơn vị tổ chức', 'Địa điểm', 'Đăng ký', 'Điểm danh', 'ĐRL', 'Trạng thái giám sát'],
      filtered.map((ev) => [
        ev.id,
        ev.title,
        ev.organizer_name || 'BTC KMA',
        ev.location_name,
        `${ev.current_seats ?? 0}/${ev.max_seats ?? 0}`,
        ev.attended_count ?? 0,
        `+${ev.drl_points ?? 0}`,
        ev.moderation_status === 'locked' ? 'Tạm khóa' : 'Đang công khai',
      ])
    );
    toast.success(`Đã xuất báo cáo toàn trường (${filtered.length} sự kiện).`);
  };

  const lockedCount = events.filter((e) => e.moderation_status === 'locked').length;
  const approvedCount = events.length - lockedCount;
  const upcomingCount = events.filter((e) => (e.status || 'upcoming') === 'upcoming').length;
  const ongoingCount = events.filter((e) => e.status === 'ongoing').length;
  const endedCount = events.filter((e) => e.status === 'ended' || e.status === 'cancelled').length;

  return (
    <>
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'flex-start',
          marginBottom: 24,
          flexWrap: 'wrap',
          gap: 12,
        }}
      >
        <h1 style={{ fontSize: 26, fontWeight: 800, color: 'var(--color-text-primary)', margin: 0 }}>
          Giám sát sự kiện toàn trường
        </h1>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button
            type="button"
            className="btn btn-outline btn-sm"
            disabled={filtered.length === 0}
            onClick={handleExportSchoolCsv}
          >
            Xuất danh sách đang lọc (CSV)
          </button>
        </div>
      </div>

      <div className="grid grid-cols-4 gap-6" style={{ marginBottom: 24 }}>
        <div className="stat-card">
          <div className="stat-label">Tổng sự kiện toàn trường</div>
          <div className="stat-value">
            {loading ? '—' : events.length.toLocaleString('vi-VN')}
          </div>
        </div>
        <div className="stat-card">
          <div className="stat-label">Đang công khai</div>
          <div className="stat-value" style={{ color: 'var(--color-success)' }}>
            {loading ? '—' : approvedCount.toLocaleString('vi-VN')}
          </div>
        </div>
        <div className="stat-card">
          <div className="stat-label">Đang diễn ra</div>
          <div className="stat-value text-primary">
            {loading ? '—' : ongoingCount.toLocaleString('vi-VN')}
          </div>
        </div>
        <div className="stat-card">
          <div className="stat-label">Đang tạm khóa</div>
          <div className="stat-value" style={{ color: 'var(--color-error)' }}>
            {loading ? '—' : lockedCount.toLocaleString('vi-VN')}
          </div>
        </div>
      </div>

      <div className="card" style={{ marginBottom: 20 }}>
        <div className="card-body kma-filter-toolbar">
          <div className="kma-filter-row">
            <div className="filter-tabs">
              {[
                { key: 'all', label: `Tất cả (${events.length})` },
                { key: 'upcoming', label: `Sắp diễn ra (${upcomingCount})` },
                { key: 'ongoing', label: `Đang diễn ra (${ongoingCount})` },
                { key: 'ended', label: `Đã kết thúc (${endedCount})` },
              ].map((t) => (
                <button
                  key={t.key}
                  type="button"
                  className={`filter-tab${statusFilter === t.key ? ' active' : ''}`}
                  onClick={() => {
                    setStatusFilter(t.key);
                    setPage(1);
                  }}
                >
                  {t.label}
                </button>
              ))}
            </div>

            <div className="kma-filter-controls">
              <select
                className="form-select"
                style={{ width: 198 }}
                aria-label="Lọc trạng thái kiểm duyệt"
                value={modFilter}
                onChange={(e) => {
                  setModFilter(e.target.value);
                  setPage(1);
                }}
              >
                <option value="all">Tất cả kiểm duyệt</option>
                <option value="approved">Đang công khai</option>
                <option value="locked">Đang tạm khóa</option>
              </select>

              <input
                type="text"
                className="form-input"
                style={{ width: 280, maxWidth: '100%' }}
                placeholder="Tìm tên sự kiện, BTC, địa điểm"
                value={searchTerm}
                onChange={(e) => {
                  setSearchTerm(e.target.value);
                  setPage(1);
                }}
              />
            </div>
          </div>
        </div>
      </div>

      <div className="card">
        <BulkSelectionBar
          selectedCount={selectedIds.size}
          pageSelectableCount={pageIds.length}
          totalFilteredSelectableCount={filteredIds.length}
          allPageSelected={allPageSelected}
          allFilteredSelected={allFilteredSelected}
          onSelectAllFiltered={selectAllFiltered}
          onClearSelection={clearSelection}
          itemLabel="sự kiện"
        >
          <button
            type="button"
            className="btn btn-outline btn-sm"
            disabled={bulkBusy}
            onClick={() => handleBulkAction('lock')}
          >
            Tạm khóa đã chọn
          </button>
          <button
            type="button"
            className="btn btn-outline btn-sm"
            disabled={bulkBusy}
            onClick={() => handleBulkAction('unlock')}
          >
            Mở khóa đã chọn
          </button>
          <button
            type="button"
            className="btn btn-danger btn-sm"
            disabled={bulkBusy}
            onClick={() => handleBulkAction('delete')}
          >
            Xóa đã chọn
          </button>
        </BulkSelectionBar>

        {loading ? (
          <div className="kma-table-empty">Đang tải danh sách sự kiện...</div>
        ) : loadError && events.length === 0 ? (
          <LoadErrorState message={loadError} onRetry={() => loadEvents(false)} />
        ) : paged.length === 0 ? (
          <div className="kma-table-empty">Không có sự kiện nào trong mục này.</div>
        ) : (
          <>
          <div className="table-wrapper kma-desktop-table" style={{ border: 'none', borderRadius: 0 }}>
            <table className="admin-compact-table">
              <thead>
                <tr>
                  <th className="kma-checkbox-cell">
                    <input
                      type="checkbox"
                      className="kma-checkbox"
                      aria-label="Chọn tất cả sự kiện trên trang này"
                      checked={allPageSelected}
                      ref={(el) => {
                        if (el) el.indeterminate = !allPageSelected && somePageSelected;
                      }}
                      disabled={pageIds.length === 0}
                      onChange={toggleSelectPage}
                    />
                  </th>
                  <th>Sự kiện &amp; BTC</th>
                  <th>Thời gian / Địa điểm</th>
                  <th>ĐK / Điểm danh</th>
                  <th>Giám sát</th>
                  <th style={{ textAlign: 'right' }}>Thao tác quản trị</th>
                </tr>
              </thead>
              <tbody>
                {paged.map((ev) => {
                  const isLocked = ev.moderation_status === 'locked';
                  const canDelete = Boolean(ev.can_delete);
                  const isBusy = busyEventIds.has(ev.id);
                  const isSelected = selectedIds.has(ev.id);
                  const compactBtn = { padding: '4px 7px', fontSize: 11.5, whiteSpace: 'nowrap' };
                  return (
                    <tr key={ev.id} className={isSelected ? 'kma-row-selected' : undefined}>
                      <td className="kma-checkbox-cell">
                        <input
                          type="checkbox"
                          className="kma-checkbox"
                          aria-label={`Chọn sự kiện ${ev.title}`}
                          checked={isSelected}
                          onChange={() => toggleSelectRow(ev.id)}
                        />
                      </td>
                      <td style={{ maxWidth: 210, wordBreak: 'break-word' }}>
                        <div style={{ fontWeight: 700, lineHeight: 1.3 }}>{ev.title}</div>
                        <div style={{ fontSize: 11.5, color: 'var(--color-text-muted)', marginTop: 2 }}>
                          {ev.organizer_name || 'Ban Tổ Chức KMA'} | +{ev.drl_points ?? 0} ĐRL
                        </div>
                      </td>
                      <td style={{ maxWidth: 165, wordBreak: 'break-word' }}>
                        <div style={{ fontSize: 12, lineHeight: 1.3 }}>
                          {formatEventTimeRange(ev.start_time, ev.end_time)}
                        </div>
                        <div style={{ fontSize: 11.5, color: 'var(--color-text-muted)', marginTop: 2 }}>
                          {ev.location_name}
                        </div>
                      </td>
                      <td style={{ whiteSpace: 'nowrap', fontSize: 12 }}>
                        <div>
                          ĐK: <strong>{ev.current_seats ?? 0}</strong>/{ev.max_seats ?? 0}
                        </div>
                        <div style={{ fontSize: 11.5, color: 'var(--color-success)' }}>
                          Hợp lệ: {ev.attended_count ?? 0} SV
                        </div>
                      </td>
                      <td style={{ whiteSpace: 'nowrap' }}>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 4, alignItems: 'flex-start' }}>
                          <span className={`badge ${isLocked ? 'badge-error' : 'badge-success'}`}>
                            {isLocked ? 'Tạm khóa' : 'Công khai'}
                          </span>
                          <EventStatusBadge status={ev.status} />
                        </div>
                      </td>
                      <td style={{ textAlign: 'right' }}>
                        <div
                          style={{
                            display: 'inline-flex',
                            gap: 4,
                            flexWrap: 'wrap',
                            justifyContent: 'flex-end',
                            alignItems: 'center',
                          }}
                        >
                          {ev.attendance_mode === 'kiosk_qr' && (
                            <Link
                              to={`/btc/events/${encodeURIComponent(ev.id)}/kiosk`}
                              className="btn btn-outline btn-sm"
                              style={compactBtn}
                              title="Mở màn hình chiếu Kiosk QR"
                            >
                              QR
                            </Link>
                          )}
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            style={compactBtn}
                            onClick={() => setDetailEvent(ev)}
                          >
                            Kiểm tra
                          </button>
                          <button
                            type="button"
                            className="btn btn-outline btn-sm"
                            style={compactBtn}
                            disabled={isBusy}
                            onClick={() => handleToggleLockEvent(ev)}
                          >
                            {isBusy ? 'Đang xử lý...' : isLocked ? 'Mở khóa' : 'Tạm khóa'}
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm btn-danger"
                            style={compactBtn}
                            disabled={isBusy}
                            title={
                              canDelete
                                ? 'Xóa sự kiện'
                                : 'Xóa cưỡng bức sự kiện (yêu cầu nhập lại tên sự kiện & lý do)'
                            }
                            onClick={() => handleDeleteEvent(ev)}
                          >
                            Xóa
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <div className="kma-mobile-select-all-bar">
            <label>
              <input
                type="checkbox"
                aria-label="Chọn tất cả sự kiện trên trang này"
                checked={allPageSelected}
                ref={(el) => {
                  if (el) el.indeterminate = !allPageSelected && somePageSelected;
                }}
                disabled={pageIds.length === 0}
                onChange={toggleSelectPage}
              />
              <span>Chọn tất cả trên trang này ({pageIds.length})</span>
            </label>
            {selectedIds.size > 0 && (
              <span style={{ color: 'var(--color-primary)', fontSize: 12.5 }}>
                Đã chọn {selectedIds.size}
              </span>
            )}
          </div>

          <div className="kma-mobile-card-list">
            {paged.map((ev) => {
              const isLocked = ev.moderation_status === 'locked';
              const canDelete = Boolean(ev.can_delete);
              const isBusy = busyEventIds.has(ev.id);
              const isSelected = selectedIds.has(ev.id);
              return (
                <article
                  key={ev.id}
                  className={`kma-mobile-card${isSelected ? ' kma-row-selected' : ''}`}
                >
                  <div className="kma-mobile-card-head">
                    <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10, minWidth: 0 }}>
                      <input
                        type="checkbox"
                        className="kma-checkbox"
                        aria-label={`Chọn sự kiện ${ev.title}`}
                        checked={isSelected}
                        onChange={() => toggleSelectRow(ev.id)}
                        style={{ marginTop: 3, flexShrink: 0 }}
                      />
                      <div style={{ minWidth: 0 }}>
                        <div className="kma-mobile-card-title">{ev.title}</div>
                        <div className="kma-mobile-card-sub">
                          {ev.organizer_name || 'Ban Tổ Chức KMA'} · +{ev.drl_points ?? 0} ĐRL
                        </div>
                      </div>
                    </div>
                    <div className="kma-mobile-card-badges" style={{ justifyContent: 'flex-end' }}>
                      <span className={`badge ${isLocked ? 'badge-error' : 'badge-success'}`}>
                        {isLocked ? 'Tạm khóa' : 'Công khai'}
                      </span>
                      <EventStatusBadge status={ev.status} />
                    </div>
                  </div>

                  <div className="kma-mobile-card-meta">
                    <div>{formatEventTimeRange(ev.start_time, ev.end_time)}</div>
                    <div>{ev.location_name || 'Học viện KMA'}</div>
                  </div>

                  <div className="kma-mobile-card-kv-grid">
                    <div>
                      <span className="kma-mobile-kv-label">Đăng ký</span>
                      <strong>
                        {ev.current_seats ?? 0} / {ev.max_seats ?? 0} SV
                      </strong>
                    </div>
                    <div>
                      <span className="kma-mobile-kv-label">Điểm danh hợp lệ</span>
                      <strong style={{ color: 'var(--color-success)' }}>
                        {ev.attended_count ?? 0} SV
                      </strong>
                    </div>
                  </div>

                  <div className="kma-mobile-card-actions">
                    {ev.attendance_mode === 'kiosk_qr' && (
                      <Link
                        to={`/btc/events/${encodeURIComponent(ev.id)}/kiosk`}
                        className="btn btn-outline btn-sm"
                      >
                        Màn hình QR
                      </Link>
                    )}
                    <button
                      type="button"
                      className="btn btn-outline btn-sm"
                      onClick={() => setDetailEvent(ev)}
                    >
                      Kiểm tra
                    </button>
                    <button
                      type="button"
                      className="btn btn-outline btn-sm"
                      disabled={isBusy}
                      onClick={() => handleToggleLockEvent(ev)}
                    >
                      {isBusy ? 'Đang xử lý...' : isLocked ? 'Mở khóa' : 'Tạm khóa'}
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm btn-danger"
                      disabled={isBusy}
                      title={
                        canDelete
                          ? 'Xóa sự kiện'
                          : 'Xóa cưỡng bức sự kiện (yêu cầu nhập lại tên sự kiện & lý do)'
                      }
                      onClick={() => handleDeleteEvent(ev)}
                    >
                      Xóa
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
          </>
        )}
        <Pagination
          page={page}
          totalItems={filtered.length}
          pageSize={pageSize}
          onPageChange={setPage}
          onPageSizeChange={setPageSize}
          itemLabel="sự kiện"
        />
      </div>

      <Modal
        open={Boolean(detailEvent)}
        onClose={() => setDetailEvent(null)}
        title={detailEvent?.title || 'Chi tiết giám sát sự kiện'}
        subtitle={detailEvent?.organizer_name}
        maxWidth={580}
        footer={
          <>
            {detailEvent?.attendance_mode === 'kiosk_qr' && (
              <Link
                to={`/btc/events/${encodeURIComponent(detailEvent.id)}/kiosk`}
                className="btn btn-outline btn-sm"
              >
                Màn hình QR
              </Link>
            )}
            {detailEvent && (
              <button
                type="button"
                className="btn btn-outline btn-sm"
                disabled={busyEventIds.has(detailEvent.id)}
                onClick={() => openTransferModal(detailEvent)}
              >
                Chuyển BTC
              </button>
            )}
            {detailEvent && (
              <button
                type="button"
                className="btn btn-danger btn-sm"
                disabled={busyEventIds.has(detailEvent.id)}
                onClick={() => handleDeleteEvent(detailEvent)}
              >
                Xóa sự kiện
              </button>
            )}
            <button type="button" className="btn btn-primary btn-sm" onClick={() => setDetailEvent(null)}>
              Đóng
            </button>
          </>
        }
      >
        {detailEvent && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12, fontSize: 14 }}>
            <div>
              <strong>Địa điểm GPS:</strong> {detailEvent.location_name} ({detailEvent.latitude},{' '}
              {detailEvent.longitude} | R = {detailEvent.radius_meters ?? 50}m)
            </div>
            <div>
              <strong>Thời gian:</strong> {formatEventTimeRange(detailEvent.start_time, detailEvent.end_time)} |{' '}
              <strong>Điểm RL:</strong> +{detailEvent.drl_points ?? 0} ĐRL
            </div>
            <div>
              <strong>Quy mô:</strong> {detailEvent.current_seats ?? 0}/{detailEvent.max_seats ?? 0} sinh
              viên đăng ký | Đã điểm danh hợp lệ: {detailEvent.attended_count ?? 0} SV
            </div>
            {!detailEvent.can_delete && detailEvent.delete_block_reason && (
              <div className="notice" style={{ borderColor: '#FDE68A', background: 'var(--color-warning-bg)' }}>
                <div className="notice-title">Bảo vệ dữ liệu sự kiện</div>
                <p>{formatMetaSeparator(detailEvent.delete_block_reason)}</p>
              </div>
            )}
          </div>
        )}
      </Modal>

      <Modal
        open={Boolean(reasonModal)}
        onClose={closeReasonModal}
        title={reasonModal?.title || 'Xác nhận thao tác'}
        maxWidth={480}
        footer={
          <>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={reasonSubmitting}
              onClick={closeReasonModal}
            >
              Hủy
            </button>
            <button
              type="submit"
              form="adminEventReasonForm"
              className={`btn btn-sm ${reasonModal?.danger ? 'btn-danger' : 'btn-primary'}`}
              disabled={
                reasonSubmitting ||
                (Boolean(reasonModal?.force) &&
                  normalizeConfirmTitle(confirmTitleText) !==
                    normalizeConfirmTitle(reasonModal?.expectedTitle))
              }
            >
              {reasonSubmitting ? 'Đang xử lý...' : reasonModal?.confirmText || 'Xác nhận'}
            </button>
          </>
        }
      >
        {reasonModal && (
          <form id="adminEventReasonForm" noValidate onSubmit={handleReasonSubmit}>
            {reasonModal.force && (
              <div
                className="notice"
                style={{
                  borderColor: 'var(--color-error)',
                  background: 'var(--color-error-bg)',
                  marginBottom: 14,
                }}
              >
                <div className="notice-title" style={{ color: 'var(--color-error)' }}>
                  {reasonModal.warningTitle}
                </div>
                <p style={{ margin: 0, fontSize: 13, lineHeight: 1.5 }}>{reasonModal.warningBody}</p>
              </div>
            )}
            {reasonModal.force && (
              <div className="form-group" style={{ marginBottom: 12 }}>
                <div style={{ fontSize: 13, marginBottom: 6, color: 'var(--color-text-secondary)' }}>
                  Tên sự kiện cần nhập lại chính xác để mở khóa nút xóa:
                </div>
                <div
                  style={{
                    padding: '8px 10px',
                    borderRadius: 6,
                    background: 'var(--color-bg-subtle, #F8FAFC)',
                    border: '1px solid var(--color-border)',
                    color: 'var(--color-error)',
                    fontWeight: 700,
                    fontSize: 13.5,
                    whiteSpace: 'pre-wrap',
                    wordBreak: 'break-word',
                    userSelect: 'text',
                    marginBottom: 8,
                  }}
                >
                  {normalizeConfirmTitle(reasonModal.expectedTitle)}
                </div>
                <label className="form-label" htmlFor="adminForceDeleteTitleInput" style={{ fontSize: 13 }}>
                  Nhập lại tên sự kiện ở trên:
                </label>
                <input
                  id="adminForceDeleteTitleInput"
                  type="text"
                  className="form-input"
                  placeholder="Nhập chính xác tên sự kiện..."
                  value={confirmTitleText}
                  disabled={reasonSubmitting}
                  onChange={(e) => {
                    setConfirmTitleText(e.target.value);
                    if (reasonError) setReasonError('');
                  }}
                  autoFocus
                />
              </div>
            )}
            <p
              style={{
                fontSize: 14,
                color: 'var(--color-text-secondary)',
                marginBottom: 8,
                lineHeight: 1.55,
              }}
            >
              {reasonModal.message}
            </p>
            <input
              type="text"
              className="form-input"
              placeholder={reasonModal.placeholder}
              value={reasonText}
              aria-invalid={Boolean(reasonError)}
              disabled={reasonSubmitting}
              onChange={(e) => {
                setReasonText(e.target.value);
                if (reasonError) setReasonError('');
              }}
              autoFocus={!reasonModal.force}
            />
            {reasonError && (
              <div
                role="alert"
                style={{
                  marginTop: 6,
                  fontSize: 12.5,
                  fontWeight: 600,
                  color: 'var(--color-error)',
                }}
              >
                {reasonError}
              </div>
            )}
          </form>
        )}
      </Modal>

      <Modal
        open={Boolean(transferModalEvent)}
        onClose={closeTransferModal}
        title="Chuyển quyền phụ trách sự kiện (BTC)"
        subtitle={transferModalEvent?.title}
        maxWidth={480}
        footer={
          <>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={transferSubmitting}
              onClick={closeTransferModal}
            >
              Hủy
            </button>
            <button
              type="submit"
              form="adminTransferOrganizerForm"
              className="btn btn-primary btn-sm"
              disabled={transferSubmitting || btcOptionsLoading || !transferTargetId}
            >
              {transferSubmitting ? 'Đang chuyển...' : 'Xác nhận chuyển BTC'}
            </button>
          </>
        }
      >
        {transferModalEvent && (
          <form id="adminTransferOrganizerForm" noValidate onSubmit={handleTransferSubmit}>
            <div style={{ fontSize: 13.5, color: 'var(--color-text-secondary)', marginBottom: 12, lineHeight: 1.5 }}>
              Đơn vị hiện phụ trách: <strong>{transferModalEvent.organizer_name || 'Chưa rõ'}</strong>.
              Sau khi bàn giao, BTC mới sẽ toàn quyền quản lý điểm danh, đơn bù và báo cáo của sự kiện này.
            </div>
            <div className="form-group" style={{ marginBottom: 12 }}>
              <label className="form-label" htmlFor="transferBtcSelect">
                Chọn tài khoản BTC mới (đang hoạt động)
              </label>
              <select
                id="transferBtcSelect"
                className="form-select"
                value={transferTargetId}
                disabled={btcOptionsLoading || transferSubmitting}
                onChange={(e) => {
                  setTransferTargetId(e.target.value);
                  if (transferError) setTransferError('');
                }}
              >
                <option value="">
                  {btcOptionsLoading
                    ? 'Đang tải danh sách BTC...'
                    : btcOptions.length === 0
                    ? 'Không có tài khoản BTC khả dụng khác'
                    : '-- Chọn tài khoản BTC nhận bàn giao --'}
                </option>
                {btcOptions.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.full_name} ({u.username}{u.management_scope ? ` · ${u.management_scope}` : ''})
                  </option>
                ))}
              </select>
            </div>
            <div className="form-group" style={{ marginBottom: 0 }}>
              <label className="form-label" htmlFor="transferBtcReason">
                Lý do bàn giao (tùy chọn)
              </label>
              <input
                id="transferBtcReason"
                type="text"
                className="form-input"
                maxLength={300}
                placeholder="VD: Cán bộ cũ chuyển công tác / bàn giao CLB..."
                value={transferReason}
                disabled={transferSubmitting}
                onChange={(e) => setTransferReason(e.target.value)}
              />
            </div>
            {transferError && (
              <div
                role="alert"
                style={{
                  marginTop: 8,
                  fontSize: 12.5,
                  fontWeight: 600,
                  color: 'var(--color-error)',
                }}
              >
                {transferError}
              </div>
            )}
          </form>
        )}
      </Modal>
    </>
  );
}
