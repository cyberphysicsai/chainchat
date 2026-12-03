import assert from 'node:assert/strict';
import {execFile,spawn} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import fs from 'node:fs/promises';
import {createServer} from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {promisify} from 'node:util';

const [release,playwright,chrome]=await Promise.all(process.argv.slice(2,5).map(file=>fs.realpath(file)));
assert.equal(process.platform,'win32');
assert.equal(process.argv.length,6);
const expectedVersion=process.argv[5];
const expectedSource='2673e05884b414e26b7fa37e7466c235c3e90192';
const expectation='fixed-candidate';
assert.match(expectedVersion,/^\d+\.\d+\.\d+$/u);
assert.match(expectedSource,/^[0-9a-f]{40}$/u);
assert.ok(['published-defect','fixed-candidate'].includes(expectation));
const exec=promisify(execFile);
const json=async file=>JSON.parse(await fs.readFile(file,'utf8'));
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const manifest=await json(path.join(release,'release-manifest.json'));
assert.equal((await fs.realpath(process.execPath)).toLowerCase(),path.join(release,'node/node.exe').toLowerCase());
assert.equal(manifest.version,expectedVersion);
assert.equal(manifest.source,expectedSource);
assert.ok(manifest.forkRuntime,'This must be a canonically packaged fork');
assert.equal((await json(path.join(release,'node_modules/openclaw/dist/build-info.json'))).commit,manifest.source);
const launcher=path.join(release,'launcher.py');
const python=path.join(release,'python/python.exe');
const launcherHash=hash(await fs.readFile(launcher));
if (manifest.files['launcher.py']) assert.equal(launcherHash,manifest.files['launcher.py']);
const ui=path.join(release,'control-ui');
const index=await fs.readFile(path.join(ui,'index.html'),'utf8');
assert.equal(hash(index),manifest.files['control-ui/index.html']);
const asset=/<script[^>]+src="\.?\/(assets\/[^"/]+\.js)"/u.exec(index)?.[1];
assert.ok(asset);
const appHash=manifest.files['control-ui/'+asset];
assert.equal(hash(await fs.readFile(path.join(ui,asset))),appHash);
const {chromium}=await import(pathToFileURL(path.join(playwright,'index.mjs')).href);

const temp=await fs.realpath(os.tmpdir());
const root=await fs.mkdtemp(path.join(temp,'cc-installed-header-apply-'));
const releaseLink=path.join(root,'releases',manifest.version);
const state=path.join(root,'state');
const config=path.join(state,'openclaw.json');
const alternate=path.join(root,'alternate-ui');
const gatewayLog=path.join(root,'gateway.log');
const marker='fixture-restarted-'+randomUUID();
const markerName='cc-config-restart-fixture.txt';
const token=randomUUID();
const redact=value=>String(value).replaceAll(token,'[temporary fixture token]');
let launcherChild,browser,proof,output='',stage='fixture setup',junctionCreated=false;

async function until(check,label,timeout=28_000) {
  const expires=Date.now()+timeout;
  while (Date.now()<expires) {
    const value=await check();
    if (value) return value;
    await delay(160);
  }
  throw new Error('Timed out waiting for '+label);
}

