import { useState, useEffect, useCallback } from 'react';
import { useLocation } from 'react-router-dom';
import { KmaApi } from '../../core/api.js';
import { useFeedback } from '../../context/FeedbackContext.jsx';
import SystemConfigPanel from './system/SystemConfigPanel.jsx';
import HomeBannerPanel from './system/HomeBannerPanel.jsx';
import StudentFacesPanel from './system/StudentFacesPanel.jsx';

export default function SystemPage() {
  const { toast } = useFeedback();
  const location = useLocation();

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
    document.title = 'Cấu hình hệ thống — KMA Hub';
    loadConfig();
  }, [loadConfig]);

  useEffect(() => {
    if (location.hash === '#student-faces') {
      const timer = setTimeout(() => {
        document.getElementById('student-faces')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }, 100);
      return () => clearTimeout(timer);
    }
    return undefined;
  }, [location.hash]);

  return (
    <>
      <div style={{ marginBottom: 24 }}>
        <h1 style={{ fontSize: 26, fontWeight: 800, color: 'var(--color-text-primary)', margin: 0 }}>
          Cấu hình hệ thống
        </h1>
      </div>

      <SystemConfigPanel
        config={config}
        loading={loadingCfg}
        loaded={cfgLoaded}
        onRetryLoad={loadConfig}
        onConfigSaved={(updated) => setConfig((prev) => ({ ...(prev || {}), ...updated }))}
      />

      <HomeBannerPanel
        initialBannerUrl={config?.home_banner_url || ''}
        initialBannerMode={config?.home_banner_mode || 'overlay'}
      />

      <StudentFacesPanel />
    </>
  );
}
