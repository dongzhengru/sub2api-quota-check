import test from 'node:test';
import assert from 'node:assert/strict';
import { validateUsage, fetchUsage, UsagePoller, ENDPOINT, fetchUserBreakdown, fetchTokenActivity, validateResetCredits, isQuietHours } from '../lib/usage.mjs';
import { CDP, assertLocalSocket, isAppTarget } from '../lib/cdp.mjs';
import { assertAppListener as assertPlatformAppListener } from '../lib/daemon.mjs';
import { proxyEnvironment } from '../lib/helper.mjs';

// These fixtures describe macOS lsof/ps output even when run on Windows.
const assertAppListener = (port, run) => assertPlatformAppListener(port, run, 'darwin');

export function sample() {
  return {
    five_hour: { used_percent: 30, remaining_percent: 70, resets_at: '2026-11-06T14:56:46+08:00' },
    seven_day: { used_percent: 32, remaining_percent: 68, resets_at: '2026-11-10T22:44:35+08:00' },
    cache: { fetched_at: '2026-11-06T03:54:54.640668+00:00' },
  };
}

test('quota parsing rejects malformed windows and drops unrelated fields', () => {
  const data = sample(); data.secret = 'do-not-transfer';
  data.seven_day.window_stats = { requests: 4130, tokens: 329320517, cost: 387.55, standard_cost: 387.55, user_cost: 454.77, secret: 'drop' };
  const parsed = validateUsage(data);
  assert.equal(parsed.secret, undefined);
  assert.equal(parsed.seven_day.window_stats.requests, 4130);
  assert.equal(parsed.seven_day.window_stats.user_cost, 454.77);
  assert.equal(parsed.seven_day.window_stats.secret, undefined);
  for (const value of [true, NaN, Infinity, -1, '30']) {
    const invalid = sample(); invalid.five_hour.used_percent = value;
    assert.throws(() => validateUsage(invalid), /无效/);
  }
  const invalid = sample(); invalid.seven_day.resets_at = '<script>';
  assert.throws(() => validateUsage(invalid), /无效/);
});

test('Pro accounts report only the seven-day window', () => {
  for (const value of [null, undefined]) {
    const pro = sample(); pro.five_hour = value;
    const data = validateUsage(pro);
    assert.equal(data.five_hour, null);
    assert.equal(data.seven_day.remaining_percent, 68);
  }
  const empty = sample(); empty.five_hour = null; empty.seven_day = null;
  assert.throws(() => validateUsage(empty), /额度窗口/);
});

test('explicitly unavailable windows do not discard reported quota or credits', () => {
  const base = { ...sample(), credits: { balance: '12.34' } };
  for (const key of ['five_hour', 'seven_day']) {
    const result = validateUsage({ ...base, [key]: null });
    const other = key === 'five_hour' ? 'seven_day' : 'five_hour';
    assert.equal(result[key], null);
    assert.deepEqual(result[other], base[other]);
    assert.equal(result.credits.balance, '12.34');
  }
  assert.equal(validateUsage({ ...base, five_hour: null, seven_day: null }).credits.balance, '12.34');
  assert.throws(() => validateUsage({}), /额度窗口/);
});

test('HTTP failure never becomes a successful quota response', async () => {
  await assert.rejects(fetchUsage({ fetcher: async (url, options) => {
    assert.equal(url, ENDPOINT); assert.equal(options.redirect, 'error');
    return new Response('unauthorized', { status: 401 });
  } }), /HTTP 401/);
});

test('concurrent requests coalesce and refresh is rate limited', async () => {
  let calls = 0; let now = 36_000_000;
  const poller = new UsagePoller({ now: () => now, fetcher: async () => { calls++; return validateUsage(sample()); } });
  await Promise.all([poller.refresh(), poller.refresh(), poller.refresh()]);
  assert.equal(calls, 1); assert.equal(poller.snapshot.data.five_hour.remaining_percent, 70);
  now += 119_999; await poller.refresh(); assert.equal(calls, 1);
  now++; await poller.refresh(); assert.equal(calls, 2);
});

