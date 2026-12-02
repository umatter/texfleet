import React from 'react';

// React 18 unmounts the whole root on an uncaught render error, so without this
// one exception anywhere in the tree replaced the editor with a blank page — no
// message, no way back but a reload the user has no reason to think will help.
// In an editor that is worse than it sounds: the document itself is safe (the
// CRDT is on the server and disk is a mirror), and the person staring at the
// white page has no way to know that.
//
// So this says the two things that are actually true and useful — your work is
// on the server, and reloading is safe — and shows the error, because the person
// running this instance is also the person who would fix it.
//
// Deliberately a class: React exposes error catching only through
// componentDidCatch / getDerivedStateFromError, and there is no hook for it.
export default class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    // The console is where a report to the maintainer comes from; keep the
    // component stack with it rather than only the message.
    console.error('TexFleet crashed while rendering', error, info?.componentStack);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="boot crash" role="alert">
        <h1>The editor stopped drawing</h1>
        <p>
          Your document is safe. Every keystroke goes to the server as you type and is
          mirrored to disk, so nothing here was lost — this is the interface failing, not
          the file.
        </p>
        <p className="dim">Reloading is safe and usually enough.</p>
        <div style={{ display: 'flex', gap: 16 }}>
          <button onClick={() => window.location.reload()}>Reload</button>
        </div>
        <pre className="crash-detail">{String(this.state.error?.stack ?? this.state.error)}</pre>
      </div>
    );
  }
}
