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
  import { StockChartWorkspace } from './src/components/chart/StockChartWorkspace.tsx';
  import { MarketScanner } from './src/components/scanner/MarketScanner.tsx';
  import { LiquidityBoard } from './src/components/liquidity/LiquidityBoard.tsx';
  import { deriveStockAnalyticsFromCandles } from './src/utils/calculations.ts';
  function RankingFixture() {
    const [expired,setExpired] = useState(false);
    const stocks = ['CURRENT','PRIOR','STALE'].map(symbol=>{
      const candles = [2,3,4,5,6,9].map(day=>{
        const timestamp = '2026-03-'+String(day).padStart(2,'0');
        const sweep = symbol==='PRIOR' ? 6 : 9;
        return {timestamp,timeUnix:Date.parse(timestamp+'T00:00:00+05:30')/1000,
          open:100,close:100,low:day===3?95:day===sweep?94:99,high:101,volume:900};
      });
      const stale = symbol==='STALE'||(symbol==='CURRENT' && expired);
      return {symbol,companyName:'Simulated equity',sector:'Test',lastPrice:100,change:0,
        volume:900,changePercent:0,candles1D:candles,isDemoData:true,dataAvailable:true,
        feedStatus:stale?'STALE':'LIVE',
        ...deriveStockAnalyticsFromCandles({symbol,currentVolume:900,changePercent:0,candles,
          istDateISO:'2026-03-09',sessionState:'MARKET_OPEN'})};
    });
    return <div className="bg-slate-950 text-white p-4">
      <button onClick={()=>setExpired(true)}>Expire test quote</button>
      <section data-testid="scanner"><MarketScanner stocks={stocks} watchlists={[]} onSelectStock={()=>{}} onAddToWatchlist={()=>{}} /></section>
      <section data-testid="board"><LiquidityBoard stocks={stocks} onSelectStock={()=>{}} /></section>
    </div>;
  }
  const dailyBars = Array.from({length:80}, (_,i) => {
    const timeUnix = Date.parse('2026-03-09T00:00:00+05:30')/1000 - (79-i)*86400;
    return {timeUnix, timestamp:new Date((timeUnix+19800)*1000).toISOString().slice(0,10),
      open:165, close:166, high:180, low:150, volume:900};
  });
  function ChartFixture() {
    const stock = {symbol:'RELIANCE',companyName:'Fixture',isDemoData:false,lastPrice:179,
      change:1,changePercent:1,relativeVolume:1,candles1D:dailyBars,liquidityLevels:[]};
    return <StockChartWorkspace stocks={[stock]} selectedSymbol="RELIANCE" onSelectSymbol={()=>{}}
      marketSessionState="MARKET_OPEN" refreshIntervalSec={location.search === '?chart-auto' ? 5 : 0} preferences={{timeframe:'15M'}}
      onChartRateLimit={until=>window.testDeadline=until} />;
  }
  function Panel() {
    const [active, setActive] = useState(() => loadIsolatedDiagnosticMode());
    return <SettingsDataSources dataSource="LIVE_UPSTOX"
      isDiagnosticMode={active} onToggleDiagnosticMode={next => {
        saveIsolatedDiagnosticMode(next); setActive(next);
      }} onOpenImporter={()=>{}} onResetData={()=>{}} />;
  }
  createRoot(document.getElementById('root')).render(location.search === '?rankings' ? <RankingFixture/> : location.search.startsWith('?chart') ? <ChartFixture/> : location.search ? <App/> : <Panel/>);