test('failed refresh keeps the last result and explicitly marks it stale', async () => {
  let now = 36_000_000; let fail = false;
  const poller = new UsagePoller({ now: () => now, fetcher: async () => {
    if (fail) throw new Error('network unavailable');
    return validateUsage(sample());
  } });
  await poller.refresh(); const original = poller.snapshot.data;
  now += 120_000; fail = true; await poller.refresh();
  assert.equal(poller.snapshot.data, original);
  assert.equal(poller.snapshot.receivedAt, 36_000_000);
  assert.equal(poller.snapshot.error, 'network unavailable');
});

test('manual refresh bypasses the 120 second interval, coalesces requests, and clears loading', async () => {
  let calls = 0;
  const poller = new UsagePoller({ quietHours: () => false, fetcher: async () => { calls++; return validateUsage(sample()); } });
  await poller.refresh();
  await poller.refresh(); assert.equal(calls, 1);
  const a = poller.refresh({ force: true });
  assert.equal(poller.snapshot.loading, true);
  const b = poller.refresh({ force: true });
  await Promise.all([a, b]);
  assert.equal(calls, 2); assert.equal(poller.snapshot.loading, false);
});

test('quiet hours follow Beijing time 02:00 to 08:30 regardless of host timezone', () => {
  const at = (hour, minute) => Date.UTC(2026, 10, 19, hour - 8, minute);
  assert.equal(isQuietHours(at(1, 59)), false);
  assert.equal(isQuietHours(at(2, 0)), true);
  assert.equal(isQuietHours(at(8, 29)), true);
  assert.equal(isQuietHours(at(8, 30)), false);
  assert.equal(isQuietHours(at(12, 0)), false);
});

test('auto refresh is paused during quiet hours while manual refresh still works', async () => {
  let calls = 0; let now = Date.UTC(2026, 10, 19, 2 - 8, 30);
  const poller = new UsagePoller({ now: () => now, fetcher: async () => { calls++; return validateUsage(sample()); } });
  await poller.refresh(); assert.equal(calls, 0); assert.equal(poller.snapshot.data, null);
  await poller.refresh({ force: true }); assert.equal(calls, 1);
  now += 120_000; await poller.refresh(); assert.equal(calls, 1);
  // 窗口结束后自动刷新立即恢复，无需等待新的间隔。
  now = Date.UTC(2026, 10, 19, 8 - 8, 30);
  await poller.refresh(); assert.equal(calls, 2);
});

test('CDP listener uses mapped executable, independent of mutable process title', async () => {
  const appExe = '/Applications/ChatGPT.app/Contents/Frameworks/Codex Framework.framework/Versions/156/Helpers/Codex (Renderer).app/Contents/MacOS/Codex (Renderer)';
  const calls = [];
  const run = async (file, args) => {
    calls.push(args);
    assert.equal(file, '/usr/sbin/lsof');
    return { stdout: args.includes('-Fpn') ? 'p123\nn127.0.0.1:9341\n' : `p123\nn${appExe}\nn/usr/lib/dyld\n` };
  };
  await assertAppListener(9341, run);
  assert.ok(calls[0].includes('-a'));
  assert.ok(calls[1].includes('txt'));
  await assert.rejects(assertAppListener(9341, async () => ({ stdout: 'p123\nn*:9341\n' })), /127.0.0.1/);
  await assert.rejects(assertAppListener(9341, async (_, args) => ({ stdout: args.includes('-Fpn') ? 'p123\nn127.0.0.1:9341\n' : 'p123\nn/usr/local/bin/node\n' })), /不属于/);
});

test('inherited CDP listener held by computer-use child is accepted, unrelated holders are rejected', async () => {
  const run = async (file, args) => {
    if (args.includes('-Fpn')) return { stdout: 'p123\nn127.0.0.1:9341\np456\nn127.0.0.1:9341\n' };
    if (file === '/bin/ps') return { stdout: '123\n' };
    const pid = args[args.indexOf('-p') + 1];
    return { stdout: pid === '123' ? 'p123\nn/Applications/ChatGPT.app/Contents/MacOS/ChatGPT\n' :
      'p456\nn/Users/example/.codex/computer-use/Codex Computer Use.app/Contents/MacOS/SkyComputerUseService\n' };
  };
  await assertAppListener(9341, run);
  await assert.rejects(assertAppListener(9341, (file, args) => file === '/bin/ps' ? Promise.resolve({ stdout: '1\n' }) : run(file, args)), /不属于客户端/);
});

