// A stand-in for the Keycloak realm, served from the smoke's own origin, so the built sign-in code runs with no real login.

const AUTH_PATH = '/smoke-auth';
const REALM = 'eao-epic';
const OIDC_PATH = `${AUTH_PATH}/realms/${REALM}/protocol/openid-connect/`;

// keycloak-js loads the cookie check on every page load: the first one and the return from sign-in.
const EXPECTED_REQUESTS = { '3p-cookies/step1.html': 2, auth: 1, token: 1 };

/** env.js keys that point the app's sign-in at the stand-in. */
export const signedInEnv = (base) => ({
  KEYCLOAK_ENABLED: true,
  KEYCLOAK_URL: new URL(AUTH_PATH, base).toString(),
  KEYCLOAK_REALM: REALM
});

const encode = (part) => Buffer.from(JSON.stringify(part)).toString('base64url');

/** keycloak-js only decodes tokens, so this one carries no signature and opens nothing. */
function unsignedToken(claims) {
  const now = Math.floor(Date.now() / 1000);
  return `${encode({ alg: 'none', typ: 'JWT' })}.${encode({ iat: now, exp: now + 3600, sub: 'smoke-user', sid: 'smoke-session', ...claims })}.`;
}

const htmlScript = (script) => ({ contentType: 'text/html', body: `<!doctype html><script>${script}</script>` });

/**
 * Sign every page of `context` in as a sysadmin. `accessToken` is the bearer the API calls must carry;
 * `problems()` gives the reasons the requests seen so far are not one complete sign-in.
 */
export async function routeSignIn(context) {
  const accessToken = unsignedToken({ preferred_username: 'smoke-staff', realm_access: { roles: ['sysadmin'] } });
  const seen = {};
  const unexpected = [];
  let nonce;

  const answers = {
    '3p-cookies/step1.html': () => htmlScript("parent.postMessage('supported', '*')"),
    auth: (url) => {
      nonce = url.searchParams.get('nonce');
      const back = new URL(url.searchParams.get('redirect_uri'));
      back.hash = new URLSearchParams({ state: url.searchParams.get('state'), code: 'smoke-code' }).toString();
      return htmlScript(`location.replace(${JSON.stringify(back.toString())})`);
    },
    token: () => ({ json: { access_token: accessToken, id_token: unsignedToken({ nonce }), token_type: 'Bearer' } })
  };

  // The app redirects to sign-in by itself only when an earlier session is remembered.
  await context.addInitScript(() => localStorage.setItem('isLoggedIn', 'true'));
  await context.route(
    (url) => url.pathname.startsWith(`${AUTH_PATH}/`),
    async (route) => {
      const url = new URL(route.request().url());
      const step = url.pathname.replace(OIDC_PATH, '');
      if (!Object.hasOwn(answers, step)) {
        // Preview answers unknown paths with the app's own page, which would hide the request.
        unexpected.push(url.pathname);
        await route.abort();
        return;
      }
      seen[step] = (seen[step] ?? 0) + 1;
      await route.fulfill(answers[step](url));
    }
  );

  const problems = () => [
    ...Object.entries(EXPECTED_REQUESTS)
      .filter(([step, count]) => seen[step] !== count)
      .map(([step, count]) => `sign-in asked for ${step} ${seen[step] ?? 0} times, want ${count}`),
    ...unexpected.map((pathname) => `sign-in asked for ${pathname}, which the smoke does not serve`)
  ];
  return { accessToken, problems };
}
