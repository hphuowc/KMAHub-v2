import { Component } from 'react';

export default class ErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false, errorMessage: '' };
  }

  static getDerivedStateFromError(error) {
    return {
      hasError: true,
      errorMessage: error?.message || 'Đã xảy ra lỗi ngoài ý muốn trên giao diện.',
    };
  }

  componentDidCatch(error, info) {
    if (import.meta.env.DEV) {
      console.error('[KMA Hub ErrorBoundary]', error, info);
    }
  }

  componentDidUpdate(prevProps) {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false, errorMessage: '' });
    }
  }

  handleReload = () => {
    window.location.reload();
  };

  render() {
    if (this.state.hasError) {
      return (
        <div className="auth-page-wrapper" role="alert">
          <div className="card" style={{ maxWidth: 460, width: '100%', textAlign: 'center' }}>
            <div className="card-body" style={{ padding: '36px 28px' }}>
              <div
                style={{
                  width: 52,
                  height: 52,
                  margin: '0 auto 14px',
                  borderRadius: 'var(--radius-full)',
                  background: 'var(--color-error-bg)',
                  color: 'var(--color-error)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  fontWeight: 800,
                  fontSize: 22,
                }}
                aria-hidden="true"
              >
                !
              </div>
              <h1 style={{ fontSize: 20, marginBottom: 8 }}>Trang gặp sự cố hiển thị</h1>
              <p
                style={{
                  fontSize: 13.5,
                  color: 'var(--color-text-secondary)',
                  lineHeight: 1.6,
                  marginBottom: 20,
                }}
              >
                Ứng dụng vừa gặp lỗi không mong muốn. Vui lòng tải lại trang để tiếp tục sử dụng
                KMA Hub.
              </p>
              <button type="button" className="btn btn-primary" onClick={this.handleReload}>
                Tải lại trang
              </button>
            </div>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