test('only application renderer targets and loopback sockets are accepted', () => {
  const target = { type: 'page', url: 'app://-/index.html', webSocketDebuggerUrl: 'ws://127.0.0.1:9341/devtools/page/1' };
  assert.equal(isAppTarget(target), true);
  for (const url of ['https://chatgpt.com', 'app://sandbox/index.html', 'app://-/browser/1', 'devtools://devtools']) {
    assert.equal(isAppTarget({ ...target, url }), false);
  }
  assertLocalSocket(target.webSocketDebuggerUrl, 9341);
  for (const url of ['ws://example.com:9341/devtools/page/1', 'ws://127.0.0.1:9222/devtools/page/1', 'ws://127.0.0.1:9341/other']) {
    assert.throws(() => assertLocalSocket(url, 9341));
  }
});

class FakeSocket extends EventTarget {
  send(message) { this.sent = JSON.parse(message); }
  respond(result) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(result) })); }
  close() { this.dispatchEvent(new Event('close')); }
}
test('CDP correlates results, rejects protocol errors and closes outstanding calls', async () => {
  const ws = new FakeSocket(); const cdp = new CDP(ws, 1000);
  let call = cdp.call('Runtime.enable');
  ws.respond({ id: ws.sent.id, result: {} }); await call;
  call = cdp.call('Unknown'); ws.respond({ id: ws.sent.id, error: { message: 'not supported' } });
  await assert.rejects(call, /not supported/);
  call = cdp.call('Runtime.enable'); cdp.close(); await assert.rejects(call, /断开/);
});
test('CDP request timeouts do not leak pending promises', async () => {
  const cdp = new CDP(new FakeSocket(), 10);
  await assert.rejects(cdp.call('Runtime.enable'), /超时/);
  assert.equal(cdp.pending.size, 0); cdp.close();
});
test('CDP dispatches protocol events to subscribers and ignores unsubscribed methods', () => {
  const ws = new FakeSocket(); const cdp = new CDP(ws, 1000);
  const events = [];
  cdp.on('Runtime.bindingCalled', params => events.push(params));
  ws.respond({ method: 'Runtime.bindingCalled', params: { name: 'b', payload: '{}' } });
  ws.respond({ method: 'Runtime.consoleAPICalled', params: {} });
  assert.deepEqual(events, [{ name: 'b', payload: '{}' }]);
  cdp.close();
});


