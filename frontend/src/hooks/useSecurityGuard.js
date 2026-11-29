import { useEffect } from 'react';
import { initSecurity } from '../core/security.js';

export function useSecurityGuard() {
  useEffect(() => {
    initSecurity();
  }, []);
}
