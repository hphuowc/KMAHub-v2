import { useLocation } from 'react-router-dom';
import { FeedbackProvider } from './context/FeedbackContext.jsx';
import { AuthProvider } from './context/AuthContext.jsx';
import { NotificationProvider } from './context/NotificationContext.jsx';
import ErrorBoundary from './components/ErrorBoundary.jsx';
import OfflineBanner from './components/OfflineBanner.jsx';
import AppRouter from './routes/AppRouter.jsx';

export default function App() {
  const location = useLocation();

  return (
    <ErrorBoundary>
      <FeedbackProvider>
        <AuthProvider>
          <NotificationProvider>
            <OfflineBanner />
            <ErrorBoundary resetKey={location.pathname}>
              <AppRouter />
            </ErrorBoundary>
          </NotificationProvider>
        </AuthProvider>
      </FeedbackProvider>
    </ErrorBoundary>
  );
}
