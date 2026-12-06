import { Link } from 'react-router-dom';

export default function BtcEventContextBar({
  eventId,
  eventTitle,
  activeTab,
  showKiosk = true,
  canEdit = true,
}) {
  if (!eventId) return null;

  const encodedId = encodeURIComponent(eventId);
  const tabs = [
    {
      key: 'registrants',
      label: 'Danh sách đăng ký',
      to: `/btc/registrants?eventId=${encodedId}`,
    },
    {
      key: 'attendance',
      label: 'Điểm danh & Duyệt bù',
      to: `/btc/attendance?eventId=${encodedId}`,
    },
    ...(showKiosk
      ? [
          {
            key: 'kiosk',
            label: 'Màn hình QR',
            to: `/btc/events/${encodedId}/kiosk`,
          },
        ]
      : []),
    ...(canEdit
      ? [
          {
            key: 'edit',
            label: 'Chỉnh sửa',
            to: `/btc/events/${encodedId}/edit`,
          },
        ]
      : []),
  ];

  return (
    <nav className="kma-event-context-bar" aria-label="Điều hướng sự kiện">
      {eventTitle && (
        <span
          style={{
            fontSize: 13,
            fontWeight: 700,
            color: 'var(--color-text-secondary)',
            marginRight: 6,
            maxWidth: 280,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
          title={eventTitle}
        >
          {eventTitle}
        </span>
      )}
      {tabs.map((tab) => (
        <Link
          key={tab.key}
          to={tab.to}
          className={`kma-event-context-tab${activeTab === tab.key ? ' is-active' : ''}`}
          aria-current={activeTab === tab.key ? 'page' : undefined}
        >
          {tab.label}
        </Link>
      ))}
    </nav>
  );
}
