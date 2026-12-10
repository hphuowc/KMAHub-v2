export default function RouteLoader({ label = 'Đang tải...' }) {
  return (
    <div className="kma-route-loader" role="status" aria-live="polite">
      <span className="kma-route-spinner" aria-hidden="true" />
      <span>{label}</span>
    </div>
  );
}
