/**
 * Firebase Auth user management through the Identity Toolkit REST API,
 * authenticated with the service-account access token. This replaces the
 * Admin SDK calls (disable user, revoke refresh tokens, custom claims)
 * without Cloud Functions or Blaze.
 */

export function createIdentityClient({ projectId, getAccessToken, fetchImpl, now }) {
  const doFetch = fetchImpl || ((...args) => fetch(...args));
  const clock = now || (() => Date.now());
  const base = `https://identitytoolkit.googleapis.com/v1/projects/${encodeURIComponent(projectId)}`;

  async function call(path, body) {
    const token = await getAccessToken();
    const response = await doFetch(`${base}${path}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    if (response.status === 404) {
      const error = new Error('Auth user not found');
      error.code = 'auth/user-not-found';
      throw error;
    }
    if (!response.ok) {
      // Identity Toolkit reports unknown users as 400 USER_NOT_FOUND.
      let detail = '';
      try {
        const parsed = await response.json();
        detail = String(parsed?.error?.message || '');
      } catch {
        detail = '';
      }
      const error = new Error('Identity Toolkit request failed');
      error.code = detail.includes('USER_NOT_FOUND')
        ? 'auth/user-not-found'
        : 'internal';
      throw error;
    }
    return response.json().catch(() => ({}));
  }

  return {
    /** Disables or re-enables sign-in for a user (suspension). */
    async updateUser(uid, { disabled }) {
      await call('/accounts:update', { localId: uid, disableUser: disabled === true });
    },

    /**
     * Revokes refresh tokens by moving validSince to now: existing ID
     * tokens keep working until they expire (<= 1 h), refresh stops.
     * Same semantics as Admin SDK revokeRefreshTokens.
     */
    async revokeRefreshTokens(uid) {
      await call('/accounts:update', {
        localId: uid,
        validSince: String(Math.floor(clock() / 1000)),
      });
    },

    async lookupUser({ uid = null, email = null } = {}) {
      const body = uid ? { localId: [uid] } : { email: [email] };
      const result = await call('/accounts:lookup', body);
      const user = Array.isArray(result.users) ? result.users[0] : null;
      if (!user) {
        const error = new Error('Auth user not found');
        error.code = 'auth/user-not-found';
        throw error;
      }
      let customClaims = {};
      if (typeof user.customAttributes === 'string' && user.customAttributes) {
        try {
          customClaims = JSON.parse(user.customAttributes) || {};
        } catch {
          customClaims = {};
        }
      }
      return {
        uid: user.localId,
        email: user.email || null,
        disabled: user.disabled === true,
        customClaims,
      };
    },

    /** Replaces the full custom-claims set (callers merge beforehand). */
    async setCustomClaims(uid, claims) {
      await call('/accounts:update', {
        localId: uid,
        customAttributes: JSON.stringify(claims || {}),
      });
    },
  };
}
