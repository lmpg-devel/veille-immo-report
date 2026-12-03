import fs from 'node:fs/promises';
import assert from 'node:assert/strict';
import {startServer,startChrome,waitFor} from './verify-newness-sources-pwa.mjs';
const payload = JSON.parse(await fs.readFile(new URL('../results.json',import.meta.url),'utf8'));
const {server,baseUrl} = await startServer(JSON.stringify(payload));
const chrome = await startChrome(baseUrl + '/__blank.html');
try {
  await chrome.page.send('Page.addScriptToEvaluateOnNewDocument',{source:`
    Object.defineProperty(window,'__collectionState',{get:()=>sessionStorage.getItem('qa-state')||'pending',set:value=>sessionStorage.setItem('qa-state',value)});
    window.__collectionPosts=0;
    const realFetch=window.fetch.bind(window),realTimer=window.setTimeout;
    window.setTimeout=(fn,ms,...args)=>realTimer(fn,ms===15000?100:ms,...args);
    window.fetch=async function(url,options){
      if(String(url).includes('veille-immo-actualisation.')){
        if(options.method==='POST')window.__collectionPosts++;
        if(window.__collectionState==='offline')throw new Error('offline fixture');
        return Response.json({state:window.__collectionState,runId:123});
      }
      if(String(url).includes('/contents/progress.json?ref=veille-immo-progress'))return Response.json({runId:"123",property:"terrain",source:"Immovlan",done:17,total:68,updatedAt:new Date().toISOString()});
      if(String(url).includes('/veille-immo-progress/progress.json')){
        window.__cacheReads=(window.__cacheReads || 0)+1;
        const otherRun=window.__cacheReads>1;
        return Response.json({runId:otherRun?"122":"123",property:"terrain",source:"Immovlan",done:otherRun?62:3,total:68,updatedAt:otherRun?new Date().toISOString():"2026-09-01T00:00:00Z"});
      }
      const response=await realFetch(url,options);
      if(/results(?:-terrain)?\\.json/.test(String(url))&&window.__collectionState==='current'){
        await new Promise(resolve=>realTimer(resolve,500));
        const data=await response.json();data.generatedAt=new Date().toISOString();
        return new Response(JSON.stringify(data),{status:200,headers:{'Content-Type':'application/json'}});
      }
      return response;
    };
  `});
  await chrome.page.send('Page.navigate',{url:baseUrl+'/index.html'});
  const stage = async (label) => waitFor(chrome.page,`({ok:document.querySelector('.daily-refresh-message')?.innerText.includes(${JSON.stringify(label)})})`);
  await stage('en attente du démarrage');
  await chrome.page.evaluate("window.__collectionState='running'");
  await waitFor(chrome.page,"({ok:window.veilleImmoDailyRefreshState==='running' && document.querySelector('.location-chip') && window.veilleImmoRenderedMarkerLayers?.length})",60000);
  const initial=await chrome.page.evaluate(`(()=>{
    const banner=document.querySelector('#dailyRefreshStatus');
    const chip=document.querySelector('.location-chip');
    const before=chip.getAttribute('aria-pressed');chip.click();
    return {busy:banner.getAttribute('aria-busy'),text:banner.textContent,posts:window.__collectionPosts,communeClickable:before!==chip.getAttribute('aria-pressed'),cards:document.querySelectorAll('.listing-card').length};
  })()`);
  assert.equal(initial.busy,'true');assert.equal(initial.posts,1);assert.ok(initial.communeClickable);assert.ok(initial.cards>0);
  assert.match(initial.text,/Étape 2 sur 4/);
  assert.match(initial.text,/Dernier état reçu à/);
  await waitFor(chrome.page,"({ok:document.querySelector('.daily-refresh-work')?.innerText.includes('Terrains · Immovlan · 17 / 68 communes traitées')})");
  await waitFor(chrome.page,"({ok:window.__cacheReads>=2})");
  assert.match(await chrome.page.evaluate("document.querySelector('.daily-refresh-work').innerText"),/17 \/ 68/);
  await chrome.page.evaluate("window.__collectionState='publishing'");
  await stage('Étape 3 sur 4');
  await chrome.page.evaluate("window.__collectionState='failed'");
  await waitFor(chrome.page,"({ok:window.veilleImmoDailyRefreshState==='failed'})");
  assert.equal(await chrome.page.evaluate("document.querySelector('#dailyRefreshStatus button').hidden"),false);
  await chrome.page.evaluate("window.__collectionState='current';document.querySelector('#dailyRefreshStatus button').click()");
  await stage('Étape 4 sur 4');
  await waitFor(chrome.page,"({ok:window.veilleImmoDailyRefreshState==='current'})");
  assert.equal(await chrome.page.evaluate('window.__collectionPosts'),2);
  await chrome.page.evaluate("document.dispatchEvent(new Event('visibilitychange'))");
  assert.equal(await chrome.page.evaluate('window.__collectionPosts'),2);
  await chrome.page.send('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});
  const mobile=await chrome.page.evaluate(`(()=>{const b=document.querySelector('#dailyRefreshStatus').getBoundingClientRect();return {width:b.width,left:b.left,right:b.right,viewport:innerWidth};})()`);
  assert.ok(mobile.left>=0&&mobile.right<=mobile.viewport+1);
  const output = new URL('../outputs/2.1.6/',import.meta.url);
  await fs.mkdir(output,{recursive:true});
  const shot=await chrome.page.send('Page.captureScreenshot',{format:'png'});
  await fs.writeFile(new URL('daily-refresh-mobile.png',output),Buffer.from(shot.data,'base64'));
  const report={ok:true,fixture:true,initial,mobile,checks:['counter per source and property','stale cache and other run ignored','commune click during refresh','failure then retry','current date','same-day visibility does not redispatch','mobile layout']};
  await fs.writeFile(new URL('daily-refresh-browser-test.json',output),JSON.stringify(report,null,2));
  console.log(JSON.stringify(report,null,2));
} finally {await chrome.stop();server.close();}
