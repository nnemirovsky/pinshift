import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import vm from 'node:vm';
import { bookmarklet } from '../../src/proxy/index.ts';
import {
  extendCspHeader,
  extendMetaCsp,
  extendPolicy,
  injectTag,
  restoreCookieNames,
  rewriteOrigin,
  rewriteSetCookie,
  rewriteUrl,
  scriptTag,
} from '../../src/proxy/rewrite.ts';

const SVC = 'https://pinshift.example.ts.net';
const fixedNonce = () => 'OURNONCE';

describe('extendPolicy', () => {
  test('adds the service to the directives the overlay needs and drops nothing', () => {
    const { policy, nonce } = extendPolicy("default-src 'self'; script-src 'self' https://cdn.example.com; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'", SVC);
    assert.equal(
      policy,
      `default-src 'self'; script-src 'self' https://cdn.example.com ${SVC}; connect-src 'self' ${SVC}; img-src 'self' data: ${SVC}; frame-ancestors 'none'`,
    );
    assert.equal(nonce, null);
  });

  test('adds a directive only where default-src would otherwise decide', () => {
    const { policy } = extendPolicy("default-src 'self'; script-src 'self'", SVC);
    assert.equal(policy, `default-src 'self'; script-src 'self' ${SVC}; connect-src 'self' ${SVC}; img-src 'self' ${SVC}`);
    // No default-src: connect and img are unrestricted, so nothing is added for them.
    assert.equal(extendPolicy("script-src 'self'", SVC).policy, `script-src 'self' ${SVC}`);
  });

  test("replaces 'none', which must stand alone", () => {
    assert.equal(extendPolicy("default-src 'none'", SVC).policy, `default-src 'none'; script-src ${SVC}; connect-src ${SVC}; img-src ${SVC}`);
  });

  test('leaves a directive that already allows the service', () => {
    const policy = `script-src * ; connect-src https: ; img-src ${SVC}`;
    assert.equal(extendPolicy(policy, SVC).policy, `script-src *; connect-src https:; img-src ${SVC}`);
  });

  test('extends script-src-elem when the site uses it', () => {
    const { policy } = extendPolicy("script-src 'self'; script-src-elem 'self'", SVC);
    assert.equal(policy, `script-src 'self' ${SVC}; script-src-elem 'self' ${SVC}`);
  });

  test('copies the page nonce for the tag', () => {
    const { policy, nonce } = extendPolicy("script-src 'nonce-abc123' 'strict-dynamic'; object-src 'none'", SVC, fixedNonce);
    assert.equal(nonce, 'abc123');
    assert.equal(policy, `script-src 'nonce-abc123' 'strict-dynamic' ${SVC}; object-src 'none'`);
  });

  test('a hash-only strict-dynamic policy gets a nonce of our own', () => {
    const { policy, nonce } = extendPolicy("script-src 'sha256-AAAA' 'strict-dynamic'", SVC, fixedNonce);
    assert.equal(nonce, 'OURNONCE');
    assert.equal(policy, `script-src 'sha256-AAAA' 'strict-dynamic' ${SVC} 'nonce-OURNONCE'`);
  });

  test("never adds a nonce beside 'unsafe-inline', which it would switch off", () => {
    const { policy, nonce } = extendPolicy("script-src 'self' 'unsafe-inline'", SVC, fixedNonce);
    assert.equal(nonce, null);
    assert.ok(!policy.includes('nonce-'));
  });

  test('a policy with no directive the overlay touches is unchanged', () => {
    assert.equal(extendPolicy("frame-ancestors 'self'", SVC).policy, "frame-ancestors 'self'");
    assert.equal(extendPolicy('', SVC).policy, '');
  });
});

describe('extendCspHeader', () => {
  test('extends every policy of a comma-separated header', () => {
    const { policy, nonce } = extendCspHeader("script-src 'self', script-src 'nonce-n1' https:", SVC);
    assert.equal(policy, `script-src 'self' ${SVC}, script-src 'nonce-n1' https:`);
    assert.equal(nonce, 'n1');
  });
});

describe('extendMetaCsp', () => {
  test('rewrites a policy written into the page', () => {
    const html = `<head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self' 'nonce-m1'"></head>`;
    const out = extendMetaCsp(html, SVC, null);
    assert.equal(out.nonce, 'm1');
    assert.ok(out.html.includes(`content="default-src 'self'; script-src 'self' 'nonce-m1' ${SVC}; connect-src 'self' ${SVC}; img-src 'self' ${SVC}"`));
    assert.ok(out.html.includes('<meta charset="utf-8">'));
  });
  test('leaves other meta tags and pages without one alone', () => {
    const html = '<meta name="viewport" content="width=device-width"><p>content="x"</p>';
    assert.deepEqual(extendMetaCsp(html, SVC, 'h1'), { html, nonce: 'h1' });
  });
});

describe('injectTag', () => {
  const tag = scriptTag(SVC, 'site_1', null);
  test('goes in front of the last closing body tag', () => {
    assert.equal(injectTag('<body><p>a</p></BODY></html>', tag), `<body><p>a</p>${tag}</BODY></html>`);
    assert.equal(injectTag('<body>"</body>"</body>', tag), `<body>"</body>"${tag}</body>`);
  });
  test('goes at the end when the page has no body tag', () => {
    assert.equal(injectTag('<p>fragment</p>', tag), `<p>fragment</p>${tag}`);
  });
  test('is added once', () => {
    const once = injectTag('<body></body>', tag);
    assert.equal(injectTag(once, tag), once);
  });
  test('escapes what goes into attributes and carries the nonce', () => {
    assert.equal(
      scriptTag(`${SVC}/`, 'a"b<c', 'n&1'),
      `<script src="${SVC}/pinshift.js" data-site="a&quot;b&lt;c" data-pinshift-proxy nonce="n&amp;1" async></script>`,
    );
  });
});

