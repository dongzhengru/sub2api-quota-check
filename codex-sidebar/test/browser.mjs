// Real Chromium render test in a separate, disposable profile. No user tabs.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, access, mkdir } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { CDP, listTargets } from '../lib/cdp.mjs';
import { createServer } from 'node:http';

const candidates = process.env.QUOTA_TEST_CHROME ? [process.env.QUOTA_TEST_CHROME] : process.platform === 'win32' ? [
  path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Google/Chrome/Application/chrome.exe'),
  path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft/Edge/Application/msedge.exe'),
] : ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium'];
let executable;
for (const candidate of candidates) { try { await access(candidate); executable = candidate; break; } catch {} }
assert.ok(executable, 'Install Chrome/Edge or set QUOTA_TEST_CHROME to its executable');
const artifacts = process.env.QUOTA_TEST_ARTIFACT_DIR ? pathToFileURL(path.resolve(process.env.QUOTA_TEST_ARTIFACT_DIR)+path.sep) : new URL('../.state/browser-tests/', import.meta.url);
await mkdir(artifacts, { recursive: true });
const profile = await mkdtemp(path.join(tmpdir(), 'codex-quota-browser-'));
// Give the isolated page an origin so collapse persistence uses real storage.
let dashboardUsage;
let dashboardStatus = 200;
let dashboardRankingQuery;
const isoDay = d => d.toISOString().slice(0,10);
const activityEnd = new Date(), activityStart = new Date(activityEnd.getTime() - 364*86400000);
const activityRow = (date,total,actual_cost,cost=actual_cost) => ({date,requests:10,input_tokens:100,output_tokens:50,cache_creation_tokens:0,cache_read_tokens:1000,total_tokens:total,cost,actual_cost});
const dashboardActivity = { start_date:isoDay(activityStart), end_date:isoDay(activityEnd), timezone:'Asia/Shanghai', user:null,
  users:[{email:'dzr@sub2api.com',username:'董政儒'},{email:'zzy@sub2api.com',username:''}],
  trend:[activityRow(isoDay(activityEnd),2_709_750_000,69.71516184,46.47677456),activityRow(isoDay(new Date(activityEnd.getTime()-86400000)),1000000,0.4),activityRow(isoDay(new Date(activityEnd.getTime()-2*86400000)),100000,0.05),activityRow(isoDay(new Date(activityEnd.getTime()-3*86400000)),10000,0.001)] };