const ownedCli=path.join(releaseLink,'node_modules/openclaw/openclaw.mjs');
const escapedCli=ownedCli.replaceAll("'","''");
const powershell=path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe');
async function ownedGatewayPids() {
  const source=`$ErrorActionPreference='Stop'
    $ProgressPreference='SilentlyContinue'
    $fixturePids=@(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object {
      $_.CommandLine -and $_.CommandLine.IndexOf('${escapedCli}', [StringComparison]::OrdinalIgnoreCase) -ge 0 -and
      $_.CommandLine -match 'gateway[ ]+run([ ]|$)'
    } | Select-Object -ExpandProperty ProcessId)
    ConvertTo-Json -InputObject $fixturePids -Compress`;
  const {stdout}=await exec(powershell,['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(source,'utf16le').toString('base64')],{windowsHide:true,timeout:12_000});
  return JSON.parse(stdout.trim()||'[]');
}

function rpc(page,method,params={}) {
  return page.evaluate(({method,params})=>new Promise((resolve,reject)=>{
    const socket=window.restartFixtureSocket;
    if (socket?.readyState!==WebSocket.OPEN) return reject(new Error('No authenticated fixture socket'));
    const id=crypto.randomUUID();
    const cleanup=()=>{clearTimeout(timer);socket.removeEventListener('message',receive);socket.removeEventListener('close',close);};
    const receive=({data})=>{
      const frame=JSON.parse(data);
      if (frame.type==='res'&&frame.id===id) {cleanup();resolve(frame);}
    };
    const close=()=>{cleanup();reject(new Error('Fixture socket closed'));};
    const timer=setTimeout(()=>{cleanup();reject(new Error('Fixture RPC timed out'));},14_000);
    socket.addEventListener('message',receive);
    socket.addEventListener('close',close);
    socket.send(JSON.stringify({type:'req',id,method,params}));
  }),{method,params});
}

try {
  await Promise.all([state,path.dirname(releaseLink)].map(dir=>fs.mkdir(dir)));
  await fs.symlink(release,releaseLink,'junction');
  junctionCreated=true;
  assert.equal((await fs.realpath(releaseLink)).toLowerCase(),release.toLowerCase());
  await fs.writeFile(path.join(root,'current'),manifest.version+'\n',{flag:'wx'});
  await fs.cp(ui,alternate,{recursive:true});
  await fs.writeFile(path.join(alternate,'assets',markerName),marker,{flag:'wx'});
  const claim=createServer().listen(0,'127.0.0.1');
  await once(claim,'listening');
  const port=claim.address().port;
  await new Promise((resolve,reject)=>claim.close(error=>error?reject(error):resolve()));
  const origin=`http://127.0.0.1:${port}`;
  const source={
    gateway:{mode:'local',bind:'loopback',port,auth:{mode:'token',token},controlUi:{root:ui},reload:{mode:'off'}},
    logging:{level:'info',consoleLevel:'info'},discovery:{mdns:{mode:'off'}},telemetry:{enabled:false},update:{checkOnStart:false},
    models:{catalogRefresh:{enabled:false}},
    plugins:{allow:['chainchat'],slots:{memory:'none'},load:{paths:[path.join(release,'chainchat')]},entries:{chainchat:{enabled:true,
      hooks:{allowPromptModification:true,allowConversationAccess:true},config:{pythonBin:python}}}},skills:{load:{watch:false}},
  };
  await fs.writeFile(config,JSON.stringify(source,null,2)+'\n',{flag:'wx'});
  const env={...Object.fromEntries(Object.entries(process.env).filter(([name])=>/^(?:systemroot|windir|comspec|pathext|systemdrive)$/iu.test(name))),
    HOME:root,USERPROFILE:root,APPDATA:root,LOCALAPPDATA:root,TEMP:root,TMP:root,TMPDIR:root,
    PATH:path.join(process.env.SystemRoot,'System32')};
  assert.deepEqual(await ownedGatewayPids(),[]);

  stage='starting the verified packaged launcher with a disposable root';
  launcherChild=spawn(python,['-I','-B',launcher,'--root',root,'--no-browser'],{cwd:root,env,windowsHide:true,stdio:['ignore','pipe','pipe']});
  console.log(JSON.stringify({stage,launcherPid:launcherChild.pid}));
  for (const stream of [launcherChild.stdout,launcherChild.stderr]) stream.on('data',chunk=>{output=(output+redact(chunk)).slice(-3600);});
  await until(async()=>{
    assert.ok(launcherChild.exitCode===null||launcherChild.exitCode===0,'The packaged launcher failed: '+output);
    return (await fetch(origin+'/readyz',{signal:AbortSignal.timeout(600)}).catch(()=>null))?.ok;
  },'packaged Gateway readiness',177_000);
  const [initialPid]=await ownedGatewayPids();
  assert.ok(Number.isSafeInteger(initialPid));
  console.log(JSON.stringify({stage,fixtureGatewayPid:initialPid}));
  await until(()=>launcherChild.exitCode!==null,'the packaged launcher readiness acknowledgement',45_000);
  assert.equal(launcherChild.exitCode,0,output);
  assert.match(output,/ChainChat native Gateway is ready\./u);
  const checkAsset=async()=>{
    const fetched=await fetch(origin+'/'+asset,{signal:AbortSignal.timeout(9_000)});
    assert.equal(fetched.status,200);
    assert.equal(hash(Buffer.from(await fetched.arrayBuffer())),appHash);
  };
  await checkAsset();
  const markerUrl=origin+'/assets/'+markerName;
  const initialMarker=await fetch(markerUrl,{signal:AbortSignal.timeout(9_000)});
  assert.notEqual(await initialMarker.text(),marker);
  const dashboard=await exec(python,['-I','-B',launcher,'--root',root,'--','dashboard','--json'],{cwd:root,env,windowsHide:true,timeout:50_000});
  const handoff=JSON.parse(dashboard.stdout);
  assert.equal(new URL(handoff.browserUrl).origin,origin);

  browser=await chromium.launch({executablePath:chrome,headless:true});
  const context=await browser.newContext({viewport:{width:1360,height:900},locale:'en-US',serviceWorkers:'block'});
  await context.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());
  await context.addInitScript(({host})=>{
    const NativeWebSocket=window.WebSocket;
    window.WebSocket=class extends NativeWebSocket {
      constructor(...args) {super(...args);if(new URL(this.url).host===host) window.restartFixtureSocket=this;}
    };
  },{host:new URL(origin).host});
  const page=await context.newPage();
  page.setDefaultTimeout(24_000);
  const writes=[];
  const sockets=[];
  const errors=[];
  page.on('pageerror',error=>errors.push(redact(error.message)));
  page.on('websocket',socket=>{
    if (new URL(socket.url()).host!==new URL(origin).host) return;
    const record={closed:false};
    sockets.push(record);
    socket.on('close',()=>{record.closed=true;});
    const pending=new Map();
    socket.on('framesent',({payload})=>{
      const frame=JSON.parse(payload.toString());
      if (frame.type==='req'&&['config.set','config.apply'].includes(frame.method)) pending.set(frame.id,{method:frame.method,params:frame.params});
    });
    socket.on('framereceived',({payload})=>{
      const frame=JSON.parse(payload.toString());
      if (frame.type==='res'&&pending.has(frame.id)) {
        writes.push({...pending.get(frame.id),ok:frame.ok===true,error:frame.error?.code,
          restartRequired:frame.payload?.sentinel?.payload?.stats?.requiresRestart,hasRestartSchedule:!!frame.payload?.restart});
        pending.delete(frame.id);
      }
    });
  });
  const connected=()=>page.waitForFunction(()=>window.openclawControlUi?.snapshot().gatewayPhase==='connected'&&window.openclawControlUi?.snapshot().routeReady===true,undefined,{timeout:60_000});
  await page.goto(handoff.browserUrl);
  await connected();
  await page.goto(origin+'/settings/advanced');
  await connected();
  await page.getByRole('button',{name:'Raw',exact:true}).click();
  const rawField=page.locator('.config-raw-field');
  await rawField.waitFor();
  const reveal=rawField.locator('.config-raw-toggle');
  if (await reveal.count()) await reveal.click();
  const editor=rawField.locator('textarea');
  const save=page.getByRole('button',{name:'Save',exact:true});
  const apply=page.getByRole('button',{name:'Apply changes',exact:true});
  const original=(await rpc(page,'config.get')).payload;
  assert.equal(original.valid,true);
  assert.equal((await rpc(page,'system.info')).payload.pid,initialPid);
  const raw=JSON.parse(await editor.inputValue());
  const draft=JSON.stringify({...raw,gateway:{...raw.gateway,controlUi:{...raw.gateway.controlUi,root:alternate}}},null,2);

  stage='saving the restart-required root through the installed Raw editor';
  await editor.fill(draft);
  await save.click();
  const staged=await until(()=>writes.find(row=>row.method==='config.set'),'Raw editor config.set acknowledgement');
  assert.equal(staged.ok,true);
  assert.equal(staged.params.baseHash,original.hash);
  assert.equal(JSON.parse(staged.params.raw).gateway.controlUi.root,alternate);
  const saved=(await rpc(page,'config.get')).payload;
  assert.equal((await json(config)).gateway.controlUi.root,alternate);
  assert.notEqual(saved.hash,original.hash);
  assert.equal(saved.appliedConfigHash,original.appliedConfigHash);
  assert.notEqual(saved.configRevisionHash,saved.appliedConfigHash);
  assert.notEqual(await (await fetch(markerUrl,{signal:AbortSignal.timeout(4000)})).text(),marker);
  await apply.waitFor();
  console.log(JSON.stringify({stage,stagedWriteAcknowledged:true,stillServingOldRoot:true,applyButtonVisible:true}));

  stage='clicking the installed Settings header Apply changes button';
  const socket=sockets.at(-1);
  const socketCount=sockets.length;
  assert.equal(socket.closed,false);
  await apply.click();
  const accepted=await until(()=>writes.find(row=>row.method==='config.apply'),'the genuine header config.apply acknowledgement');
  assert.equal(accepted.params.baseHash,saved.hash);
  assert.equal(JSON.parse(accepted.params.raw).gateway.controlUi.root,alternate);
  assert.ok(typeof accepted.params.sessionKey==='string'&&accepted.params.sessionKey.length>0);
  console.log(JSON.stringify({stage,clickSentNativeConfigApply:true,acknowledged:accepted.ok,requiresRestart:accepted.restartRequired,restartScheduled:accepted.hasRestartSchedule}));
  if (accepted.restartRequired||accepted.hasRestartSchedule) {
    await until(()=>socket.closed,'the original browser socket closing for restart',55_000);
    await until(()=>sockets.length>socketCount,'a newly opened browser socket',55_000);
    await connected();
  } else {
    // Hold well beyond the runtime's default short restart delay to prove the active revision separately from the acknowledgement.
    const quietUntil=Date.now()+12_000;
    while (!socket.closed&&Date.now()<quietUntil) await delay(180);
    if (socket.closed) await connected();
  }
  const installedRootIsActive=await until(async()=>{
    const mark=await fetch(markerUrl,{signal:AbortSignal.timeout(3_000)}).catch(()=>null);
    const loaded=Boolean(mark?.ok&&(await mark.text())===marker);
    return expectation==='published-defect'||loaded ? {loaded} : null;
  },'the current Control UI asset receipt');
  const current=(await rpc(page,'config.get')).payload;
  const actual=(await rpc(page,'system.info')).payload;
  assert.equal((await json(config)).gateway.controlUi.root,alternate);
  assert.equal(new URL(page.url()).pathname,'/settings/advanced');
  assert.equal(actual.pid,initialPid);
  assert.equal((await ownedGatewayPids())[0],initialPid);
  const nativeRestartReported=/restart mode: in-process restart .*win32/iu.test(await fs.readFile(gatewayLog,'utf8'));
  const activeRevisionMatched=current.appliedConfigHash===current.configRevisionHash;
  const sameTabReconnected=socket.closed&&sockets.length>socketCount;
  const applied=installedRootIsActive.loaded&&activeRevisionMatched&&sameTabReconnected;
  if (applied) await checkAsset();
  assert.deepEqual(errors,[]);
  assert.equal(accepted.ok,true,'The Settings header operation must have succeeded at the RPC boundary');
  if (expectation==='fixed-candidate') {
    assert.equal(accepted.restartRequired,true);
    assert.equal(accepted.hasRestartSchedule,true);
    assert.equal(nativeRestartReported,true);
    assert.equal(applied,true,'Same-tab restart must serve the canary with the saved revision active');
    await apply.waitFor({state:'hidden'});
  } else {
    assert.equal(accepted.restartRequired,false);
    assert.equal(accepted.hasRestartSchedule,false);
    assert.equal(applied,false);
    assert.equal(await apply.isVisible(),true);
  }
  proof={release:manifest.version,source:manifest.source,expectation,appHash,launcherHash,packagedWindowsLauncher:true,reloadMode:'off',
    displayedHeaderApplyAndClicked:true,headerNativeConfigApplySent:true,headerBaseHashAndSessionKeyVerified:true,headerAckOk:accepted.ok,
    headerAckError:accepted.error,restartRequiredInAck:accepted.restartRequired,restartScheduledInAck:accepted.hasRestartSchedule,
    savedSettingOnDisk:true,nativeRestartReported,originalSocketClosed:socket.closed,sameTabReconnected,nativePidPreserved:true,
    liveCanaryServed:installedRootIsActive.loaded,storedAndAppliedRevisionMatches:activeRevisionMatched,headerApplyStillOffered:await apply.isVisible(),
    applied,defectReproduced:accepted.ok&&!applied,browserErrors:0};
} catch (error) {
  process.exitCode=1;
  const log=await fs.readFile(gatewayLog,'utf8').catch(()=>'');
  console.error(redact('Installed Settings header Apply fixture failed at '+stage+'\n'+(error.stack??error)+'\n'+output+'\n'+log.slice(-6400)));
} finally {
  try {await browser?.close();} finally {
    if (launcherChild?.exitCode===null&&launcherChild?.signalCode===null) {
      const exited=once(launcherChild,'exit');
      launcherChild.kill();
      await exited;
    }
    if (junctionCreated) {
      const pids=await ownedGatewayPids();
      for (const pid of pids) {
        try {process.kill(pid);} catch(error) {if(error.code!=='ESRCH') throw error;}
      }
      await until(async()=>!(await ownedGatewayPids()).length,'the fixture-owned Gateway to exit',18_000);
      assert.ok((await fs.lstat(releaseLink)).isSymbolicLink());
      await fs.unlink(releaseLink);
    }
    assert.ok(path.dirname(root)===temp&&path.basename(root).startsWith('cc-installed-header-apply-'));
    await fs.rm(root,{recursive:true,force:true,maxRetries:3});
    console.log(JSON.stringify({...proof,success:!!proof,fixtureGatewayExited:true,fixtureProfileRemoved:true}));
  }
}
