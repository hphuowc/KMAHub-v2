import { FeedbackProvider } from './context/FeedbackContext.jsx';
import { AuthProvider } from './context/AuthContext.jsx';
import { NotificationProvider } from './context/NotificationContext.jsx';
import { useSecurityGuard } from './hooks/useSecurityGuard.js';
import AppRouter from './routes/AppRouter.jsx';

export default function App() {
  useSecurityGuard();

  return (
    <FeedbackProvider>
      <AuthProvider>
        <NotificationProvider>
          <AppRouter />
        </NotificationProvider>
      </AuthProvider>
    </FeedbackProvider>
  );
}
