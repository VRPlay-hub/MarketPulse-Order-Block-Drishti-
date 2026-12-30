// CI-only harness. No backend, saved sessions, external resources or broker credentials.
const { chromium } = require('playwright');
const { build } = require('esbuild');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');

const origin = 'http://127.0.0.1:4173';
const dist = path.resolve('dist');
const fixture = `
  import { createRoot } from 'react-dom/client';
  import App from './src/App.tsx';
  import { useState } from 'react';
  import { SettingsDataSources } from './src/components/settings/SettingsDataSources.tsx';
  import { loadIsolatedDiagnosticMode, saveIsolatedDiagnosticMode } from './src/utils/marketSync.ts';
  function Panel() {
    const [active, setActive] = useState(() => loadIsolatedDiagnosticMode());
    return <SettingsDataSources dataSource="LIVE_UPSTOX"
      isDiagnosticMode={active} onToggleDiagnosticMode={next => {
        saveIsolatedDiagnosticMode(next); setActive(next);
      }} onOpenImporter={()=>{}} onResetData={()=>{}} />;
  }
  createRoot(document.getElementById('root')).render(location.search ? <App/> : <Panel/>);
`;

async function main() {
  const bundle = await build({
    stdin: { contents: fixture, loader: 'tsx', resolveDir: process.cwd() },
    write: false, bundle: true, jsx: 'automatic', platform: 'browser',
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [{
      name: 'fixture-only-auth',
      setup(builder) {
        const mocks = {
          authService: `
            const user = { uid:'test-id', email:'fixture@example.com', displayName:'Test Owner', provider:'firebase-google', emailVerified:true };
            export const initializeAuth = () => () => {};
            export const subscribeAuth = fn => { fn(user,true); return () => {}; };
            export const getFirebaseIdToken = async () => 'local-test';
            export const getCurrentUser = () => user, isProductionEnvironment = () => true;
            export const signOutUser = async()=>{}, signInWithGoogle = async()=>user,
              switchTestTrader = signInWithGoogle, registerSecureAccount = signInWithGoogle,
              loginSecureAccount = signInWithGoogle;
          `,
          persistenceService: `
            export const getUserWatchlists = async()=>[], getUserTrades = async()=>[], getUserChartPreferences = async()=>null;
            export const saveUserWatchlists = async()=>{}, deleteUserWatchlist = async()=>{}, saveUserTrade = async()=>{},
              deleteUserTrade = async()=>{}, saveUserChartPreferences = async()=>{}, calculateJournalPerformanceStats = ()=>({});
          `,
          firebase: 'export const testConnection = async()=>true;'
        };
        builder.onResolve({filter:/\/(authService|persistenceService|firebase)\.[jt]s$/}, args => ({
          path:path.parse(args.path).name, namespace:'fixture'
        }));
        builder.onLoad({filter: /.*/, namespace:'fixture'}, args => ({contents:mocks[args.path]}));
      }
    }]
  });
  fs.mkdirSync('browser-results', {recursive:true});
  const browser = await chromium.launch();
  try {
    for (const [label, width, height] of [['desktop',1440,900],['mobile',390,844]]) {
      const page = await browser.newPage({ viewport:{width,height}, serviceWorkers:'block' });
      const errors = [], requests = [];
      await page.context().grantPermissions(['clipboard-read','clipboard-write'], {origin});
      page.on('pageerror', err => errors.push(err.message));
      page.setDefaultTimeout(10000);
      await page.route('**/*', async route => {
        const u = new URL(route.request().url());
        if (u.pathname.startsWith('/api/market/') || u.hostname === 'api.upstox.com')
          requests.push(u.pathname + u.search);
        if (u.origin !== origin) return route.abort();
        if (u.pathname === '/api/market/auth/verify')
          return route.fulfill({json:{data:{authorized:true}}});
        if (u.pathname === '/fixture') {
          const styles = fs.readdirSync('dist/assets').filter(f=>f.endsWith('.css'))
            .map(f=>'<link rel="stylesheet" href="/assets/'+f+'">').join('');
          return route.fulfill({contentType:'text/html',body:styles+'<div id="root"></div><script src="/fixture.js"></script>'});
        }
        if (u.pathname === '/fixture.js')
          return route.fulfill({contentType:'application/javascript',body:bundle.outputFiles[0].text});
        if (['/api/market/status','/api/market/upstox/status'].includes(u.pathname))
          return route.fulfill({json:{success:true,data:null}});
        if (u.pathname === '/api/market/diagnostics/isolated')
          return route.fulfill({json:{success:true,data:{
            target:'reliance_daily',label:'Simulated daily response',status:'RATE_LIMITED',upstreamRequestSent:true,
            cause:'UNKNOWN_HTTP_429',summary:'Simulated cooldown',latencyMs:7,
            requestCounts:{requestsLast1m:1,requestsLast30m:1},
            responseMetadata:{httpStatus:429,category:'historical_candles',
              classificationConfidence:'LOW',responseFormat:'TEXT',retryAfterSeconds:327}
          }}});
        const file = path.resolve(dist, '.'+(u.pathname === '/' ? '/index.html' : u.pathname));
        if (!file.startsWith(dist+path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile())
          return route.fulfill({status:404,body:''});
        return route.fulfill({path:file});
      });
      const button = name => page.getByRole('button',{name,exact:true});
      const daily = button('Test RELIANCE Daily Candle');
      const full = button('Run Feed Diagnostics');
      const shot = name => page.screenshot({path:'browser-results/'+label+'-'+name+'.png'});
      try {
        await page.goto(origin);
        await button('Sign in with Google').waitFor();
        await shot('login');
        assert.deepEqual(requests, [], 'Signed-out page requested market data');
        await page.goto(origin+'/fixture');
        await daily.waitFor();
        assert(await daily.isDisabled());
        await button('Enable Diagnostic Mode').click();
        await button('Exit Diagnostic Mode').waitFor();
        assert(await full.isDisabled());
        assert(requests.every(url => ['/api/market/status','/api/market/upstox/status'].includes(url)));
        requests.length = 0;
        await page.clock.install();
        await page.reload();
        await button('Exit Diagnostic Mode').waitFor();
        await page.clock.fastForward(31000);
        assert.deepEqual(requests, [], 'Detected background requests after isolated reload');
        assert.equal(await page.getByText('Not tested',{exact:true}).count(),3);
        await daily.click();
        await page.getByText('Simulated cooldown',{exact:true}).waitFor();
        assert.equal(await page.getByText('Not tested',{exact:true}).count(),2);
        await page.getByText('327s',{exact:true}).waitFor();
        await page.clock.fastForward(31000);
        assert.deepEqual(requests.filter(url=>!['/api/market/status','/api/market/upstox/status'].includes(url)),
          ['/api/market/diagnostics/isolated?target=reliance_daily']);
        await button('Copy diagnostic report').click();
        await page.getByText('Report copied',{exact:true}).waitFor();
        const report = await page.evaluate(() => navigator.clipboard.readText());
        assert.equal(JSON.parse(report)[0].retryAfterSeconds,327);
        assert(!report.includes('Simulated cooldown') && !report.includes('local-test'));
        await daily.scrollIntoViewIfNeeded();
        await shot('simulated-429');
        const intraday = button('Test RELIANCE Intraday 15M Candle');
        const quote = button('Test RELIANCE Quote');
        assert(await daily.isDisabled() && await intraday.isDisabled());
        assert(await quote.isEnabled());
        await page.reload();
        await daily.waitFor();
        assert(await daily.isDisabled() && await intraday.isDisabled(), 'Cooldown lost on reload');
        assert(await quote.isEnabled());
        await page.clock.fastForward(300000);
        assert(await daily.isEnabled() && await intraday.isEnabled());
        assert.equal(requests.filter(url=>url.includes('diagnostics/isolated')).length,1);
        await button('Exit Diagnostic Mode').click();
        await button('Enable Diagnostic Mode').waitFor();
        assert(await full.isEnabled());
        requests.length = 0;
        await page.goto(origin+'/fixture?diagnostics=isolated');
        await daily.waitFor();
        assert(await full.isDisabled());
        await page.clock.fastForward(61000);
        await page.reload();
        await daily.waitFor();
        await page.clock.fastForward(61000);
        assert.deepEqual(requests, ['/api/market/auth/verify','/api/market/auth/verify'],
          'Isolated app boot or reload attempted an extra request');
        assert.equal(await page.getByText('Disconnected',{exact:true}).count(),0);
        assert.equal(await page.getByText('DEMO DATA — NOT LIVE MARKET DATA',{exact:true}).count(),0);
        assert.equal(await button('Connect & Verify').count(),0);
        await shot('isolated-boot');
        assert.deepEqual(errors, []);
        console.log(label + ' passed login, isolation, reload and simulated HTTP 429');
      } catch (error) {
        console.error(errors);
        await shot('failure').catch(()=>{});
        throw error;
      } finally { await page.close(); }
    }
  } finally { await browser.close(); }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
