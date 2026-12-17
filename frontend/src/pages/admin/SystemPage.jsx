import { useState, useEffect, useCallback } from 'react';
import { useLocation, useSearchParams } from 'react-router-dom';
import { KmaApi } from '../../core/api.js';
import { useFeedback } from '../../context/FeedbackContext.jsx';
import SystemConfigPanel from './system/SystemConfigPanel.jsx';
import HomeBannerPanel from './system/HomeBannerPanel.jsx';
import StudentFacesPanel from './system/StudentFacesPanel.jsx';

const SYSTEM_TABS = [
  { key: 'config', label: 'Cấu hình vận hành & Học kỳ' },
  { key: 'banner', label: 'Banner trang chủ' },
  { key: 'faces', label: 'Ảnh khuôn mặt SV' },
];

const VALID_TABS = new Set(SYSTEM_TABS.map((t) => t.key));

export default function SystemPage() {
  const { toast } = useFeedback();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();

  const resolveTabFromUrl = () => {
    if (location.hash === '#student-faces') return 'faces';
    const raw = searchParams.get('tab') || 'config';
    return VALID_TABS.has(raw) ? raw : 'config';
  };

  const [activeTab, setActiveTab] = useState(resolveTabFromUrl);
  const [config, setConfig] = useState(null);
  const [loadingCfg, setLoadingCfg] = useState(true);
  const [cfgLoaded, setCfgLoaded] = useState(false);

  const loadConfig = useCallback(async () => {
    setLoadingCfg(true);
    try {
      const cfg = await KmaApi.get('/admin/system-config');
      if (cfg) {
        setConfig(cfg);
        setCfgLoaded(true);
      } else {
        setCfgLoaded(false);
      }
    } catch (err) {
      setCfgLoaded(false);
      toast.error(err.message || 'Không thể tải cấu hình hệ thống.');
    } finally {
      setLoadingCfg(false);
    }
  }, [toast]);

  useEffect(() => {
    document.title = 'Cấu hình hệ thống | KMA Hub';
    loadConfig();
  }, [loadConfig]);

  // Handle legacy #student-faces hash and URL ?tab= changes cleanly
  useEffect(() => {
    if (location.hash === '#student-faces') {
      setActiveTab('faces');
      const next = new URLSearchParams(searchParams);
      next.set('tab', 'faces');
      setSearchParams(next, { replace: true });
      return;
    }
    const raw = searchParams.get('tab') || 'config';
    const normalized = VALID_TABS.has(raw) ? raw : 'config';
    if (normalized !== activeTab) {
      setActiveTab(normalized);
    }
  }, [location.hash, searchParams, activeTab, setSearchParams]);

  const handleSelectTab = (tabKey) => {
    if (!VALID_TABS.has(tabKey)) return;
    setActiveTab(tabKey);
    const next = new URLSearchParams(searchParams);
    if (tabKey === 'config') next.delete('tab');
    else next.set('tab', tabKey);
    setSearchParams(next, { replace: true });
  };

  return (
    <>
      <div style={{ marginBottom: 18 }}>
        <h1 style={{ fontSize: 26, fontWeight: 800, color: 'var(--color-text-primary)', margin: 0 }}>
          Cấu hình hệ thống
        </h1>
      </div>

      <div className="filter-tabs" role="tablist" aria-label="Phân mục cấu hình hệ thống" style={{ marginBottom: 20 }}>
        {SYSTEM_TABS.map((t) => (
          <button
            key={t.key}
            type="button"
            role="tab"
            aria-selected={activeTab === t.key}
            className={`filter-tab${activeTab === t.key ? ' active' : ''}`}
            onClick={() => handleSelectTab(t.key)}
          >
            {t.label}
          </button>
        ))}
      </div>

      {activeTab === 'config' && (
        <SystemConfigPanel
          config={config}
          loading={loadingCfg}
          loaded={cfgLoaded}
          onRetryLoad={loadConfig}
          onConfigSaved={(updated) => setConfig((prev) => ({ ...(prev || {}), ...updated }))}
        />
      )}

      {activeTab === 'banner' && (
        <HomeBannerPanel
          initialBannerUrl={config?.home_banner_url || ''}
          initialBannerMode={config?.home_banner_mode || 'overlay'}
          onBannerSaved={(updated) => setConfig((prev) => ({ ...(prev || {}), ...updated }))}
        />
      )}

      {/* Lazy-mounted ONLY when tab === 'faces' so /admin/system doesn't fetch all student faces upfront */}
      {activeTab === 'faces' && <StudentFacesPanel />}
    </>
  );
}