const dashboardHtml = await readFile(new URL('../../static/index.html', import.meta.url),'utf8');
let httpDelay = 0;
const server = createServer((request, response) => {
  const send = () => {
  if(request.url.startsWith('/api/')) {
    if (request.url.startsWith('/api/usage')) response.statusCode = dashboardStatus;
    response.setHeader('Content-Type','application/json');
    if (request.url.startsWith('/api/usage')) response.end(JSON.stringify(dashboardUsage));
    else if (request.url.startsWith('/api/config')) response.end(JSON.stringify({timezone:'Asia/Shanghai'}));
    else if (request.url.startsWith('/api/token-activity')) response.end(JSON.stringify({...dashboardActivity,user:new URL(request.url,'http://localhost').searchParams.get('user')||null}));
    else if (request.url.startsWith('/api/user-breakdown')) {
      dashboardRankingQuery = new URL(request.url,'http://localhost').searchParams;
      const start_date = dashboardRankingQuery.get('start_date'), end_date = dashboardRankingQuery.get('end_date');
      if (!start_date || !end_date) response.statusCode = 422;
      response.end(JSON.stringify({start_date,end_date,timezone:'Asia/Shanghai',users:[],page:1,page_size:20,has_more:false}));
    } else {
      response.statusCode = 404;
      response.end('{}');
    }
  } else { response.setHeader('Content-Type', 'text/html; charset=utf-8'); response.end(request.url==='/dashboard' ? dashboardHtml : '<!doctype html><html><body></body></html>'); }
  };
  if (httpDelay && request.url.startsWith('/api/')) setTimeout(send, httpDelay); else send();
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const pageUrl = `http://127.0.0.1:${server.address().port}/`;
const chrome = spawn(executable, ['--headless=new', '--no-first-run', '--no-default-browser-check', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', `--user-data-dir=${profile}`, pageUrl], { stdio: 'ignore', windowsHide: true });
let cdp;
try {
  let port;
  for (let i = 0; i < 60; i++) {
    try { port = Number((await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]); break; }
    catch { await new Promise(r => setTimeout(r, 250)); }
  }
  assert.ok(port, 'Chromium CDP did not start');
  const target = (await listTargets(port)).find(t => t.type === 'page');
  cdp = await CDP.connect(target.webSocketDebuggerUrl, { port });
  let ready = false;
  for (let i = 0; i < 60 && !ready; i++) {
    try { ready = await cdp.evaluate(`location.href === ${JSON.stringify(pageUrl)} && document.readyState === 'complete'`); } catch {}
    if (!ready) await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.ok(ready, 'Isolated page finished navigating before installing the widget');
  await cdp.call('Emulation.setDeviceMetricsOverride', { width: 960, height: 760, deviceScaleFactor: 1, mobile: false });
  await cdp.evaluate(`document.body.innerHTML = '<style>body{margin:0;background:#fff;color:#252525;font:13px -apple-system,BlinkMacSystemFont,sans-serif;display:flex}#app-shell-sidebar{width:260px;height:760px;background:#f7f7f5;display:flex;flex-direction:column;border-right:1px solid #e8e8e5}[data-sidebar-navigation-root]{display:flex;flex-direction:column;flex:1;min-height:0}.chats{flex:1;overflow:auto;padding:16px}.app{padding:48px;flex:1}p{line-height:1.7;color:#888}</style><div id="app-shell-sidebar"><header style="padding:24px 20px 12px;font-size:16px;font-weight:600">Codex</header><div data-sidebar-navigation-root><div class="chats">＋ 新建聊天<p>项目<br>sub2api 额度查询<br><br>最近聊天<br>开发额度侧栏组件</p></div></div><footer style="padding:16px 20px;color:#888">设置</footer></div><main class="app"><h2>额度侧栏</h2><p>本机 CDP 注入<br>独立测试页面，非实际客户端截图</p></main>'`);
  const widget = await readFile(new URL('../lib/widget.js', import.meta.url), 'utf8');
  await cdp.evaluate(`window.__quotaSetInterval = window.setInterval; window.setInterval = (fn, ms) => { window.__quotaTick = fn; return window.__quotaSetInterval(fn, ms); }`);
  const now = Date.now();
  const nextReset = new Date(now + 3 * 86400_000).setUTCHours(20,44,35,0);
  const shanghaiDay = ts => isoDay(new Date(ts + 8 * 3600_000));
  const resetStartDay = shanghaiDay(nextReset - 7 * 86400_000);
  const snapshot = { data: {
    credits: { balance: 12.3456, unlimited: false },
    five_hour: { used_percent: 30, remaining_percent: 70, resets_at: new Date(now + 7200_000).toISOString() },
    seven_day: { used_percent: 32, remaining_percent: 68, resets_at: new Date(nextReset).toISOString() },
    reset_credits: {available_count:1,error:null,credits:[
      {label:'<img src=x onerror=alert(1)>',resets_left:2,expires_at:new Date(now+12*3600000).toISOString()},
      {label:'expired',resets_left:1,expires_at:new Date(now-3600000).toISOString()},
      {label:'unknown',resets_left:1,expires_at:null},
    ]},
    fetched_at: new Date(now).toISOString(),
  }, receivedAt: now, error: null, loading: false };
  const inject = (data, options = {}) => cdp.evaluate(`(${widget})(${JSON.stringify(data)}, ${JSON.stringify(options)})`);
  // The previous widget used version 7. Updating must replace the live copy
  // so the new reset-card and credit summary actually appears after a reload.
  await cdp.evaluate(`window.__zhengruQuotaSidebarV1 = {version:7,update(){},status(){return {mounted:false}},dispose(){window.__oldQuotaDisposed=true;delete window.__zhengruQuotaSidebarV1;}}`);
  assert.equal((await inject(snapshot)).mounted, true);
  assert.equal(await cdp.evaluate(`window.__oldQuotaDisposed`), true, 'Updating replaces the older widget so reset cards can render');
  assert.equal((await inject(snapshot)).mounted, true);
  assert.equal(await cdp.evaluate(`document.querySelectorAll('#zhengru-quota-sidebar').length`), 1);
  assert.equal(await cdp.evaluate(`document.querySelector('#zhengru-quota-sidebar').shadowRoot.querySelector('[data-window="five_hour"] b').textContent`), '70%');
  const creditUI = `document.getElementById('zhengru-quota-sidebar').shadowRoot`;
  assert.equal(await cdp.evaluate(`${creditUI}.getElementById('reset-card-count').textContent`), '1');
  assert.match(await cdp.evaluate(`${creditUI}.getElementById('reset-card-expiry').textContent`), /^\d{2}\/\d{2} \d{2}:\d{2}:\d{2}$/);
  assert.equal((await cdp.evaluate(`${creditUI}.getElementById('reset-card-expiry').title`)).split('\n').length, 3);
  assert.equal(await cdp.evaluate(`${creditUI}.getElementById('credit-balance').textContent`), '12.346');
  const shortWindow = `${creditUI}.querySelector('[data-window="five_hour"]')`;
  await inject({ ...snapshot, data: { ...snapshot.data, five_hour: null } });
  assert.equal(await cdp.evaluate(`${shortWindow}.querySelector('b').textContent`), '—');
  assert.equal(await cdp.evaluate(`${shortWindow}.hidden`), true);
  assert.equal(await cdp.evaluate(`${shortWindow}.querySelector('time').textContent`), '');
  assert.equal(await cdp.evaluate(`${creditUI}.querySelector('[data-gauge="five_hour"]').style.strokeDashoffset`), '100');
  assert.equal(await cdp.evaluate(`${creditUI}.querySelector('[data-window="seven_day"] b').textContent`), '68%');
  await inject(snapshot);
  assert.equal(await cdp.evaluate(`${shortWindow}.hidden`), false);
  assert.equal(await cdp.evaluate(`${creditUI}.querySelector('.summary img')`), null);
  await inject({...snapshot,data:{...snapshot.data,credits:{balance:null,unlimited:false}}});
  assert.equal(await cdp.evaluate(`${creditUI}.getElementById('credit-balance').textContent`), '—');
  await inject({...snapshot,data:{...snapshot.data,credits:{balance:null,unlimited:true}}});
  assert.equal(await cdp.evaluate(`${creditUI}.getElementById('credit-balance').textContent`), '无限');
  await inject({...snapshot,data:{...snapshot.data,reset_credits:{available_count:null,credits:[],error:'重置卡无权限'}}});
  assert.equal(await cdp.evaluate(`${creditUI}.getElementById('reset-card-count').textContent`), '—');
  assert.equal(await cdp.evaluate(`${creditUI}.querySelector('[data-window="five_hour"] b').textContent`), '70%');
  // Pro 账号上游没有 5 小时窗口：折叠态 gauge 换成整圆，展开态隐藏 5 小时行。
  await inject({ ...snapshot, data: { ...snapshot.data, five_hour: null } });
  assert.equal(await cdp.evaluate(`${creditUI}.querySelector('[data-window="five_hour"]').hidden`), true, 'Pro hides the absent 5-hour row');
  assert.equal(await cdp.evaluate(`${creditUI}.querySelector('[data-window="seven_day"]').hidden`), false, 'Pro keeps the seven-day row');
  assert.equal(await cdp.evaluate(`${creditUI}.querySelector('.card').classList.contains('single-window')`), true, 'Single-window class marks the Pro layout');
  assert.equal(await cdp.evaluate(`getComputedStyle(${creditUI}.querySelector('.gauge .ring')).display`), 'block', 'Pro gauge collapses to a full ring');
  assert.equal(await cdp.evaluate(`getComputedStyle(${creditUI}.querySelector('.gauge .arcs')).display`), 'none', 'Arc pair disappears without a 5-hour window');
  assert.equal(await cdp.evaluate(`${creditUI}.querySelector('.gauge .ring .gfill').style.strokeDashoffset`), '32', 'Ring follows the seven-day remaining quota');
  await inject(snapshot);
  assert.equal(await cdp.evaluate(`${creditUI}.querySelector('.card').classList.contains('single-window')`), false, 'Two-window accounts leave the single-window layout');
  assert.equal(await cdp.evaluate(`${creditUI}.querySelector('[data-window="five_hour"]').hidden`), false, 'The 5-hour row returns for accounts that have it');
  // Usage stays hidden and makes no request until explicitly opened.
  const ui = `document.getElementById('zhengru-quota-sidebar').shadowRoot`;
  const waitUntil = async (expr, tries = 40) => { for (let i = 0; i < tries; i++) { if (await cdp.evaluate(expr)) return true; await new Promise(r => setTimeout(r, 50)); } return false; };
  assert.equal(await cdp.evaluate(`${ui}.querySelector('.toggle')?.getAttribute('aria-expanded')`), 'true', 'Quota starts expanded');
  const expandedHeight = await cdp.evaluate(`document.getElementById('zhengru-quota-sidebar').getBoundingClientRect().height`);
  await cdp.evaluate(`${ui}.querySelector('.toggle').click()`);
  assert.equal(await cdp.evaluate(`${ui}.querySelector('#quota-details').hidden`), false, 'Collapse animates instead of hiding instantly');
  assert.match(await cdp.evaluate(`getComputedStyle(${ui}.querySelector('#quota-details')).transitionProperty`), /height/, 'Collapse runs a height transition');
  assert.ok(await waitUntil(`${ui}.querySelector('#quota-details').hidden`), 'Collapse settles hidden');
  assert.equal(await cdp.evaluate(`${ui}.querySelector('.toggle').getAttribute('aria-expanded')`), 'false');
  assert.ok(await cdp.evaluate(`document.getElementById('zhengru-quota-sidebar').getBoundingClientRect().height < ${expandedHeight} / 2`), 'Collapsed card leaves a compact header');
  await inject({ ...snapshot, data: { ...snapshot.data, five_hour: { ...snapshot.data.five_hour, remaining_percent: 69 } } });
  assert.equal(await cdp.evaluate(`${ui}.querySelector('#quota-details').hidden`), true, 'Polling does not reopen the card');
  assert.equal(await cdp.evaluate(`${ui}.querySelector('[data-window="five_hour"] b').textContent`), '69%', 'Collapsed quota still updates');
  await inject({ ...snapshot, receivedAt: now - 1000, data: { ...snapshot.data, five_hour: { ...snapshot.data.five_hour, remaining_percent: 50 } } });
  assert.equal(await cdp.evaluate(`${ui}.querySelector('[data-window="five_hour"] b').textContent`), '69%', 'A stale push never regresses newer data');
  await cdp.evaluate(`window.__zhengruQuotaSidebarV1.dispose()`);
  await inject(snapshot);
  assert.equal(await cdp.evaluate(`${ui}.querySelector('#quota-details').hidden`), true, 'Reinstall remembers collapse');
  // Pro 折叠态：整圆 gauge 取代双弧，标题只报 7 天余额。
  await inject({ ...snapshot, data: { ...snapshot.data, five_hour: null } });
  assert.equal(await cdp.evaluate(`${ui}.querySelector('.toggle').title`), '点击展开额度详情 · 7d 剩 68%', 'Collapsed title reports only the seven-day window');
  const proCollapsedShot = await cdp.call('Page.captureScreenshot', { format: 'png' });
  await writeFile(new URL('preview-collapsed-pro.png', artifacts), Buffer.from(proCollapsedShot.data, 'base64'));
  await inject(snapshot);
  await cdp.call('Page.enable');
  const collapsedShot = await cdp.call('Page.captureScreenshot', { format: 'png' });
  await writeFile(new URL('preview-collapsed.png', artifacts), Buffer.from(collapsedShot.data, 'base64'));
  await cdp.evaluate(`${ui}.querySelector('.toggle').focus()`);
  await cdp.call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', text: '\r', windowsVirtualKeyCode: 13 });
  await cdp.call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  assert.equal(await cdp.evaluate(`${ui}.querySelector('#quota-details').hidden`), false, 'Enter expands the card');
  await cdp.call('Input.dispatchKeyEvent', { type: 'keyDown', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 });
  await cdp.call('Input.dispatchKeyEvent', { type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 });
  assert.ok(await waitUntil(`${ui}.querySelector('#quota-details').hidden`), 'Space collapses the card');
  await cdp.evaluate(`${ui}.querySelector('.toggle').click()`);
  await cdp.evaluate(`${ui}.querySelector('.refresh').click()`);
  assert.equal(await cdp.evaluate(`${ui}.querySelector('#quota-details').hidden`), false, 'Refresh does not toggle collapse');
  assert.equal(await cdp.evaluate(`window.__zhengruQuotaSidebarV1.takeRefreshRequest()`), 1);
  await cdp.evaluate(`window.__zhengruQuotaDispatch = payload => { (window.__quotaDispatches ||= []).push(JSON.parse(payload)); }`);
  await inject(snapshot);
  assert.equal(await cdp.evaluate(`${ui}.querySelector('dialog').open`), false);
  assert.equal(await cdp.evaluate(`window.__zhengruQuotaSidebarV1.takeUsageRequest()`), null);
  await cdp.evaluate(`${ui}.querySelector('.usage-link').click()`);
  assert.equal(await cdp.evaluate(`${ui}.querySelector('dialog').open`), true);
  assert.ok(await cdp.evaluate(`${ui}.querySelector('dialog').getAnimations().some(a => a.animationName === 'dlg-in')`), 'Dialog opens with an entrance animation');
  assert.equal(await cdp.evaluate(`${ui}.querySelectorAll('.hm-grid .hm-cell.skel').length`),371,'Activity shows a skeleton while loading');
  assert.equal(await cdp.evaluate(`${ui}.querySelector('.hm-grid').getAttribute('aria-busy')`),'true');
  assert.equal(await cdp.evaluate(`${ui}.querySelectorAll('tbody .skel-row').length`),6,'Ranking shows skeleton rows while loading');
  await cdp.call('Page.enable');
  const loadingShot=await cdp.call('Page.captureScreenshot',{format:'png'});
  await writeFile(new URL('preview-loading.png',artifacts),Buffer.from(loadingShot.data,'base64'));
  let query = await cdp.evaluate(`window.__zhengruQuotaSidebarV1.takeUsageRequest()`);
  assert.equal(query.start_date,query.end_date);assert.equal(query.page,1);
  assert.equal(await cdp.evaluate(`window.__quotaDispatches.filter(m => m.kind === 'usage').at(-1).id`), query.id, 'Usage query dispatches immediately through the binding');
  const usageResult = { id:query.id, data:{...query,timezone:'Asia/Shanghai',has_more:true,users:[{user_id:1,email:'<img src=x onerror=alert(1)>',requests:225,input_tokens:1254036,output_tokens:106773,cache_tokens:16050688,total_tokens:17411497,cost:46.47677456,actual_cost:69.71516184}]} };
  await cdp.evaluate(`window.__zhengruQuotaSidebarV1.receiveUsage(${JSON.stringify(usageResult)})`);
  assert.match(await cdp.evaluate(`${ui}.querySelector('tbody').textContent`), /17.41 M/);
  assert.match(await cdp.evaluate(`${ui}.querySelector('tbody').textContent`), /\$69\.715/);
  assert.match(await cdp.evaluate(`${ui}.querySelector('tbody').textContent`), /92\.8%/);
  assert.equal(await cdp.evaluate(`${ui}.querySelector('tbody img') === null`),true);
  assert.equal(await cdp.evaluate(`${ui}.querySelector('tbody .skel-row')===null`),true,'Skeleton rows replaced by results');
  assert.equal(await cdp.evaluate(`${ui}.querySelector('.rank-status').hidden`),true,'Ranking summary sentence removed');
  // Token Activity: 365-day heatmap with user filter and Tokens/Cost toggle.
  let activityQuery = await cdp.evaluate(`window.__zhengruQuotaSidebarV1.takeActivityRequest()`);
  assert.equal(activityQuery.user,null);
  assert.equal(await cdp.evaluate(`window.__quotaDispatches.filter(m => m.kind === 'activity').at(-1).id`), activityQuery.id, 'Activity query dispatches immediately through the binding');
  const activityResult = {id:activityQuery.id,data:{...dashboardActivity,users:[{email:'dzr@sub2api.com',username:'<img src=x onerror=alert(1)>'},{email:'zzy@sub2api.com',username:''}]}};
  await cdp.evaluate(`window.__zhengruQuotaSidebarV1.receiveActivity(${JSON.stringify(activityResult)})`);
  await new Promise(r => setTimeout(r, 80));
  assert.match(await cdp.evaluate(`${ui}.querySelector('dialog').style.transition`), /height/, 'Dialog glides between content heights');
  assert.ok(await waitUntil(`${ui}.querySelector('dialog').style.height === ''`), 'Dialog returns to auto height after the glide');
  assert.equal(await cdp.evaluate(`${ui}.querySelector('.activity-status').hidden`),true,'Activity range sentence removed');
  const cellCount = await cdp.evaluate(`${ui}.querySelectorAll('.hm-grid .hm-cell').length`);
  assert.ok(cellCount>=365 && cellCount<=371 && cellCount%7===0, `Heatmap cell count: ${cellCount}`);
  assert.equal(await cdp.evaluate(`${ui}.querySelector('.hm-cell[data-level="4"]')!==null`),true);
  assert.equal(await cdp.evaluate(`${ui}.querySelectorAll('.hm-months span').length>=12`),true);
  assert.match(await cdp.evaluate(`${ui}.querySelector('.hm-summary').textContent`),/Token 2\.71 B .*活跃 4 天/);
  assert.equal(await cdp.evaluate(`${ui}.querySelector('.activity img')===null`),true);
  await cdp.evaluate(`${ui}.querySelector('[data-metric="cost"]').click()`);
  assert.equal(await cdp.evaluate(`window.__zhengruQuotaSidebarV1.takeActivityRequest()`),null,'Metric toggle re-renders without refetching');
  assert.match(await cdp.evaluate(`${ui}.querySelector('.hm-summary').textContent`),/\$70\.166/);
  await cdp.evaluate(`${ui}.querySelector('.hm-cell[data-level="4"]').dispatchEvent(new PointerEvent('pointerover',{bubbles:true}))`);
  assert.equal(await cdp.evaluate(`${ui}.querySelector('.hm-tip').hidden`),false);
  assert.match(await cdp.evaluate(`${ui}.querySelector('.hm-tip').textContent`),/Token 2\.71 B/);
  assert.match(await cdp.evaluate(`${ui}.querySelector('.hm-tip').textContent`),/点击定位当日排行/);
  await cdp.evaluate(`${ui}.querySelector('.hm-cell[data-level="4"]').dispatchEvent(new PointerEvent('pointerout',{bubbles:true}))`);
  assert.equal(await cdp.evaluate(`${ui}.querySelector('.hm-tip').hidden`),true);
  const topRowTipVisible = await cdp.evaluate(`(() => {
    const dialog = ${ui}.querySelector('dialog'), tip = ${ui}.querySelector('.hm-tip');
    const cell = [...${ui}.querySelectorAll('.hm-cell[data-date]')].sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top)[0];
    cell.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
    const box = tip.getBoundingClientRect(), edge = dialog.getBoundingClientRect();
    const inside = box.top >= edge.top - 0.5 && box.bottom <= edge.bottom + 0.5;
    cell.dispatchEvent(new PointerEvent('pointerout', { bubbles: true }));
    return { inside, text: tip.textContent };
  })()`);
  assert.ok(topRowTipVisible.inside, 'Tooltip for the top heatmap row stays inside the scrollable dialog');
  assert.match(topRowTipVisible.text, /^\d{4}-\d{2}-\d{2} · 周/, 'Tooltip header line is not clipped away');
  assert.ok(await waitUntil(`${ui}.querySelector('dialog').style.height === ''`), 'Dialog settled before the day click');
  const heldBefore = await cdp.evaluate(`${ui}.querySelector('dialog').getBoundingClientRect().height`);
  const dayCell = await cdp.evaluate(`${ui}.querySelector('.hm-cell[data-level="4"]').dataset.date`);
  await cdp.evaluate(`${ui}.querySelector('.hm-cell[data-level="4"]').click()`);
  await new Promise(r => setTimeout(r, 120));
  assert.equal(await cdp.evaluate(`${ui}.querySelector('dialog').getBoundingClientRect().height`), heldBefore, 'Loading holds the dialog height instead of stretching to the skeleton');
  assert.ok(await cdp.evaluate(`(() => { const d = ${ui}.querySelector('dialog'), p = ${ui}.querySelector('.usage-pages'); return p.getBoundingClientRect().bottom <= d.getBoundingClientRect().bottom + 1; })()`), 'Held dialog keeps pagination visible while the skeleton scrolls inside');
  assert.equal(await cdp.evaluate(`${ui}.querySelector('.usage-start').value`), dayCell, 'Heatmap click pins the ranking start date');
  assert.equal(await cdp.evaluate(`${ui}.querySelector('.usage-end').value`), dayCell, 'Heatmap click pins the ranking end date');
  assert.equal(await cdp.evaluate(`${ui}.querySelector('.hm-cell.selected')?.dataset.date`), dayCell, 'Clicked day stays highlighted');
  const dayQuery = await cdp.evaluate(`window.__zhengruQuotaSidebarV1.takeUsageRequest()`);
  assert.equal(dayQuery.start_date, dayCell); assert.equal(dayQuery.end_date, dayCell); assert.equal(dayQuery.page, 1);
  assert.equal(await cdp.evaluate(`window.__quotaDispatches.filter(m => m.kind === 'usage').at(-1).id`), dayQuery.id, 'Day click dispatches the ranking query immediately');
  await cdp.evaluate(`window.__zhengruQuotaSidebarV1.receiveUsage(${JSON.stringify({...usageResult,id:dayQuery.id,data:{...usageResult.data,...dayQuery}})})`);
  assert.ok(await waitUntil(`${ui}.querySelector('dialog').style.height === ''`), 'Dialog releases the hold once results land');
  await cdp.evaluate(`${ui}.querySelector('.activity-user').value='dzr@sub2api.com';${ui}.querySelector('.activity-user').dispatchEvent(new Event('change'))`);
  activityQuery = await cdp.evaluate(`window.__zhengruQuotaSidebarV1.takeActivityRequest()`);
  assert.equal(activityQuery.user,'dzr@sub2api.com');
  await cdp.evaluate(`window.__zhengruQuotaSidebarV1.receiveActivity(${JSON.stringify(activityResult)})`);
  assert.match(await cdp.evaluate(`${ui}.querySelector('.activity-status').textContent`),/正在加载/,'Late activity results do not overwrite the newest filter');
  await cdp.evaluate(`window.__zhengruQuotaSidebarV1.receiveActivity(${JSON.stringify({id:activityQuery.id,error:'模拟活动查询失败'})})`);
  assert.equal(await cdp.evaluate(`${ui}.querySelector('.activity-error').textContent`),'模拟活动查询失败');
  assert.equal(await cdp.evaluate(`${ui}.querySelector('.hm-grid').children.length`),0,'Activity error clears the skeleton');
  assert.equal(await cdp.evaluate(`${ui}.querySelector('.activity-status').hidden`),false,'Activity error keeps visible feedback');
  await cdp.evaluate(`window.__zhengruQuotaSidebarV1.receiveActivity(${JSON.stringify({...activityResult,id:activityQuery.id,data:{...activityResult.data,user:'dzr@sub2api.com'}})})`);
  assert.equal(await cdp.evaluate(`${ui}.querySelector('.activity-error').hidden`),true);
  await cdp.evaluate(`${ui}.querySelector('[data-metric="tokens"]').click()`);
  await cdp.evaluate(`${ui}.querySelector('.usage-next').click()`);
  query=await cdp.evaluate(`window.__zhengruQuotaSidebarV1.takeUsageRequest()`);assert.equal(query.page,2);
  await cdp.evaluate(`${ui}.querySelector('[data-days="7"]').click()`);
  const weekQuery=await cdp.evaluate(`window.__zhengruQuotaSidebarV1.takeUsageRequest()`);
  assert.equal(weekQuery.page,1);assert.equal((Date.parse(weekQuery.end_date)-Date.parse(weekQuery.start_date))/86400000,6);
  assert.equal(await cdp.evaluate(`${ui}.querySelector('.hm-cell.selected')===null`),true,'Quick range clears the day highlight');
  // Late results must not overwrite the latest filter.
  await cdp.evaluate(`window.__zhengruQuotaSidebarV1.receiveUsage(${JSON.stringify(usageResult)})`);
  assert.equal(await cdp.evaluate(`${ui}.querySelectorAll('tbody tr:not(.skel-row)').length`),0);
  assert.equal(await cdp.evaluate(`${ui}.querySelector('tbody .skel-row')!==null`),true,'Stale results leave the loading skeleton');
  await cdp.evaluate(`window.__zhengruQuotaSidebarV1.receiveUsage(${JSON.stringify({id:weekQuery.id,error:'模拟查询失败'})})`);
  assert.equal(await cdp.evaluate(`${ui}.querySelector('.rank-error').textContent`),'模拟查询失败');
  await cdp.evaluate(`${ui}.querySelector('[data-days="reset"]').click()`);
  const resetQuery=await cdp.evaluate(`window.__zhengruQuotaSidebarV1.takeUsageRequest()`);
  assert.equal(resetQuery.start_date,resetStartDay);
  assert.equal(resetQuery.end_date,shanghaiDay(Date.now()));
  assert.equal(resetQuery.page,1);
  await cdp.evaluate(`window.__zhengruQuotaSidebarV1.receiveUsage(${JSON.stringify({...usageResult,id:resetQuery.id,data:{...usageResult.data,page:1,has_more:true}})})`);
  assert.equal(await cdp.evaluate(`${ui}.querySelector('.usage-start').value`),resetStartDay);
  await cdp.evaluate(`${ui}.querySelector('.usage-next').click()`);
  query=await cdp.evaluate(`window.__zhengruQuotaSidebarV1.takeUsageRequest()`);
  assert.equal(query.start_date,resetStartDay);
  assert.equal(query.end_date,resetQuery.end_date);
  assert.equal(query.page,2);
  await cdp.evaluate(`${ui}.querySelector('[data-days="7"]').click()`);
  assert.equal(await cdp.evaluate(`${ui}.querySelector('[data-days="reset"]').getAttribute('aria-pressed')`),'false');
  await cdp.evaluate(`${ui}.querySelector('.usage-filters').requestSubmit()`);
  query=await cdp.evaluate(`window.__zhengruQuotaSidebarV1.takeUsageRequest()`);
  await cdp.evaluate(`window.__zhengruQuotaSidebarV1.receiveUsage(${JSON.stringify({...usageResult,id:query.id,data:{...usageResult.data,...query}})})`);
  await new Promise(r => setTimeout(r, 450));
  await cdp.call('Page.enable');
  const usageShot=await cdp.call('Page.captureScreenshot',{format:'png'});
  await writeFile(new URL('preview-usage.png',artifacts),Buffer.from(usageShot.data,'base64'));
  await cdp.evaluate(`${ui}.querySelector('.usage-close').click()`);
  assert.ok(await cdp.evaluate(`${ui}.querySelector('dialog').getAnimations().some(a => a.animationName === 'dlg-out')`), 'Dialog plays an exit animation before closing');
  assert.ok(await waitUntil(`!${ui}.querySelector('dialog').open`), 'Dialog closes after the exit animation');
  await cdp.evaluate(`${ui}.querySelector('.usage-link').click()`);
  await cdp.call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await cdp.call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  assert.ok(await waitUntil(`!${ui}.querySelector('dialog').open`), 'Escape closes through the exit animation');
  const box = await cdp.evaluate(`JSON.stringify(document.querySelector('#zhengru-quota-sidebar').getBoundingClientRect().toJSON())`);
  const rect = JSON.parse(box);
  assert.ok(rect.width > 180 && rect.right <= 260 && rect.bottom <= 760, `Widget outside sidebar: ${box}`);
  assert.ok(rect.height <= 200, `Compact card is too tall: ${rect.height}`);
  assert.match(await cdp.evaluate(`document.getElementById('zhengru-quota-sidebar').shadowRoot.querySelector('time').textContent`), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  assert.equal(await cdp.evaluate(`document.getElementById('zhengru-quota-sidebar').shadowRoot.getElementById('foot').hidden`), true);
  await cdp.evaluate(`document.getElementById('zhengru-quota-sidebar').shadowRoot.querySelector('.refresh').click()`);
  const animation = await cdp.evaluate(`{ const a = document.getElementById('zhengru-quota-sidebar').shadowRoot.querySelector('.refresh svg').getAnimations()[0]; ({ iterations: a?.effect.getTiming().iterations, duration: a?.effect.getTiming().duration }) }`);
  assert.equal(animation.iterations, 1);
  assert.equal(animation.duration, 450);
  assert.equal(await cdp.evaluate(`document.getElementById('zhengru-quota-sidebar').shadowRoot.querySelector('.refresh').getAttribute('aria-busy')`), 'true');
  assert.equal(await cdp.evaluate(`window.__zhengruQuotaSidebarV1.takeRefreshRequest()`), 2);
  assert.deepEqual(await cdp.evaluate(`window.__quotaDispatches.at(-1)`), { kind: 'refresh', id: 2 }, 'Refresh dispatches immediately through the binding');
  assert.equal(await cdp.evaluate(`window.__zhengruQuotaSidebarV1.takeRefreshRequest()`), false);
  await inject({ ...snapshot, loading: true });
  assert.equal(await cdp.evaluate(`document.getElementById('zhengru-quota-sidebar').shadowRoot.querySelector('.refresh').disabled`), true);
  await inject(snapshot);
  assert.equal(await cdp.evaluate(`document.getElementById('zhengru-quota-sidebar').shadowRoot.querySelector('.refresh').disabled`), false);
  // React replaces the sidebar contents; observer reattaches the same host.
  await cdp.evaluate(`document.querySelector('[data-sidebar-navigation-root]').innerHTML = '<div class="chats">重绘后的聊天列表</div>'`);
  await new Promise(r => setTimeout(r, 150));
  assert.equal(await cdp.evaluate(`window.__zhengruQuotaSidebarV1.status().mounted`), true);
  await cdp.evaluate(`document.querySelector('[data-sidebar-navigation-root]').setAttribute('data-sidebar-collapsed','true')`);
  await new Promise(r => setTimeout(r, 100));
  assert.equal(await cdp.evaluate(`document.getElementById('zhengru-quota-sidebar').hidden`), true);
  await cdp.evaluate(`document.querySelector('[data-sidebar-navigation-root]').removeAttribute('data-sidebar-collapsed')`);
  await inject({ ...snapshot, error: 'network unavailable' });
  assert.equal(await cdp.evaluate(`document.getElementById('zhengru-quota-sidebar').shadowRoot.querySelector('.stale') !== null`), true);
  assert.match(await cdp.evaluate(`document.getElementById('zhengru-quota-sidebar').shadowRoot.getElementById('foot').textContent`), /上次数据/);
  await inject(snapshot);
  await cdp.evaluate(`document.querySelector('.chats').innerHTML = '＋ 新建聊天<p>项目<br>sub2api 额度查询<br><br>最近聊天<br>开发额度侧栏组件</p>'`);
  await cdp.call('Page.enable');
  await new Promise(r => setTimeout(r, 200));
  const screenshot = await cdp.call('Page.captureScreenshot', { format: 'png' });
  await writeFile(new URL('preview.png', artifacts), Buffer.from(screenshot.data, 'base64'));
  await cdp.evaluate(`document.body.style.background = '#202020'; document.body.style.color = '#eee'; document.getElementById('app-shell-sidebar').style.background = '#171717'`);
  // 系统外观切到深色：卡片即时换肤，不需要重新挂载
  const settle = async () => { await new Promise(r => setTimeout(r, 500)); };
  await cdp.call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
  const themed = `document.getElementById('zhengru-quota-sidebar')`;
  assert.equal(await waitUntil(`${themed}.dataset.theme === 'dark'`), true, 'Widget follows the system dark appearance');
  assert.equal(await cdp.evaluate(`getComputedStyle(${themed}).colorScheme`), 'dark', 'Native controls inside the dialog turn dark too');
  await settle();
  assert.equal(await cdp.evaluate(`getComputedStyle(${ui}.querySelector('.card')).color`), 'rgb(232, 238, 245)', 'Dark ink replaces the light palette');
  assert.equal(await cdp.evaluate(`getComputedStyle(${ui}.querySelector('[data-window="seven_day"] .fill')).backgroundColor`), 'rgb(46, 196, 166)', 'Progress fill follows the dark accent');
  assert.equal(await cdp.evaluate(`getComputedStyle(${ui}.querySelector('.gauge .gtrack')).stroke`), 'rgba(255, 255, 255, 0.16)', 'Gauge track stays visible on dark glass');
  const dark = await cdp.call('Page.captureScreenshot', { format: 'png' });
  await writeFile(new URL('preview-dark.png', artifacts), Buffer.from(dark.data, 'base64'));
  // A fresh install must read the current appearance immediately.
  await cdp.evaluate(`window.__zhengruQuotaSidebarV1.dispose()`);
  await inject(snapshot);
  assert.equal(await cdp.evaluate(`${themed}.dataset.theme`), 'dark', 'First paint under a dark system is already dark');
  // 助手可强制浅色／深色覆盖系统外观，改回自动后重新跟随系统
  await inject(snapshot, { theme: 'light' });
  assert.equal(await cdp.evaluate(`${themed}.dataset.theme`), 'light', 'A forced light appearance overrides the dark system');
  await inject(snapshot, { theme: 'dark' });
  assert.equal(await cdp.evaluate(`${themed}.dataset.theme`), 'dark', 'A forced appearance applies to the live card without a remount');
  await inject(snapshot, { theme: 'auto' });
  assert.equal(await cdp.evaluate(`${themed}.dataset.theme`), 'dark', 'Auto appearance follows the system again');
  // 深色下的用量弹窗：热力图色阶与原生控件一起换色
  await cdp.evaluate(`${ui}.querySelector('.usage-link').click()`);
  const darkUsage = await cdp.evaluate(`window.__zhengruQuotaSidebarV1.takeUsageRequest()`);
  const darkActivity = await cdp.evaluate(`window.__zhengruQuotaSidebarV1.takeActivityRequest()`);
  await cdp.evaluate(`window.__zhengruQuotaSidebarV1.receiveUsage(${JSON.stringify({ id: darkUsage.id, data: { ...usageResult.data, ...darkUsage } })})`);
  await cdp.evaluate(`window.__zhengruQuotaSidebarV1.receiveActivity(${JSON.stringify({ ...activityResult, id: darkActivity.id })})`);
  await settle();
  assert.equal(await cdp.evaluate(`getComputedStyle(${ui}.querySelector('.hm-cell[data-level="4"]')).backgroundColor`), 'rgb(179, 224, 250)', 'Dark heatmap ramp replaces the light blues');
  assert.equal(await cdp.evaluate(`getComputedStyle(${ui}.querySelector('.hm-cell[data-level="1"]')).backgroundColor`), 'rgb(30, 61, 99)', 'Low activity stays readable on dark glass');
  const darkUsageShot = await cdp.call('Page.captureScreenshot', { format: 'png' });
  await writeFile(new URL('preview-dark-usage.png', artifacts), Buffer.from(darkUsageShot.data, 'base64'));
  await cdp.evaluate(`${ui}.querySelector('.usage-close').click()`);
  assert.ok(await waitUntil(`!${ui}.querySelector('dialog').open`), 'Dark dialog closes normally');
  await cdp.call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
  assert.equal(await waitUntil(`${themed}.dataset.theme === 'light'`), true, 'Widget follows the system light appearance');
  await settle();
  assert.equal(await cdp.evaluate(`getComputedStyle(${ui}.querySelector('.card')).color`), 'rgb(16, 29, 41)', 'Light palette returns when the system switches back');
  await cdp.evaluate(`document.body.style.background = ''; document.body.style.color = ''; document.getElementById('app-shell-sidebar').style.background = ''`);
  // Even if the daemon dies before the first response, the initial spinner
  // must turn into an actionable error, rather than spin forever.
  await inject({ data: null, error: null, receivedAt: null, loading: true });
  await cdp.evaluate(`{ const originalNow = Date.now; const advanced = originalNow() + 46_000; Date.now = () => advanced; try { window.__quotaTick(); } finally { Date.now = originalNow; } }`);
  assert.match(await cdp.evaluate(`document.getElementById('zhengru-quota-sidebar').shadowRoot.getElementById('foot').textContent`), /后台连接/);
  assert.equal(await cdp.evaluate(`document.getElementById('zhengru-quota-sidebar').shadowRoot.querySelector('.refresh').disabled`), false);
  await inject(snapshot);
  await cdp.evaluate(`window.__zhengruQuotaSidebarV1.dispose()`);
  assert.equal(await cdp.evaluate(`document.getElementById('zhengru-quota-sidebar') === null && !window.__zhengruQuotaSidebarV1`), true);
  await cdp.evaluate(`Object.defineProperty(window, 'localStorage', { configurable: true, get() { throw new DOMException('Storage blocked', 'SecurityError'); } }); true`);
  await inject(snapshot);
  await cdp.evaluate(`${ui}.querySelector('.toggle').click()`);
  assert.ok(await waitUntil(`${ui}.querySelector('#quota-details').hidden`), 'Blocked storage does not prevent toggling');
  await cdp.evaluate(`window.__zhengruQuotaSidebarV1.dispose()`);
  // No sidebar should not result in a floating overlay elsewhere in the app.
  await cdp.evaluate(`document.getElementById('app-shell-sidebar').remove()`);
  assert.equal((await inject(snapshot)).mounted, false);
  await cdp.evaluate(`window.__zhengruQuotaSidebarV1.dispose()`);
  // Codex 26.1103: the navigation root contains a rail and a separate content
  // column. The collapsed marker is an empty attribute, rather than "true".
  await cdp.evaluate(`document.body.innerHTML = '<style>body{margin:0}#app-shell-sidebar{width:320px;height:760px;display:flex;flex-direction:column}[data-sidebar-navigation-root]{display:flex;flex:1;min-height:0}[data-app-navigation-rail]{width:56px;flex:none}[data-slate-sidebar-content]{display:flex;flex:1;min-width:0;flex-direction:column;overflow:hidden}.chats{flex:1;min-height:0;overflow:auto}</style><div id="app-shell-sidebar"><div data-sidebar-navigation-root><nav data-app-navigation-rail>导航</nav><div data-slate-sidebar-content class="sidebar-navigation"><div class="chats">聊天列表</div><footer>设置</footer></div></div></div><main>聊天内容</main>'`);
  await inject(snapshot);
  assert.equal(await cdp.evaluate(`document.getElementById('zhengru-quota-sidebar').parentElement.hasAttribute('data-slate-sidebar-content')`), true, 'Quota belongs in the content column beside the navigation rail');
  const splitBox = await cdp.evaluate(`document.getElementById('zhengru-quota-sidebar').getBoundingClientRect().toJSON()`);
  assert.ok(splitBox.left >= 56 && splitBox.right <= 320 && splitBox.bottom <= 760, 'Quota stays within the content column');
  const splitShot = await cdp.call('Page.captureScreenshot', { format: 'png' });
  await writeFile(new URL('preview-split-sidebar.png', artifacts), Buffer.from(splitShot.data, 'base64'));
  await cdp.evaluate(`document.querySelector('[data-slate-sidebar-content]').setAttribute('data-sidebar-collapsed', '')`);
  await new Promise(r => setTimeout(r, 100));
  assert.equal(await cdp.evaluate(`document.getElementById('zhengru-quota-sidebar').hidden`), true, 'Empty collapsed marker hides the quota');
  await cdp.evaluate(`document.querySelector('[data-slate-sidebar-content]').setAttribute('data-sidebar-collapsed', 'false')`);
  await new Promise(r => setTimeout(r, 100));
  assert.equal(await cdp.evaluate(`document.getElementById('zhengru-quota-sidebar').hidden`), false, 'Explicit false marker keeps the quota visible');
  await cdp.evaluate(`document.querySelector('[data-slate-sidebar-content]').setAttribute('aria-hidden', 'true')`);
  await new Promise(r => setTimeout(r, 100));
  assert.equal(await cdp.evaluate(`document.getElementById('zhengru-quota-sidebar').hidden`), true, 'Hidden content also hides the quota');
  await cdp.evaluate(`document.querySelector('[data-slate-sidebar-content]').removeAttribute('aria-hidden')`);
  await new Promise(r => setTimeout(r, 100));
  assert.equal(await cdp.evaluate(`document.getElementById('zhengru-quota-sidebar').hidden`), false, 'Quota reappears with the content');
  await cdp.evaluate(`document.querySelector('[data-slate-sidebar-content]').remove()`);
  await new Promise(r => setTimeout(r, 100));
  assert.equal(await cdp.evaluate(`window.__zhengruQuotaSidebarV1.status().mounted`), false, 'Rail-only mode does not mount a full quota card into the rail');
  await cdp.evaluate(`document.querySelector('[data-sidebar-navigation-root]').insertAdjacentHTML('beforeend', '<div data-slate-sidebar-content class="sidebar-navigation"><div class="chats">重建的聊天列表</div></div>')`);
  await new Promise(r => setTimeout(r, 100));
  assert.equal(await cdp.evaluate(`window.__zhengruQuotaSidebarV1.status().mounted`), true, 'Restoring the content column remounts quota');
  await cdp.evaluate(`window.__zhengruQuotaSidebarV1.dispose()`);
  dashboardUsage={...snapshot.data,timezone:'Asia/Shanghai'};
  await cdp.call('Page.navigate',{url:pageUrl+'dashboard'});
  assert.ok(await waitUntil(`document.readyState === 'complete' && location.pathname === '/dashboard'`));
  await cdp.evaluate(`if (inQuietHours()) document.getElementById('manual-refresh').click()`);
  let dashboardReady=false;
  for(let i=0;i<60&&!dashboardReady;i++) {
    dashboardReady=await cdp.evaluate(`document.getElementById('reset-card-count')?.textContent==='1'`);
    if(!dashboardReady)await new Promise(resolve=>setTimeout(resolve,50));
  }
  assert.ok(dashboardReady,'Dashboard renders reset-card summary');
  let activityReady=false;
  for(let i=0;i<60&&!activityReady;i++){
    activityReady=await cdp.evaluate(`document.querySelectorAll('#hm-grid .hm-cell').length>=365`);
    if(!activityReady)await new Promise(resolve=>setTimeout(resolve,50));
  }
  assert.ok(activityReady,'Dashboard renders the Token Activity heatmap');
  assert.match(await cdp.evaluate(`document.getElementById('hm-summary').textContent`),/近 365 天 · Token 2\.71 B/);
  assert.equal(await cdp.evaluate(`document.getElementById('stats-status').textContent`),'暂无用量记录');
  assert.equal(await cdp.evaluate(`document.getElementById('stats-status').hidden`),false);
  assert.equal(await cdp.evaluate(`document.getElementById('activity-user').options.length`),3);
  assert.equal(await cdp.evaluate(`document.querySelector('#hm-grid .hm-cell[data-level="4"]')!==null`),true);
  await cdp.evaluate(`document.querySelector('[data-metric="cost"]').click()`);
  assert.match(await cdp.evaluate(`document.getElementById('hm-grid').getAttribute('aria-label')`),/费用/);
  await cdp.evaluate(`document.querySelector('[data-metric="tokens"]').click()`);
  const dashDay = await cdp.evaluate(`document.querySelector('#hm-grid .hm-cell[data-level="4"]').dataset.date`);
  await cdp.evaluate(`document.querySelector('#hm-grid .hm-cell[data-level="4"]').click()`);
  assert.equal(await cdp.evaluate(`document.getElementById('start-date').value`), dashDay, 'Dashboard heatmap click pins the ranking start date');
  assert.equal(await cdp.evaluate(`document.getElementById('end-date').value`), dashDay, 'Dashboard heatmap click pins the ranking end date');
  assert.equal(await cdp.evaluate(`document.querySelector('#hm-grid .hm-cell.selected')?.dataset.date`), dashDay, 'Dashboard clicked day stays highlighted');
  let dayReady=false;
  for(let i=0;i<60&&!dayReady;i++){
    dayReady=await cdp.evaluate(`document.getElementById('stats-status').textContent==='暂无用量记录'`);
    if(!dayReady)await new Promise(resolve=>setTimeout(resolve,50));
  }
  assert.ok(dayReady,'Dashboard ranking reloads for the clicked day');
  await cdp.evaluate(`document.querySelector('[data-days="reset"]').click()`);
  assert.ok(await waitUntil(`document.getElementById('stats-status').textContent==='暂无用量记录'`),'Dashboard queries the reset dates');
  assert.equal(await cdp.evaluate(`document.getElementById('start-date').value`),resetStartDay);
  assert.equal(dashboardRankingQuery.get('start_date'),resetStartDay);
  assert.equal(dashboardRankingQuery.get('end_date'),shanghaiDay(Date.now()));
  await cdp.evaluate(`document.querySelector('[data-days="1"]').click()`);
  assert.equal(await cdp.evaluate(`document.querySelector('[data-days="reset"]').getAttribute('aria-pressed')`),'false');
  assert.equal(await cdp.evaluate(`document.querySelector('#hm-grid .hm-cell.selected')===null`),true,'Dashboard quick range clears the day highlight');
  httpDelay = 1200;
  await cdp.evaluate(`document.getElementById('activity-user').value='dzr@sub2api.com';document.getElementById('activity-user').dispatchEvent(new Event('change'))`);
  await new Promise(resolve=>setTimeout(resolve,200));
  assert.equal(await cdp.evaluate(`document.querySelectorAll('#hm-grid .hm-cell.skel').length`),371,'Dashboard shows skeleton while switching user');
  await cdp.evaluate(`document.getElementById('activity-title').scrollIntoView({block:'center'})`);
  const dashLoadingShot=await cdp.call('Page.captureScreenshot',{format:'png'});
  await writeFile(new URL('preview-dashboard-loading.png',artifacts),Buffer.from(dashLoadingShot.data,'base64'));
  await cdp.evaluate(`scrollTo(0,0)`);
  httpDelay = 0;
  let dashboardUserReady=false;
  for(let i=0;i<60&&!dashboardUserReady;i++){
    dashboardUserReady=await cdp.evaluate(`document.getElementById('hm-grid').getAttribute('aria-busy')==='false'`);
    if(!dashboardUserReady)await new Promise(resolve=>setTimeout(resolve,50));
  }
  assert.ok(dashboardUserReady,'Dashboard heatmap refetches for the selected user');
  assert.equal(await cdp.evaluate(`document.getElementById('activity-status').hidden`),true);
  await cdp.evaluate(`document.getElementById('activity-user').value='';document.getElementById('activity-user').dispatchEvent(new Event('change'))`);
  assert.match(await cdp.evaluate(`document.getElementById('reset-card-expiry').textContent`),/^(最近到期 )?\d{2}\/\d{2} \d{2}:\d{2}:\d{2}$/);
  assert.equal((await cdp.evaluate(`document.getElementById('reset-card-expiry').title`)).split('\n').length,3);
  assert.equal(await cdp.evaluate(`document.getElementById('credit-balance').textContent`),'12.346');
  const dashboardShot=await cdp.call('Page.captureScreenshot',{format:'png'});
  await writeFile(new URL('preview-dashboard.png',artifacts),Buffer.from(dashboardShot.data,'base64'));
  await cdp.call('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});
  assert.ok(await cdp.evaluate(`document.documentElement.scrollWidth<=innerWidth`),'Dashboard fits mobile viewport');
  const mobileShot=await cdp.call('Page.captureScreenshot',{format:'png'});
  await writeFile(new URL('preview-dashboard-mobile.png',artifacts),Buffer.from(mobileShot.data,'base64'));
  dashboardUsage={...dashboardUsage,reset_credits:{available_count:0,credits:[],error:null}};
  await cdp.evaluate(`load()`);
  assert.equal(await cdp.evaluate(`document.getElementById('reset-card-count').textContent`),'0');
  assert.equal(await cdp.evaluate(`document.getElementById('reset-card-expiry').textContent`),'暂无过期时间');
  dashboardUsage={...dashboardUsage,reset_credits:{available_count:null,credits:[],error:'重置卡查询失败'}};
  await cdp.evaluate(`load()`);
  assert.equal(await cdp.evaluate(`document.getElementById('reset-card-count').textContent`),'—');
  assert.equal(await cdp.evaluate(`document.querySelector('#five_hour .number').textContent`),'70');
  dashboardUsage={...dashboardUsage,credits:{balance:null,unlimited:false}};
  await cdp.evaluate(`load()`);
  assert.equal(await cdp.evaluate(`document.getElementById('credit-balance').textContent`),'—');
  // Pro 账号：five_hour=null 时隐藏 5 小时卡片，7 天卡片独占一行且倒计时轮询不报错。
  dashboardUsage={...dashboardUsage,five_hour:null};
  await cdp.evaluate(`load()`);
  assert.equal(await cdp.evaluate(`document.getElementById('five_hour').hidden`),true,'Pro dashboard hides the 5-hour card');
  assert.equal(await cdp.evaluate(`document.querySelector('.cards').classList.contains('single')`),true,'The remaining quota card spans the row');
  assert.equal(await cdp.evaluate(`document.querySelector('#seven_day .number').textContent`),'68');
  assert.equal(await cdp.evaluate(`document.querySelector('#seven_day .error').hidden`),true,'Tick skips the missing window without failing');
  dashboardUsage={...dashboardUsage,five_hour:{used_percent:30,remaining_percent:70,resets_at:new Date(now+7200_000).toISOString()}};
  await cdp.evaluate(`load()`);
  assert.equal(await cdp.evaluate(`document.getElementById('five_hour').hidden`),false,'Accounts with a 5-hour window show the card again');
  dashboardStatus=502;dashboardUsage={detail:'模拟请求失败'};
  await cdp.evaluate(`load()`);
  assert.match(await cdp.evaluate(`document.querySelector('#five_hour .error').textContent`),/模拟请求失败/);
  assert.equal(await cdp.evaluate(`document.querySelector('#five_hour .number').textContent`),'70');
  console.log('Browser checks passed: quota controls, credit summary, reset-card expiry, upgrade replacement, split sidebar, dashboard desktop/mobile and errors, cleanup.');
} finally {
  try { await cdp?.call('Browser.close'); } catch { /* Browser may already be closed. */ }
  cdp?.close();
  if (chrome.exitCode === null) await new Promise(resolve => {
    const timer = setTimeout(() => { chrome.kill('SIGTERM'); resolve(); }, 3000);
    chrome.once('exit', () => { clearTimeout(timer); resolve(); });
  });
  await rm(profile, { recursive: true, force: true, maxRetries: 3 });
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}
