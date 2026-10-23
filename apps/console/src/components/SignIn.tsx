import { useState } from 'react';
import { api, queryClient } from '../api';

/** Section 13.3: sign in with FACTORY_ADMIN_TOKEN; the server sets an HTTP-only session cookie. */
export function SignIn() {
  const [token, setToken] = useState('');
  const [error, setError] = useState<string | null>(null);
  return (
    <form
      className="card signin"
      onSubmit={async (e) => {
        e.preventDefault();
        try {
          await api('POST', '/api/session', { token });
          setError(null);
          await queryClient.invalidateQueries();
        } catch (err) {
          setError((err as Error).message);
        }
      }}
    >
      <h1>Sign in</h1>
      <p className="ink-2">Paste the admin token the factory was started with (FACTORY_ADMIN_TOKEN).</p>
      <label className="field">
        Admin token
        <input
          className="input mono"
          type="password"
          value={token}
          onChange={(e) => setToken(e.target.value)}
        />
      </label>
      {error && <p className="fail s13">{error}</p>}
      <button type="submit" className="btn dark">
        Sign in
      </button>
    </form>
  );
}
