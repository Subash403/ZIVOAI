import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import robots from '../src/app/robots';
import sitemap from '../src/app/sitemap';

test('SEO, Robots Privacy & Sitemap Canonical Routing', async (t) => {
  await t.test('robots configuration strictly disallows indexing of private paths', () => {
    const robotsConfig = robots();
    assert.ok(robotsConfig.rules);
    const rule = Array.isArray(robotsConfig.rules) ? robotsConfig.rules[0] : robotsConfig.rules;
    const disallow = Array.isArray(rule.disallow) ? rule.disallow : [rule.disallow];

    assert.ok(disallow.includes('/admin'));
    assert.ok(disallow.includes('/admin/*'));
    assert.ok(disallow.includes('/account'));
    assert.ok(disallow.includes('/account/*'));
    assert.ok(disallow.includes('/checkout'));
    assert.ok(disallow.includes('/checkout/*'));
    assert.ok(disallow.includes('/api/*'));
  });

  await t.test('robots configuration explicitly allows public storefront routes', () => {
    const robotsConfig = robots();
    const rule = Array.isArray(robotsConfig.rules) ? robotsConfig.rules[0] : robotsConfig.rules;
    const allow = Array.isArray(rule.allow) ? rule.allow : [rule.allow];

    assert.ok(allow.includes('/'));
    assert.ok(allow.includes('/projects'));
    assert.ok(allow.includes('/projects/*'));
    assert.ok(allow.includes('/policies'));
  });

  await t.test('canonical fallback uses APP_URL > NEXT_PUBLIC_APP_URL > https://zivoai.in with normalized trailing slash', async () => {
    const env = process.env as Record<string, string | undefined>;
    const prevApp = env.APP_URL;
    const prevPublic = env.NEXT_PUBLIC_APP_URL;

    try {
      delete env.APP_URL;
      delete env.NEXT_PUBLIC_APP_URL;

      assert.equal(robots().sitemap, 'https://zivoai.in/sitemap.xml');
      const defaultSitemap = await sitemap();
      assert.equal(defaultSitemap[0].url, 'https://zivoai.in');
      assert.ok(defaultSitemap.some((e) => e.url === 'https://zivoai.in/projects'));
      assert.ok(defaultSitemap.some((e) => e.url === 'https://zivoai.in/projects/custom'));
      assert.ok(defaultSitemap.every((e) => !e.url.includes('zivo.ai')));

      env.NEXT_PUBLIC_APP_URL = 'https://preview.zivoai.in///';
      assert.equal(robots().sitemap, 'https://preview.zivoai.in/sitemap.xml');

      env.APP_URL = 'https://www.zivoai.in/';
      assert.equal(robots().sitemap, 'https://www.zivoai.in/sitemap.xml');
      const appUrlSitemap = await sitemap();
      assert.equal(appUrlSitemap[0].url, 'https://www.zivoai.in');
    } finally {
      if (prevApp === undefined) delete env.APP_URL;
      else env.APP_URL = prevApp;
      if (prevPublic === undefined) delete env.NEXT_PUBLIC_APP_URL;
      else env.NEXT_PUBLIC_APP_URL = prevPublic;
    }
  });

  await t.test('layout.tsx metadataBase uses APP_URL || NEXT_PUBLIC_APP_URL || https://zivoai.in', () => {
    const layoutSource = fs.readFileSync(path.join(process.cwd(), 'src/app/layout.tsx'), 'utf8');
    assert.ok(layoutSource.includes("process.env.APP_URL ||"));
    assert.ok(layoutSource.includes("process.env.NEXT_PUBLIC_APP_URL ||"));
    assert.ok(layoutSource.includes("'https://zivoai.in'"));
    assert.ok(!layoutSource.includes('https://zivo.ai'));
  });
});