test('ranking fetch sends date and pagination to fixed gateway, validates and strips fields', async () => {
  const query={start_date:'2026-11-01',end_date:'2026-11-06',page:2,page_size:20};
  const result=await fetchUserBreakdown({...query,include_estimates:true},{fetcher:async (url,options)=>{
    assert.equal(new URL(url).pathname,'/api/quota/api/user-breakdown');
    assert.equal(new URL(url).searchParams.get('page'),'2');
    assert.equal(new URL(url).searchParams.get('include_estimates'),'true');
    assert.equal(options.redirect,'error');
    return Response.json({...query,timezone:'Asia/Shanghai',has_more:false,
      direct_estimate:{status:'ok',calibration_mode:'auto',seven_day_cost_basis:200,step_cost:2,total_quota_percent:10,direct_quota_percent:7,credits_delta:0,direct_cost:14,direct_tokens:7000000,sample_count:5,coverage_start:'2026-11-01T10:00:00+08:00',coverage_end:'2026-11-06T12:00:00+08:00',is_partial_coverage:true,window_ref:{used_percent:60,sub2_cost:387.55,sub2_user_cost:454.77,sub2_tokens:329320517,sub2_requests:4130,min_full_cost:645.92,direct_cost:0},secret:'drop'},
      users:[
        {email:'test@example.com',cost:1.23456,secret:'drop'},
        {user_id:0,email:'账号直登（估算）',requests:null,input_tokens:null,output_tokens:null,cache_tokens:null,total_tokens:7000000,cost:14,is_estimated:true,direct_usage:{status:'ok',quota_percent:7,total_quota_percent:10,credits_delta:0,sub2_cost:6,total_account_cost:20,seven_day_cost_basis:200,step_cost:2,calibration_mode:'auto',sample_count:5,coverage_start:'2026-11-01T10:00:00+08:00',coverage_end:'2026-11-06T12:00:00+08:00',is_partial_coverage:true,secret:'drop'}},
      ]});
  }});
  assert.equal(result.users[0].secret,undefined);assert.equal(result.users[0].cost,1.23456);
  assert.equal(result.users[0].is_estimated,undefined);
  assert.equal(result.users[1].is_estimated,true);
  assert.equal(result.users[1].direct_usage.quota_percent,7);
  assert.equal(result.users[1].direct_usage.step_cost,2);
  assert.equal(result.users[1].direct_usage.is_partial_coverage,true);
  assert.equal(result.users[1].direct_usage.secret,undefined);
  assert.equal(result.direct_estimate.status,'ok');
  assert.equal(result.direct_estimate.step_cost,2);
  assert.equal(result.direct_estimate.window_ref.sub2_user_cost,454.77);
  assert.equal(result.direct_estimate.secret,undefined);
  const defaultResult=await fetchUserBreakdown(query,{fetcher:async url=>{
    assert.equal(new URL(url).searchParams.get('include_estimates'),'false');
    return Response.json({...query,timezone:'Asia/Shanghai',has_more:false,
      users:result.users,direct_estimate:result.direct_estimate});
  }});
  assert.equal(defaultResult.users.length,1);
  assert.equal(defaultResult.direct_estimate,null);
  const resetQuery = {since_reset:true,page:2,page_size:20};
  const resetResult = await fetchUserBreakdown(resetQuery,{fetcher:async url=>{
    const params = new URL(url).searchParams;
    assert.equal(params.get('since_reset'),'true');
    assert.equal(params.has('start_date'),false);
    assert.equal(params.get('page'),'2');
    return Response.json({start_date:'2026-11-28',end_date:'2026-12-02',page:2,page_size:20,
      start_at:'2026-11-28T23:44:35+08:00',timezone:'Asia/Shanghai',users:[],has_more:false});
  }});
  assert.equal(resetResult.start_at,'2026-11-28T23:44:35+08:00');
  await assert.rejects(fetchUserBreakdown({...query,start_date:'2026-02-30'}),/参数无效/);
  await assert.rejects(fetchUserBreakdown(query,{fetcher:async()=>Response.json({...query,users:[]})}),/数据无效/);
  await assert.rejects(fetchUserBreakdown(query,{fetcher:async()=>Response.json({detail:'管理员权限不足'},{status:403})}),/管理员权限不足/);
});


test('token activity fetch validates the 365-day window, strips fields and forwards the user filter', async () => {
  const end=new Date(),start=new Date(end.getTime()-364*86400000);
  const iso=d=>d.toISOString().slice(0,10);
  const row={date:iso(end),requests:3,input_tokens:10,output_tokens:5,cache_creation_tokens:0,cache_read_tokens:7,total_tokens:22,cost:0.5,actual_cost:0.5};
  const payload={start_date:iso(start),end_date:iso(end),timezone:'Asia/Shanghai',user:null,users:[{email:'dzr@sub2api.com',username:'董政儒',balance:1000}],trend:[{...row,secret:'drop'}]};
  const result=await fetchTokenActivity({user:null},{fetcher:async (url,options)=>{
    assert.equal(new URL(url).pathname,'/api/quota/api/token-activity');
    assert.equal(new URL(url).searchParams.get('user'),null);
    assert.equal(options.redirect,'error');
    return Response.json(payload);
  }});
  assert.equal(result.users[0].balance,undefined);assert.equal(result.trend[0].secret,undefined);
  assert.equal(result.trend[0].total_tokens,22);assert.equal(result.users[0].username,'董政儒');
  await fetchTokenActivity({user:'dzr@sub2api.com'},{fetcher:async url=>{
    assert.equal(new URL(url).searchParams.get('user'),'dzr@sub2api.com');
    return Response.json({...payload,user:'dzr@sub2api.com'});
  }});
  await assert.rejects(fetchTokenActivity({user:''}),/参数无效/);
  await assert.rejects(fetchTokenActivity({user:123}),/参数无效/);
  await assert.rejects(fetchTokenActivity({user:null},{fetcher:async()=>Response.json({...payload,end_date:iso(start)})}),/数据无效/);
  await assert.rejects(fetchTokenActivity({user:null},{fetcher:async()=>Response.json({...payload,trend:[{...row,cost:-1}]})}),/数据无效/);
  await assert.rejects(fetchTokenActivity({user:null},{fetcher:async()=>Response.json({...payload,trend:[{...row,date:'2000-01-01'}]})}),/数据无效/);
  await assert.rejects(fetchTokenActivity({user:null},{fetcher:async()=>Response.json({...payload,users:[{email:'x@y.z'}]})}),/数据无效/);
  await assert.rejects(fetchTokenActivity({user:null},{fetcher:async()=>Response.json({detail:'服务器未更新'},{status:404})}),/服务器未更新/);
});


