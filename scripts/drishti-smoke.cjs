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
  import { OrderBlockScanner } from './src/components/orderblocks/OrderBlockScanner.tsx';
  import { MarketScanner } from './src/components/scanner/MarketScanner.tsx';
  import { OverviewDashboard } from './src/components/overview/OverviewDashboard.tsx';
  import { WatchlistManager } from './src/components/watchlists/WatchlistManager.tsx';
  import { MarketXRay } from './src/components/xray/MarketXRay.tsx';
  import { LiquidityBoard } from './src/components/liquidity/LiquidityBoard.tsx';
  import { calculateMarketScore } from './src/utils/calculations.ts';
  import { deriveSectorsFromStocks } from './src/utils/marketFormat.ts';
  const dailyBars = Array.from({length:80}, (_,i) => {
    const timeUnix = Date.parse('2026-03-09T00:00:00+05:30')/1000 - (79-i)*86400;
    return {timeUnix, timestamp:new Date((timeUnix+19800)*1000).toISOString().slice(0,10),
      open:165, close:166, high:180, low:150, volume:900};
  });
  const day = (d,o,h,l,c,v=1000,dev=false) => ({
    timestamp:d, timeUnix:Date.parse(d+'T00:00:00+05:30')/1000, open:o, high:h, low:l, close:c, volume:v, isDeveloping:dev, isComplete:!dev
  });
  const fvgStocks = [
    {
      symbol:'FVGOPEN', companyName:'Open FVG', sector:'IT', lastPrice:111, change:1, changePercent:1, volume:1000,
      avgVolume20D:1000, relativeVolume:1, dataAvailable:true, analyticsAvailable:true, candlesAvailable:true, feedStatus:'LIVE', isDemoData:false,
      trend:'MODERATE_UP', bias:'BULLISH', liquidityLevels:[], volatilityPercent:1.5,
      score:calculateMarketScore({changePercent:1,relativeVolume:1,trend:'MODERATE_UP',hasRecentBullishOB:true,hasRecentBearishOB:false,hasBullishSweep:false,hasBearishSweep:false,hasBOS:true}),
      candles1D:[day('2026-03-01',100,101,99.5,100.5),day('2026-03-02',100.5,102,100,101.5),day('2026-03-03',102,103,100,100.2),day('2026-03-04',100.2,111,100.1,110.2,2000),day('2026-03-05',110,112,108,111)],
      activeOrderBlocks:[{id:'ob-open',symbol:'FVGOPEN',direction:'BULLISH_DEMAND',timeframe:'1D',low:100,high:103,meanThreshold:101.5,formationTime:'2026-03-03',displacementPercent:9.98,hasBreakOfStructure:true,retestCount:0,status:'FRESH',qualityScore:80,explanation:'Open FVG bull OB',ruleVersion:'v1',fairValueGap:{low:103,high:108,size:5,status:'OPEN',fillPercent:0,isFilled:false}}]
    },
    {
      symbol:'FVGPART', companyName:'Partial FVG', sector:'IT', lastPrice:109, change:1, changePercent:1, volume:1000,
      avgVolume20D:1000, relativeVolume:1, dataAvailable:true, analyticsAvailable:true, candlesAvailable:true, feedStatus:'LIVE', isDemoData:false,
      trend:'MODERATE_UP', bias:'BULLISH', liquidityLevels:[], volatilityPercent:1.5,
      score:calculateMarketScore({changePercent:1,relativeVolume:1,trend:'MODERATE_UP',hasRecentBullishOB:true,hasRecentBearishOB:false,hasBullishSweep:false,hasBearishSweep:false,hasBOS:true}),
      candles1D:[day('2026-03-01',100,101,99.5,100.5),day('2026-03-02',100.5,102,100,101.5),day('2026-03-03',102,103,100,100.2),day('2026-03-04',100.2,111,100.1,110.2,2000),day('2026-03-05',110,112,108,111),day('2026-03-06',110,111,105.5,109)],
      activeOrderBlocks:[{id:'ob-part',symbol:'FVGPART',direction:'BULLISH_DEMAND',timeframe:'1D',low:100,high:103,meanThreshold:101.5,formationTime:'2026-03-03',displacementPercent:9.98,hasBreakOfStructure:true,retestCount:0,status:'FRESH',qualityScore:80,explanation:'Partial FVG bull OB',ruleVersion:'v1',fairValueGap:{low:103,high:108,size:5,status:'PARTIAL',fillPercent:50,isFilled:false}}]
    },
    {
      symbol:'FVGFULL', companyName:'Filled Bear FVG', sector:'Banks', lastPrice:93, change:-1, changePercent:-1, volume:1000,
      avgVolume20D:1000, relativeVolume:1, dataAvailable:true, analyticsAvailable:true, candlesAvailable:true, feedStatus:'LIVE', isDemoData:false,
      trend:'MODERATE_DOWN', bias:'BEARISH', liquidityLevels:[], volatilityPercent:1.5,
      score:calculateMarketScore({changePercent:-1,relativeVolume:1,trend:'MODERATE_DOWN',hasRecentBullishOB:false,hasRecentBearishOB:true,hasBullishSweep:false,hasBearishSweep:false,hasBOS:true}),
      candles1D:[day('2026-03-01',102,102.5,101,101.5),day('2026-03-02',101.5,102,100,100.5),day('2026-03-03',100,102,99,101.8),day('2026-03-04',101.8,101.9,91,91.8,2000),day('2026-03-05',92,94,90,91),day('2026-03-06',93,100,92,93)],
      activeOrderBlocks:[{id:'ob-full',symbol:'FVGFULL',direction:'BEARISH_SUPPLY',timeframe:'1D',low:99,high:102,meanThreshold:100.5,formationTime:'2026-03-03',displacementPercent:-9.82,hasBreakOfStructure:true,retestCount:1,status:'MITIGATED',qualityScore:80,explanation:'Filled FVG bear OB',ruleVersion:'v1',fairValueGap:{low:94,high:99,size:5,status:'FILLED',fillPercent:100,isFilled:true,filledTime:'2026-03-06',gapThroughFilled:false}}]
    },
    {
      symbol:'FVGPROV', companyName:'Provisional FVG', sector:'Energy', lastPrice:109, change:1, changePercent:1, volume:1000,
      avgVolume20D:1000, relativeVolume:1, dataAvailable:true, analyticsAvailable:true, candlesAvailable:true, feedStatus:'LIVE', isDemoData:false,
      trend:'MODERATE_UP', bias:'BULLISH', liquidityLevels:[], volatilityPercent:1.5,
      score:calculateMarketScore({changePercent:1,relativeVolume:1,trend:'MODERATE_UP',hasRecentBullishOB:true,hasRecentBearishOB:false,hasBullishSweep:false,hasBearishSweep:false,hasBOS:true}),
      candles1D:[day('2026-03-01',100,101,99.5,100.5),day('2026-03-02',100.5,102,100,101.5),day('2026-03-03',102,103,100,100.2),day('2026-03-04',100.2,111,100.1,110.2,2000),day('2026-03-05',110,112,108,111),day('2026-03-06',110,111,105,109,1000,true)],
      activeOrderBlocks:[{id:'ob-prov',symbol:'FVGPROV',direction:'BULLISH_DEMAND',timeframe:'1D',low:100,high:103,meanThreshold:101.5,formationTime:'2026-03-03',displacementPercent:9.98,hasBreakOfStructure:true,retestCount:0,status:'FRESH',qualityScore:80,explanation:'Developing FVG bull OB',ruleVersion:'v1',fairValueGap:{low:103,high:108,size:5,status:'OPEN',fillPercent:0,isFilled:false,provisionalStatus:'PARTIAL',provisionalFillPercent:60}}]
    }
  ];
  const scoreStocks = [
    {symbol:'FULLBULL',companyName:'Full Bull',sector:'IT',lastPrice:1000,change:20,changePercent:2,volume:50000,avgVolume20D:1000,relativeVolume:1.5,volatilityPercent:2.1,trend:'STRONG_UP',bias:'BULLISH',dataAvailable:true,analyticsAvailable:true,candlesAvailable:true,feedStatus:'LIVE',isDemoData:false,candles1D:fvgStocks[0].candles1D,activeOrderBlocks:[],liquidityLevels:[],score:calculateMarketScore({changePercent:2,relativeVolume:1.5,trend:'STRONG_UP',hasRecentBullishOB:true,hasRecentBearishOB:false,hasBullishSweep:false,hasBearishSweep:false,hasBOS:true,hasHistoricalCandles:true})},
    {symbol:'FULLZERO',companyName:'Full Zero',sector:'IT',lastPrice:1000,change:0,changePercent:0,volume:0,avgVolume20D:1000,relativeVolume:0,volatilityPercent:1.1,trend:'SIDEWAYS',bias:'NEUTRAL',dataAvailable:true,analyticsAvailable:true,candlesAvailable:true,feedStatus:'LIVE',isDemoData:false,candles1D:fvgStocks[0].candles1D,activeOrderBlocks:[],liquidityLevels:[],score:calculateMarketScore({changePercent:0,relativeVolume:0,trend:'SIDEWAYS',hasRecentBullishOB:false,hasRecentBearishOB:false,hasBullishSweep:false,hasBearishSweep:false,hasBOS:false,hasHistoricalCandles:true})},
    {symbol:'PARTONE',companyName:'Partial One',sector:'Banks',lastPrice:1000,change:50,changePercent:5,volume:50000,avgVolume20D:0,relativeVolume:0,volatilityPercent:1.8,trend:'SIDEWAYS',bias:'BULLISH',dataAvailable:true,analyticsAvailable:true,candlesAvailable:true,feedStatus:'LIVE',isDemoData:false,candles1D:fvgStocks[0].candles1D,activeOrderBlocks:[],liquidityLevels:[],score:calculateMarketScore({changePercent:5,relativeVolume:null,trend:null,hasRecentBullishOB:false,hasRecentBearishOB:false,hasBullishSweep:false,hasBearishSweep:false,hasBOS:false,hasHistoricalCandles:true})},
    {symbol:'STALEONE',companyName:'Stale One',sector:'Energy',lastPrice:1200,change:12,changePercent:1,volume:50000,avgVolume20D:1000,relativeVolume:1.8,volatilityPercent:2.0,trend:'STRONG_UP',bias:'BULLISH',dataAvailable:true,analyticsAvailable:true,candlesAvailable:true,feedStatus:'STALE',isDemoData:false,candles1D:fvgStocks[0].candles1D,activeOrderBlocks:[],liquidityLevels:[],score:calculateMarketScore({changePercent:1,relativeVolume:1.8,trend:'STRONG_UP',hasRecentBullishOB:true,hasRecentBearishOB:false,hasBullishSweep:false,hasBearishSweep:false,hasBOS:true,hasHistoricalCandles:true})}
  ];
  function ChartFixture() {
    const stock = {symbol:'RELIANCE',companyName:'Fixture',isDemoData:false,lastPrice:179,
      change:1,changePercent:1,relativeVolume:1,candles1D:dailyBars,liquidityLevels:[]};
    return <StockChartWorkspace stocks={[stock]} selectedSymbol="RELIANCE" onSelectSymbol={()=>{}}
      marketSessionState="MARKET_OPEN" refreshIntervalSec={location.search === '?chart-auto' ? 5 : 0} preferences={{timeframe:'15M'}}
      onChartRateLimit={until=>window.testDeadline=until} />;
  }
  function FvgFixture() {
    const [sym, setSym] = useState('FVGPART');
    return <div className="p-4 space-y-6 bg-slate-950 text-slate-100">
      <div data-testid="fvg-chart">
        <StockChartWorkspace stocks={fvgStocks} selectedSymbol={sym} onSelectSymbol={setSym}
          marketSessionState="MARKET_CLOSED" refreshIntervalSec={0} preferences={{timeframe:'1D',showFVG:true,showOrderBlocks:true}} />
      </div>
      <div data-testid="fvg-ob-scanner">
        <OrderBlockScanner stocks={fvgStocks} onSelectStock={setSym} />
      </div>
    </div>;
  }
  function ScoresFixture() {
    const wl = [{id:'wl1',name:'Fixture WL',symbols:scoreStocks.map(s=>s.symbol),createdAt:'2026-03-10',isDefault:true}];
    const sectors = deriveSectorsFromStocks(scoreStocks);
    return <div className="p-4 space-y-8 min-h-screen bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100">
      <section data-testid="scanner"><MarketScanner stocks={scoreStocks} watchlists={wl} onSelectStock={()=>{}} onAddToWatchlist={()=>{}} /></section>
      <section data-testid="overview"><OverviewDashboard indices={[]} stocks={scoreStocks} sectors={sectors} watchlists={wl} recentTrades={[]} dataSource="LIVE_UPSTOX" onSelectStock={()=>{}} onNavigate={()=>{}} onOpenImporter={()=>{}} /></section>
      <section data-testid="watchlists"><WatchlistManager watchlists={wl} stocks={scoreStocks} onSelectStock={()=>{}} onCreateWatchlist={()=>{}} onDeleteWatchlist={()=>{}} onRemoveSymbol={()=>{}} onAddSymbol={()=>{}} /></section>
      <section data-testid="xray"><MarketXRay sectors={sectors} stocks={scoreStocks} onSelectStock={()=>{}} /></section>
      <section data-testid="liquidity"><LiquidityBoard stocks={scoreStocks} onSelectStock={()=>{}} /></section>
    </div>;
  }
  function Panel() {
    const [active, setActive] = useState(() => loadIsolatedDiagnosticMode());
    return <div className="p-4 min-h-screen bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100"><SettingsDataSources dataSource="LIVE_UPSTOX"
      isDiagnosticMode={active} onToggleDiagnosticMode={next => {
        saveIsolatedDiagnosticMode(next); setActive(next);
      }} onOpenImporter={()=>{}} onResetData={()=>{}} /></div>;
  }
  if (location.search === '?fvg') createRoot(document.getElementById('root')).render(<FvgFixture/>);
  else if (location.search === '?scores') createRoot(document.getElementById('root')).render(<ScoresFixture/>);
  else createRoot(document.getElementById('root')).render(location.search.startsWith('?chart') ? <ChartFixture/> : location.search ? <App/> : <Panel/>);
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
          if ((u.searchParams.get('symbol') || '').startsWith('FVG')) {
            return route.fulfill({json:{data:[],meta:{marketSessionState:'MARKET_CLOSED',serverFetchedAtMs:await page.evaluate(()=>Date.now()),isDevelopingLastCandle:false}}});
          }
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
        // Extended Phase 11 release-readiness checks: light-mode diagnostics + chart freshness readability
        await page.goto(origin+'/fixture');
        await page.evaluate(()=>document.documentElement.classList.remove('dark'));
        await daily.waitFor();
        await button('Enable Diagnostic Mode').click();
        await button('Exit Diagnostic Mode').waitFor();
        await shot('light-diagnostics');

        chartStep='opening';
        await page.clock.setSystemTime(new Date('2026-03-10T09:29:55+05:30'));
        await page.goto(origin+'/fixture?chart');
        await page.evaluate(()=>document.documentElement.classList.remove('dark'));
        await waitChart('15M');
        await page.getByText('DEVELOPING BAR',{exact:true}).waitFor();
        assert.equal(await page.getByText('LAST KNOWN BAR',{exact:true}).count(),0);
        assert.equal(await page.getByText('STALE DATA WARNING',{exact:true}).count(),0);
        chartStep='waiting';
        await page.clock.setSystemTime(new Date('2026-03-10T09:30:05+05:30'));
        await button('Refresh').click();
        await page.getByText('AWAITING 09:30 IST BAR',{exact:true}).waitFor();
        assert.equal(await page.getByText('CONFIRMED CLOSE',{exact:true}).count(),0);
        await shot('light-chart-awaiting');

        // FVG OPEN/PARTIAL/FILLED/PROV semantics and chart vs OB scanner consistency
        await page.goto(origin+'/fixture?fvg');
        const fvgChart = page.locator('[data-testid="fvg-chart"]');
        const obScanner = page.locator('[data-testid="fvg-ob-scanner"]');
        const fvgRow = sym => obScanner.locator('tbody tr', { hasText: sym });
        await fvgChart.getByText('FVG 50% filled',{exact:true}).waitFor();
        await fvgRow('FVGOPEN').getByText('FVG Open',{exact:true}).waitFor();
        assert.equal(await fvgRow('FVGOPEN').getByText(/PROV/).count(), 0);
        await fvgRow('FVGPART').getByText('FVG 50% filled',{exact:true}).waitFor();
        assert.equal(await fvgRow('FVGPART').getByText(/PROV/).count(), 0);
        await fvgRow('FVGFULL').getByText('FVG Filled',{exact:true}).waitFor();
        assert.equal(await fvgRow('FVGFULL').getByText(/PROV/).count(), 0);
        await fvgRow('FVGPROV').getByText('FVG Open',{exact:true}).waitFor();
        await fvgRow('FVGPROV').getByText('(PROV 60%)',{exact:true}).waitFor();
        assert.equal(await obScanner.locator('tbody tr').getByText('FVG Open',{exact:true}).count(), 2);
        await shot('fvg-consistency');
        await fvgRow('FVGPROV').getByRole('button',{name:'Chart',exact:true}).click();
        await fvgChart.getByText('FVG Open (PROV 60%)',{exact:true}).waitFor();
        await fvgRow('FVGFULL').getByRole('button',{name:'Chart',exact:true}).click();
        await fvgChart.getByText('FVG Filled',{exact:true}).waitFor();
        await fvgRow('FVGOPEN').getByRole('button',{name:'Chart',exact:true}).click();
        await fvgChart.getByText('FVG Open',{exact:true}).waitFor();
        await fvgRow('FVGPROV').getByText('FVGPROV',{exact:true}).click();
        await obScanner.getByText('OPEN (0% filled)',{exact:true}).waitFor();
        await obScanner.getByText('PARTIAL (60% — awaiting close)',{exact:true}).waitFor();
        await obScanner.getByRole('button',{name:'Close',exact:true}).click();

        // Score completeness, genuine 0, partial/stale exclusions, CSV export, dark & light screenshots
        await page.goto(origin+'/fixture?scores');
        await page.evaluate(()=>document.documentElement.classList.add('dark'));
        await page.evaluate(()=>{
          window.capturedCsv = null;
          const orig = URL.createObjectURL.bind(URL);
          URL.createObjectURL = blob => {
            if (blob && typeof blob.text === 'function') blob.text().then(t => { window.capturedCsv = t; });
            return orig(blob);
          };
        });
        const scanner = page.locator('[data-testid="scanner"]');
        const scannerRow = sym => scanner.locator('tbody tr', { hasText: sym });
        await scannerRow('PARTONE').getByText('PARTIAL',{exact:true}).waitFor();
        assert.equal(await scannerRow('PARTONE').locator('td').nth(6).textContent(), 'N/A');
        await scannerRow('FULLZERO').getByText('0x',{exact:true}).waitFor();
        await scannerRow('STALEONE').getByRole('button',{name:'STALEONE',exact:true}).click();
        await scanner.getByText(/Stale quote — excluded from live analytics/i).first().waitFor();
        await scanner.getByRole('button',{name:'Close drawer',exact:true}).click();
        await scanner.getByRole('button',{name:'Export CSV',exact:true}).click();
        await page.waitForFunction(()=>typeof window.capturedCsv === 'string' && window.capturedCsv.includes('STALEONE'));
        const csv = await page.evaluate(()=>window.capturedCsv);
        const csvLines = csv.split('\n');
        assert(csvLines.includes('FULLBULL,Full Bull,IT,1000,2,50000,1.5,STRONG_UP,BULLISH,COMPLETE,100,68,2.1'), csv);
        assert(csvLines.includes('FULLZERO,Full Zero,IT,1000,0,0,0,SIDEWAYS,NEUTRAL,COMPLETE,100,0,1.1'), csv);
        assert(csvLines.includes('PARTONE,Partial One,Banks,1000,5,50000,N/A,SIDEWAYS,PARTIAL,PARTIAL,60,25,1.8'), csv);
        assert(csvLines.includes('STALEONE,Stale One,Energy,N/A,N/A,N/A,N/A,N/A,N/A,UNAVAILABLE,0,N/A,N/A'), csv);
        const topBullCard = page.locator('[data-testid="overview"] h2', { hasText: 'Top Bullish Candidates' }).locator('..').locator('..');
        assert.equal(await topBullCard.getByText('FULLBULL',{exact:true}).count(), 1);
        assert.equal(await topBullCard.getByText('FULLZERO',{exact:true}).count(), 0);
        assert.equal(await topBullCard.getByText('STALEONE',{exact:true}).count(), 0);
        assert.equal(await topBullCard.getByText('PARTONE',{exact:true}).count(), 0);
        const watchlists = page.locator('[data-testid="watchlists"]');
        assert.equal(await watchlists.locator('tbody tr', { hasText: 'STALEONE' }).getByText('BULLISH',{exact:true}).count(), 0);
        assert.equal(await watchlists.locator('tbody tr', { hasText: 'PARTONE' }).getByText('PARTIAL',{exact:true}).count(), 1);
        assert.equal(await watchlists.getByText('PARTIAL',{exact:true}).count(), 1);
        const xray = page.locator('[data-testid="xray"]');
        assert.equal(await xray.locator('tbody tr', { hasText: 'PARTONE' }).getByText('PARTIAL',{exact:true}).count(), 1);
        assert.equal(await xray.getByText('PARTIAL',{exact:true}).count(), 1);
        const liquidity = page.locator('[data-testid="liquidity"]');
        assert.equal(await liquidity.locator('tbody tr', { hasText: 'PARTONE' }).getByText('PARTIAL 60%',{exact:true}).count(), 1);
        assert.equal(await liquidity.locator('tbody tr', { hasText: 'STALEONE' }).getByText('BULLISH',{exact:true}).count(), 0);
        assert.equal(await liquidity.locator('tbody tr', { hasText: 'STALEONE' }).getByText(/PARTIAL/).count(), 0);
        await shot('scores-dark');
        await page.evaluate(()=>document.documentElement.classList.remove('dark'));
        await shot('scores-light');

        console.log(label+' preserved 80 bars and recalculated both SMAs on session-only refresh');
        console.log(label+' passed chart switches, SMA values, 09:30 rollover and retained bars under 429');
        console.log(label+' passed FVG consistency, score completeness/stale exclusions, CSV export and light-mode readability');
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
