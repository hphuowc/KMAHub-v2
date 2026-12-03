import { FeedbackProvider } from './context/FeedbackContext.jsx';
import { AuthProvider } from './context/AuthContext.jsx';
import { NotificationProvider } from './context/NotificationContext.jsx';
import AppRouter from './routes/AppRouter.jsx';

export default function App() {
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