test('daemon identity uses UTF-8 even under Finder C locale and preserves instance boundaries', async () => {
  const { matchesDaemonProcess } = await import('../lib/process.mjs');
  const cli='/Users/example/Applications/Codex 额度助手.app/Contents/Resources/engine/cli.mjs';
  const state={pid:123,instance:'abc-123'};
  const original=process.env.LC_ALL;
  process.env.LC_ALL='C';
  try {
    const run=async (file,args,options)=>{
      assert.equal(file,'/bin/ps');assert.ok(args.includes('-ww'));
      assert.equal(options.env.LC_ALL,'en_US.UTF-8');
      assert.equal(options.env.LANG,'en_US.UTF-8');
      return {stdout:`node ${cli} run --port 9341 --instance abc-123\n`};
    };
    assert.equal(await matchesDaemonProcess(state,cli,run,'darwin'),true);
    assert.equal(await matchesDaemonProcess({...state,instance:'abc'},cli,run,'darwin'),false);
    assert.equal(await matchesDaemonProcess(state,cli,async()=>({stdout:`node ${cli} run --port 9341 --instance abc-123 --selector aside\n`}),'darwin'),true);
    assert.equal(await matchesDaemonProcess(state,cli,async()=>{throw Error('missing');},'darwin'),false);
  } finally {if(original===undefined)delete process.env.LC_ALL;else process.env.LC_ALL=original;}
});

test('daemon spawn env carries proxy vars only when a real proxy is configured', () => {
  const bare = proxyEnvironment({ PATH: '/bin', NODE_USE_ENV_PROXY: '1', NO_PROXY: 'localhost,127.0.0.1,::1,' });
  assert.equal(bare.PATH, '/bin');
  assert.equal(bare.NODE_USE_ENV_PROXY, undefined);
  assert.equal(bare.NO_PROXY, undefined);
  assert.equal(bare.no_proxy, undefined);

  const proxied = proxyEnvironment({ PATH: '/bin', HTTPS_PROXY: 'http://127.0.0.1:7890', NO_PROXY: 'localhost' });
  assert.equal(proxied.NODE_USE_ENV_PROXY, '1');
  assert.equal(proxied.HTTPS_PROXY, 'http://127.0.0.1:7890');
  assert.match(proxied.NO_PROXY, /^localhost,127\.0\.0\.1,::1,/);
  assert.match(proxied.no_proxy, /^localhost,127\.0\.0\.1,::1,/);
});


test('reset card parsing keeps only expiry fields and isolates optional failures', () => {
  assert.equal(validateResetCredits(undefined), null);
  const info = { available_count: 1, credits: [{label:'card',resets_left:2,expires_at:'2026-11-20T00:00:00Z',secret:'drop'}], secret:'drop' };
  const cards = validateResetCredits(info);
  assert.equal(cards.secret, undefined);
  assert.equal(cards.credits[0].secret, undefined);
  assert.equal(cards.credits[0].expires_at, '2026-11-20T00:00:00Z');
  assert.equal(validateResetCredits({available_count:0,credits:[]}).error, null);
  assert.equal(validateResetCredits({error:'无权限'}).error, '无权限');
  for (const invalid of [true, {available_count:true,credits:[]}, {available_count:1,credits:[{resets_left:1,expires_at:'bad'}]}, {available_count:1,credits:[{resets_left:-1}]}]) {
    assert.match(validateResetCredits(invalid).error, /无效/);
    assert.equal(validateUsage({...sample(),reset_credits:invalid}).five_hour.remaining_percent, 70);
  }
});