describe('rewriteUrl', () => {
  const target = 'https://staging.example.com';
  const proxy = 'http://127.0.0.1:7468';
  test('sends redirects to the site back through the proxy', () => {
    assert.equal(rewriteUrl('https://staging.example.com/login?next=%2Fa#top', target, proxy), 'http://127.0.0.1:7468/login?next=%2Fa#top');
    assert.equal(rewriteUrl('http://staging.example.com/', target, proxy), 'http://127.0.0.1:7468/');
  });
  test('leaves relative paths and other hosts alone', () => {
    assert.equal(rewriteUrl('/next', target, proxy), '/next');
    assert.equal(rewriteUrl('https://accounts.example.org/oauth?redirect_uri=https%3A%2F%2Fstaging.example.com%2Fcb', target, proxy), 'https://accounts.example.org/oauth?redirect_uri=https%3A%2F%2Fstaging.example.com%2Fcb');
    assert.equal(rewriteUrl('*', target, proxy), '*');
  });
  test('an allowed origin that names the site becomes the proxy, with no path added', () => {
    assert.equal(rewriteOrigin('https://staging.example.com', target, proxy), proxy);
    assert.equal(rewriteOrigin('*', target, proxy), '*');
    assert.equal(rewriteOrigin('https://other.example.com', target, proxy), 'https://other.example.com');
  });
});

describe('cookies', () => {
  test('on a plain http proxy a cookie loses what a browser would refuse it for', () => {
    assert.equal(rewriteSetCookie('sid=abc; Domain=.example.com; Path=/; Secure; HttpOnly; SameSite=None', false), 'sid=abc; Path=/; HttpOnly; SameSite=Lax');
    assert.equal(rewriteSetCookie('__Host-csrf=x; Path=/; Secure; SameSite=Strict', false), '__ps_Host-csrf=x; Path=/; SameSite=Strict');
    assert.equal(rewriteSetCookie('__Secure-token=y; Secure; Partitioned', false), '__ps_Secure-token=y');
  });
  test('behind https only the domain goes', () => {
    assert.equal(rewriteSetCookie('__Host-csrf=x; Domain=example.com; Path=/; Secure; SameSite=None', true), '__Host-csrf=x; Path=/; Secure; SameSite=None');
  });
  test('a value with = and ; free text survives', () => {
    assert.equal(rewriteSetCookie('t=a=b==; Expires=Wed, 21 Oct 2027 07:28:00 GMT; domain=x.y', false), 't=a=b==; Expires=Wed, 21 Oct 2027 07:28:00 GMT');
  });
  test('the site gets its own cookie names back', () => {
    assert.equal(restoreCookieNames('a=1; __ps_Host-csrf=x; __ps_Secure-token=y', false), 'a=1; __Host-csrf=x; __Secure-token=y');
    assert.equal(restoreCookieNames('__ps_Host-csrf=x', true), '__ps_Host-csrf=x');
  });
});

describe('bookmarklet', () => {
  const run = (url: string, existing: Record<string, unknown> = {}) => {
    const appended: Array<Record<string, unknown>> = [];
    const attrs = () => {
      const el: Record<string, unknown> = { attrs: {} as Record<string, string> };
      el.setAttribute = (k: string, v: string) => ((el.attrs as Record<string, string>)[k] = v);
      return el;
    };
    const window: Record<string, unknown> = { ...existing };
    const document = {
      querySelector: () => (existing.__tagged ? {} : null),
      createElement: () => attrs(),
      head: { appendChild: (el: Record<string, unknown>) => appended.push(el) },
    };
    assert.ok(url.startsWith('javascript:'));
    vm.runInNewContext(decodeURIComponent(url.slice('javascript:'.length)), { window, document });
    return { window, appended };
  };

  test('loads the overlay once, with the site, and asks it to switch on', () => {
    const { window, appended } = run(bookmarklet(`${SVC}/`, 'site_1'));
    assert.equal(window.__pinshift_activate, true);
    assert.equal(appended.length, 1);
    assert.equal(appended[0]!.src, `${SVC}/pinshift.js`);
    assert.equal(appended[0]!.async, true);
    assert.equal((appended[0]!.attrs as Record<string, string>)['data-site'], 'site_1');
  });

  test('switches an overlay that is already there on instead of loading it again', () => {
    let on = 0;
    const { appended } = run(bookmarklet(SVC, 'site_1'), { pinshift: { on: () => on++ } });
    assert.equal(on, 1);
    assert.equal(appended.length, 0);
  });

  test('does not add a second tag while the first is still loading', () => {
    assert.equal(run(bookmarklet(SVC, 'site_1'), { __tagged: true }).appended.length, 0);
  });

  test('a site id cannot break out of the script', () => {
    const { appended } = run(bookmarklet(SVC, `x');alert(1);('`));
    assert.equal((appended[0]!.attrs as Record<string, string>)['data-site'], `x');alert(1);('`);
  });

  test('refuses an address that is not http or https, and an empty site', () => {
    assert.throws(() => bookmarklet('javascript:alert(1)', 's'), /must start with http/);
    assert.throws(() => bookmarklet(SVC, ' '), /needs a site id/);
  });
});