`;

async function main() {
  const bundle = await build({
    stdin: { contents: fixture, loader: 'tsx', resolveDir: process.cwd() },
    write: false, bundle: true, jsx: 'automatic', platform: 'browser',
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [{
      name: 'fixture-only-auth',
      setup(builder) {
        // Expose chart handles only in this ephemeral, offline esbuild fixture.
        builder.onLoad({filter:/StockChartWorkspace[.]tsx$/}, ({path}) => ({
          loader:'tsx', contents:fs.readFileSync(path,'utf8').replace(
            'chartInstanceRef.current = chart;',
            'window.fixtureChart = {chart,candleSeries,volumeSeries,sma20Series,sma50Series}; chartInstanceRef.current = chart;')
        }));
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
      let chartStep = 'opening';
      const opening = Date.parse('2026-03-10T09:15:00+05:30')/1000;
      const fixtureBar = (timeUnix,close) => ({
        timeUnix,timestamp:new Date(timeUnix*1000).toISOString(),open:close-1,high:close+2,low:close-2,close,volume:close*10
      });
      await page.context().grantPermissions(['clipboard-read','clipboard-write'], {origin});
      page.on('pageerror', err => errors.push(err.message));
      page.setDefaultTimeout(10000);
      await page.route('**/*', async route => {
        const u = new URL(route.request().url());
        if (u.pathname.startsWith('/api/market/') || u.hostname === 'api.upstox.com')
          requests.push(u.pathname + u.search);
        if (u.origin !== origin) return route.abort();
        if (u.pathname === '/api/market/candles') {
          if (chartStep === 'limited') return route.fulfill({json:{data:[],meta:{
            errorCode:'HTTP_429',retryAfterSeconds:400,developingBarStatus:'UNAVAILABLE',
            isDevelopingLastCandle:false,staleWarning:'Simulated candle cooldown'}}});
          const dailyView = u.searchParams.get('timeframe') === '1D';
          const data = Array.from({length:80},(_,i)=>{
            const n = 79-i;
            if (dailyView) {
              const day = opening-33300-n*86400;
              return {...fixtureBar(day,100+i),timestamp:new Date((day+19800)*1000).toISOString().slice(0,10)};
            }
            const t = n ? opening-Math.ceil(n/25)*86400+((25-n%25)%25)*900 : opening;
            return fixtureBar(t,100+i);
          });
          if (!dailyView && chartStep === 'rollover') data.push(fixtureBar(opening+900,180));
          if (chartStep === 'sessionOnly' && u.searchParams.has('baselineDate')) {
            data.splice(0,79);
            data[0] = fixtureBar(opening,181);
          }
          return route.fulfill({json:{data,meta:{marketSessionState:'MARKET_OPEN',serverFetchedAtMs:await page.evaluate(()=>Date.now()),isDevelopingLastCandle:chartStep!=='waiting'}}});
        }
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

        await page.clock.setSystemTime(new Date('2026-03-10T09:29:55+05:30'));
        await page.goto(origin+'/fixture?chart');
        const waitChart = async tf => page.waitForFunction(tf=>{
          const x=window.fixtureChart;
          // A cached daily fallback may paint first. Wait for the broker fixture's
          // distinct final close before checking indicators and viewport.
          if (!x || x.candleSeries.data().length !== 80 || x.candleSeries.data()[79].close !== 179) return false;
          return typeof x.candleSeries.data()[79].time === (tf==='1D'?'string':'number');
        },tf);
        const measure = () => page.evaluate(()=>{
          const {chart,candleSeries,sma20Series,sma50Series,volumeSeries} = window.fixtureChart;
          const bars=candleSeries.data();
          return {range:chart.timeScale().getVisibleLogicalRange(),size:bars.length,
            unique:new Set(bars.map(b=>b.time)).size, last:bars.at(-1).time,prev:bars.at(-2).time,
            volume:volumeSeries.data().at(-1).value, fast:sma20Series.data().at(-1).value,
            slow:sma50Series.data().at(-1).value};
        });
        await waitChart('15M');
        await page.getByText(/PDH .*2026-03-09/).waitFor();
        assert.equal(await page.getByText(/awaiting current session candle/).count(),0);
        for (const tf of ['1D','15M','1D','15M','1D','15M']) {
          await button(tf).click();
          await waitChart(tf);
          // Lightweight Charts applies fitContent on its next animation frame.
          await page.waitForFunction(()=>{
            const r=window.fixtureChart.chart.timeScale().getVisibleLogicalRange();
            return r && r.from<2 && r.to>=78 && r.to<82;
          }).catch(async error=>{
            console.error(label,tf,await measure());
            throw error;
          });
          const m=await measure();
          assert(m.range.from < 2 && m.range.to >= 78 && m.range.to < 82, JSON.stringify(m));
          assert.equal(m.fast,169.5);
          assert.equal(m.slow,154.5);
        }
        await page.evaluate(()=>window.fixtureChart.chart.timeScale().setVisibleLogicalRange({from:35,to:71}));
        await page.waitForFunction(()=>Math.abs(window.fixtureChart.chart.timeScale().getVisibleLogicalRange().from-35)<0.1);
        chartStep='waiting';
        await page.clock.setSystemTime(new Date('2026-03-10T09:30:05+05:30'));
        await button('Refresh').click();
        await page.getByText('AWAITING 09:30 IST BAR',{exact:true}).waitFor();
        assert.equal(await page.getByText('CONFIRMED CLOSE',{exact:true}).count(),0);
        assert.equal((await measure()).last, opening);
        await shot('awaiting');
        chartStep='rollover';
        await page.clock.setSystemTime(new Date('2026-03-10T09:31:19+05:30'));
        await button('Refresh').click();
        await page.waitForFunction(t=>window.fixtureChart.candleSeries.data().at(-1).time===t,opening+900);
        // Index 71 becomes 70 after dropping the oldest bar. The timestamp
        // on the right edge should not change while viewing earlier history.
        await page.waitForFunction(()=>Math.abs(window.fixtureChart.chart.timeScale().getVisibleLogicalRange().to-70)<0.1);
        await page.getByText('DEVELOPING BAR',{exact:true}).waitFor();
        assert.equal(await page.getByText('AWAITING 09:30 IST BAR',{exact:true}).count(),0);
        const rolled=await measure();
        assert.equal(rolled.size,80); assert.equal(rolled.unique,80);
        assert.equal(rolled.prev,opening); assert.equal(rolled.volume,1800);
        assert.equal(rolled.fast,170.5); assert.equal(rolled.slow,155.5);
        assert(Math.abs(rolled.range.to-rolled.range.from-36)<0.1);
        chartStep='limited';
        await button('Refresh').click();
        await page.getByText('LAST KNOWN BAR',{exact:true}).waitFor();
        assert.equal(await page.getByText('CONFIRMED CLOSE',{exact:true}).count(),0);
        assert(await page.evaluate(()=>window.testDeadline>Date.now()));
        assert.equal((await measure()).last,opening+900);
        await shot('preserved-chart');
        chartStep='opening';
        await page.clock.setSystemTime(new Date('2026-03-10T09:20:00+05:30'));
        await page.goto(origin+'/fixture?chart-auto');
        await waitChart('15M');
        chartStep='sessionOnly';
        await page.clock.fastForward(11000);
        await page.waitForFunction(()=>window.fixtureChart.candleSeries.data().at(-1)?.close===181);
        const retained = await measure();
        assert.equal(retained.size,80);
        assert.equal(retained.unique,80);
        assert.equal(retained.fast,169.6);
        assert.equal(retained.slow,154.54);
        assert(requests.some(r=>r.includes('mode=incremental') && r.includes('baselineDate=2026-03-10')));
        assert(!requests.some(r=>r.includes('baselineDate=') && (r.includes('mode=full') || r.includes('refresh=1'))));
        console.log(label+' preserved 80 bars and recalculated both SMAs on session-only refresh');
        console.log(label+' passed chart switches, SMA values, 09:30 rollover and retained bars under 429');
        const countBeforeRanking = requests.length;
        await page.goto(origin+'/fixture?rankings');
        const scanner = page.getByTestId('scanner');
        const board = page.getByTestId('board');
        const boardRow = name=>board.getByRole('row').filter({hasText:name});
        await button('Session Sweep').click();
        await scanner.getByText('Showing 1 of 3 stocks').waitFor();
        const currentRow = scanner.getByRole('row').filter({hasText:'CURRENT'});
        assert.equal(await currentRow.count(),1);
        assert.match(await boardRow('CURRENT').innerText(),/2 Levels Swept/);
        assert.match(await boardRow('PRIOR').innerText(),/None/);
        assert.doesNotMatch(await boardRow('STALE').innerText(),/Swept/);
        assert.equal(await currentRow.getByRole('cell').nth(7).innerText(),
          await boardRow('CURRENT').getByRole('cell').nth(2).innerText());
        await shot('rankings');
        await button('Expire test quote').click();
        await scanner.getByText('Showing 0 of 3 stocks').waitFor();
        assert.doesNotMatch(await boardRow('CURRENT').innerText(),/Swept/);
        assert.equal(requests.length,countBeforeRanking);
        console.log(label+' passed scanner and board agreement, historical sweep exclusion and stale quote transition');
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
