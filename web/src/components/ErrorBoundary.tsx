import { Component, type ErrorInfo, type ReactNode } from 'react';

type Props = { children: ReactNode };
type State = { error: Error | null };

/**
 * Shows the actual error instead of a blank white screen, so a crash on a
 * phone can be read and reported.
 */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('App crashed', error, info.componentStack);
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div className="page" style={{ padding: 24 }}>
        <div className="message error">
          <p style={{ marginTop: 0 }}>
            <b>Une erreur est survenue.</b> Faites une capture d’écran de ce message.
          </p>
          <pre style={{ whiteSpace: 'pre-wrap', fontSize: '0.8rem', margin: '8px 0' }}>
            {`${error.name}: ${error.message}\n${(error.stack || '').split('\n').slice(0, 6).join('\n')}`}
          </pre>
          <button type="button" className="btn" onClick={() => window.location.reload()}>
            Recharger
          </button>
        </div>
      </div>
    );
  }
}
