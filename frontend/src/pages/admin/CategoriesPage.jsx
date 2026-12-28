import { useState, useEffect, useCallback } from 'react';
import { KmaApi } from '../../core/api.js';
import { useFeedback } from '../../context/FeedbackContext.jsx';
import Modal from '../../components/Modal.jsx';
import LoadErrorState from '../../components/LoadErrorState.jsx';

export default function CategoriesPage() {
  const { toast, confirm } = useFeedback();

  const [categories, setCategories] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [saving, setSaving] = useState(false);
  const [deletingId, setDeletingId] = useState(null);

  const [modalOpen, setModalOpen] = useState(false);
  const [editingId, setEditingId] = useState(null);
  const [form, setForm] = useState({
    code: '',
    name: '',
    slug: 'hoithao',
    desc: '',
    minDrl: '2',
    maxDrl: '5',
    active: true,
  });

  const loadCategories = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    try {
      const res = await KmaApi.get('/admin/categories');
      if (Array.isArray(res)) setCategories(res);
    } catch (err) {
      const msg = err.message || 'Không thể tải danh mục sự kiện.';
      setLoadError(msg);
      toast.error(msg);
    } finally {
      setLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    document.title = 'Danh mục sự kiện Admin — KMA Hub';
    loadCategories();
  }, [loadCategories]);

  const openCreate = () => {
    setEditingId(null);
    setForm({
      code: '',
      name: '',
      slug: 'hoithao',
      desc: '',
      minDrl: '2',
      maxDrl: '5',
      active: true,
    });
    setModalOpen(true);
  };

  const openEdit = (c) => {
    setEditingId(c.id);
    setForm({
      code: c.code,
      name: c.name,
      slug: c.slug || 'hoithao',
      desc: c.description || '',
      minDrl: String(c.min_drl ?? 2),
      maxDrl: String(c.max_drl ?? 5),
      active: c.is_active !== false,
    });
    setModalOpen(true);
  };

  const handleSave = async (e) => {
    e.preventDefault();
    if (saving) return;
    const cleanCode = form.code.trim().toUpperCase();
    const cleanName = form.name.trim();
    if (!cleanCode) {
      toast.error('Vui lòng nhập mã danh mục (không chỉ chứa khoảng trắng).');
      return;
    }
    if (!cleanName) {
      toast.error('Vui lòng nhập tên danh mục (không chỉ chứa khoảng trắng).');
      return;
    }
    const minD = Number(form.minDrl);
    const maxD = Number(form.maxDrl);
    if (!Number.isFinite(minD) || minD < 0 || minD > 25) {
      toast.error('Điểm RL tối thiểu phải nằm trong khoảng 0 đến 25.');
      return;
    }
    if (!Number.isFinite(maxD) || maxD < 0 || maxD > 25) {
      toast.error('Điểm RL tối đa phải nằm trong khoảng 0 đến 25.');
      return;
    }
    if (maxD < minD) {
      toast.error('Điểm RL tối đa không được nhỏ hơn điểm RL tối thiểu.');
      return;
    }

    const payload = {
      code: form.code.trim().toUpperCase(),
      slug: form.slug,
      name: form.name.trim(),
      description: form.desc.trim(),
      min_drl: minD,
      max_drl: maxD,
      is_active: form.active,
    };

    setSaving(true);
    try {
      if (editingId) {
        await KmaApi.put(`/admin/categories/${editingId}`, payload);
        toast.success('Đã cập nhật danh mục sự kiện vào hệ thống.');
      } else {
        await KmaApi.post('/admin/categories', payload);
        toast.success('Đã thêm danh mục sự kiện mới vào hệ thống.');
      }
      setModalOpen(false);
      await loadCategories();
    } catch (err) {
      toast.error(err.message || 'Không thể lưu danh mục sự kiện.');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (c) => {
    if (deletingId === c.id) return;
    const ok = await confirm({
      title: 'Xóa danh mục sự kiện',
      message: (
        <>
          Bạn có chắc chắn muốn xóa danh mục &quot;
          <strong style={{ color: 'var(--color-text-primary)' }}>{c.name}</strong>&quot; (
          <strong style={{ color: 'var(--color-text-primary)' }}>{c.code}</strong>) khỏi hệ thống?
        </>
      ),
      confirmText: 'Xóa danh mục',
      danger: true,
    });
    if (!ok) return;

    setDeletingId(c.id);
    try {
      const res = await KmaApi.del(`/admin/categories/${c.id}`);
      setCategories((prev) => prev.filter((item) => item.id !== c.id));
      toast.success(res?.message || `Đã xóa danh mục "${c.name}".`);
    } catch (err) {
      toast.error(err.message || 'Không thể xóa danh mục sự kiện.');
    } finally {
      setDeletingId(null);
    }
  };

  const totalEventsInCats = categories.reduce((acc, c) => acc + (c.event_count || 0), 0);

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
          Danh mục sự kiện &amp; Khung ĐRL
        </h1>
        <button type="button" className="btn btn-primary btn-sm" onClick={openCreate}>
          + Thêm danh mục
        </button>
      </div>

      <div className="grid grid-cols-3 gap-6" style={{ marginBottom: 24 }}>
        <div className="stat-card">
          <div className="stat-label">Tổng nhóm danh mục</div>
          <div className="stat-value">
            {loading ? '—' : categories.length.toLocaleString('vi-VN')}
          </div>
        </div>
        <div className="stat-card">
          <div className="stat-label">Đang kích hoạt</div>
          <div className="stat-value" style={{ color: 'var(--color-success)' }}>
            {loading
              ? '—'
              : categories.filter((c) => c.is_active !== false).length.toLocaleString('vi-VN')}
          </div>
        </div>
        <div className="stat-card">
          <div className="stat-label">Sự kiện toàn trường</div>
          <div className="stat-value text-primary">
            {loading ? '—' : totalEventsInCats.toLocaleString('vi-VN')}
          </div>
        </div>
      </div>

      <div className="card">
        {loading ? (
          <div className="kma-table-empty">Đang tải danh mục sự kiện...</div>
        ) : loadError && categories.length === 0 ? (
          <LoadErrorState message={loadError} onRetry={loadCategories} />
        ) : categories.length === 0 ? (
          <div className="kma-table-empty">Chưa có danh mục sự kiện nào trong hệ thống.</div>
        ) : (
          <>
          <div className="table-wrapper kma-desktop-table" style={{ border: 'none', borderRadius: 0 }}>
            <table className="admin-compact-table">
              <thead>
                <tr>
                  <th>Mã danh mục</th>
                  <th>Tên danh mục &amp; Mô tả</th>
                  <th>Khung ĐRL</th>
                  <th>Sự kiện</th>
                  <th>Trạng thái</th>
                  <th style={{ textAlign: 'right' }}>Thao tác</th>
                </tr>
              </thead>
              <tbody>
                {categories.map((c) => {
                  const drlLabel =
                    c.min_drl === c.max_drl ? `+${c.min_drl} ĐRL` : `+${c.min_drl} đến +${c.max_drl} ĐRL`;
                  const inUse = (c.event_count || 0) > 0;
                  return (
                    <tr key={c.id}>
                      <td style={{ fontWeight: 700, color: 'var(--color-primary)', whiteSpace: 'nowrap' }}>
                        {c.code}
                      </td>
                      <td style={{ maxWidth: 310, wordBreak: 'break-word' }}>
                        <div style={{ fontWeight: 700 }}>{c.name}</div>
                        <div style={{ fontSize: 12, color: 'var(--color-text-muted)' }}>{c.description}</div>
                      </td>
                      <td style={{ whiteSpace: 'nowrap' }}>
                        <span className="badge badge-success">{drlLabel}</span>
                      </td>
                      <td style={{ whiteSpace: 'nowrap' }}>{c.event_count || 0}</td>
                      <td style={{ whiteSpace: 'nowrap' }}>
                        <span className={`badge ${c.is_active !== false ? 'badge-success' : 'badge-neutral'}`}>
                          {c.is_active !== false ? 'Đang áp dụng' : 'Đang ẩn'}
                        </span>
                      </td>
                      <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                        <div style={{ display: 'inline-flex', gap: 4 }}>
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            style={{ padding: '4px 9px', fontSize: 12 }}
                            onClick={() => openEdit(c)}
                          >
                            Sửa
                          </button>
                          <button
                            type="button"
                            className={`btn btn-sm ${inUse ? 'btn-ghost' : 'btn-danger'}`}
                            style={{ padding: '4px 9px', fontSize: 12 }}
                            disabled={inUse || deletingId === c.id}
                            title={
                              inUse
                                ? `Không thể xóa danh mục đang có ${c.event_count} sự kiện sử dụng`
                                : 'Xóa danh mục'
                            }
                            onClick={() => handleDelete(c)}
                          >
                            {deletingId === c.id ? 'Đang xóa...' : 'Xóa'}
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <div className="kma-mobile-card-list">
            {categories.map((c) => {
              const drlLabel =
                c.min_drl === c.max_drl ? `+${c.min_drl} ĐRL` : `+${c.min_drl} đến +${c.max_drl} ĐRL`;
              const inUse = (c.event_count || 0) > 0;
              return (
                <article key={c.id} className="kma-mobile-card">
                  <div className="kma-mobile-card-head">
                    <div style={{ minWidth: 0 }}>
                      <div className="kma-mobile-card-title">{c.name}</div>
                      <div className="kma-mobile-card-sub" style={{ color: 'var(--color-primary)', fontWeight: 700 }}>
                        {c.code}
                      </div>
                    </div>
                    <span className={`badge ${c.is_active !== false ? 'badge-success' : 'badge-neutral'}`}>
                      {c.is_active !== false ? 'Đang áp dụng' : 'Đang ẩn'}
                    </span>
                  </div>

                  {c.description && (
                    <div className="kma-mobile-card-meta">
                      <div>{c.description}</div>
                    </div>
                  )}

                  <div className="kma-mobile-card-kv-grid">
                    <div>
                      <span className="kma-mobile-kv-label">Khung ĐRL</span>
                      <span className="badge badge-success">{drlLabel}</span>
                    </div>
                    <div>
                      <span className="kma-mobile-kv-label">Số sự kiện</span>
                      <strong>{c.event_count || 0} sự kiện</strong>
                    </div>
                  </div>

                  <div className="kma-mobile-card-actions">
                    <button
                      type="button"
                      className="btn btn-outline btn-sm"
                      onClick={() => openEdit(c)}
                    >
                      Sửa
                    </button>
                    <button
                      type="button"
                      className={`btn btn-sm ${inUse ? 'btn-ghost' : 'btn-danger'}`}
                      disabled={inUse || deletingId === c.id}
                      title={
                        inUse
                          ? `Không thể xóa danh mục đang có ${c.event_count} sự kiện sử dụng`
                          : 'Xóa danh mục'
                      }
                      onClick={() => handleDelete(c)}
                    >
                      {deletingId === c.id ? 'Đang xóa...' : 'Xóa'}
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
          </>
        )}
      </div>

      <Modal
        open={modalOpen}
        onClose={() => !saving && setModalOpen(false)}
        title={editingId ? 'Chỉnh sửa danh mục sự kiện' : 'Thêm danh mục sự kiện mới'}
        maxWidth={500}
      >
        <form onSubmit={handleSave}>
          <div className="grid grid-cols-2 gap-4">
            <div className="form-group">
              <label className="form-label" htmlFor="catCode">
                Mã danh mục <span className="required">*</span>
              </label>
              <input
                id="catCode"
                type="text"
                className="form-input"
                placeholder="Nhập mã danh mục"
                value={form.code}
                onChange={(e) => setForm((f) => ({ ...f, code: e.target.value }))}
                required
              />
            </div>
            <div className="form-group">
              <label className="form-label" htmlFor="catSlug">
                Màu sắc thẻ sự kiện
              </label>
              <select
                id="catSlug"
                className="form-select"
                value={form.slug}
                onChange={(e) => setForm((f) => ({ ...f, slug: e.target.value }))}
              >
                <option value="hoithao">Hội thảo khoa học</option>
                <option value="kynang">Kỹ năng mềm</option>
                <option value="tinhnguyen">Tình nguyện KMA</option>
                <option value="vanhoa">Văn hóa &amp; Thể thao</option>
              </select>
            </div>
          </div>

          <div className="form-group">
            <label className="form-label" htmlFor="catName">
              Tên danh mục <span className="required">*</span>
            </label>
            <input
              id="catName"
              type="text"
              className="form-input"
              placeholder="Nhập tên danh mục"
              value={form.name}
              onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
              required
            />
          </div>

          <div className="form-group">
            <label className="form-label" htmlFor="catDesc">
              Mô tả phạm vi hoạt động
            </label>
            <textarea
              id="catDesc"
              className="form-input"
              rows={3}
              placeholder="Nhập mô tả danh mục"
              value={form.desc}
              onChange={(e) => setForm((f) => ({ ...f, desc: e.target.value }))}
            />
          </div>

          <div className="grid grid-cols-2 gap-4">
            <div className="form-group">
              <label className="form-label" htmlFor="catMin">
                ĐRL tối thiểu
              </label>
              <input
                id="catMin"
                type="number"
                min={0}
                max={25}
                className="form-input"
                value={form.minDrl}
                onChange={(e) => setForm((f) => ({ ...f, minDrl: e.target.value }))}
              />
            </div>
            <div className="form-group">
              <label className="form-label" htmlFor="catMax">
                ĐRL tối đa
              </label>
              <input
                id="catMax"
                type="number"
                min={0}
                max={25}
                className="form-input"
                value={form.maxDrl}
                onChange={(e) => setForm((f) => ({ ...f, maxDrl: e.target.value }))}
              />
            </div>
          </div>

          <label style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 16, fontSize: 14 }}>
            <input
              type="checkbox"
              checked={form.active}
              onChange={(e) => setForm((f) => ({ ...f, active: e.target.checked }))}
            />
            Hiển thị danh mục này trên form tạo sự kiện của BTC
          </label>

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10 }}>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={saving}
              onClick={() => setModalOpen(false)}
            >
              Hủy
            </button>
            <button type="submit" className="btn btn-primary btn-sm" disabled={saving}>
              {saving ? 'Đang lưu...' : editingId ? 'Lưu cập nhật' : 'Thêm danh mục'}
            </button>
          </div>
        </form>
      </Modal>
    </>
  );
}
