import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { startServer, startChrome, waitFor } from "./verify-newness-sources-pwa.mjs";

// Use the two actual feeds, in an isolated profile, without dispatching a daily run.
const dir = process.argv[2];
const out = process.argv[3];
assert.ok(dir && out, "Expected input and evidence directories");
const data = {};
const results = {};
for (const mode of ["house", "land"]) {
  const file = mode === "house" ? "results.json" : "results-terrain.json";
  const raw = await fs.readFile(path.join(dir, file), "utf8");
  data["/" + file] = raw;
  results[mode] = JSON.parse(raw);
  assert.ok(results[mode].listings.length);
}
const { server, baseUrl } = await startServer(data);
let browser;
try {
  browser = await startChrome(baseUrl + "/__blank.html");
  const { page } = browser;
  await page.send("Page.addScriptToEvaluateOnNewDocument", { source: `
    const network = window.fetch.bind(window);
    window.fetch = (url, opts) => String(url).includes("veille-immo-actualisation.")
      ? Promise.resolve(Response.json({state:"current"})) : network(url,opts);
    window.open = url => { window.qaLink = url; return null; };
    window.qaErrors = [];
    window.addEventListener("error", event => window.qaErrors.push(event.message));
    window.addEventListener("unhandledrejection", event => window.qaErrors.push(String(event.reason)));
  ` });
  await page.send("Page.navigate", { url: baseUrl + "/index.html" });
  await waitFor(page,"({ok:navigator.serviceWorker.controller && performance.getEntriesByType('navigation')[0]?.type==='reload' && window.veilleImmoRenderedMarkerLayers?.length})",60000);
  const checks = [];
  for (const [mode,width] of [["house",1280],["land",1280],["house",390],["land",390],["house",1280]]) {
    const prices = mode === "house" ? [350000,250000] : [100000,75000];
    const items = results[mode].listings;
    await page.send("Emulation.setDeviceMetricsOverride",{width,height:920,deviceScaleFactor:1,mobile:width===390});
    await page.send("Emulation.setPageScaleFactor",{pageScaleFactor:1});
    await page.evaluate(`document.querySelector('[data-search-mode="${mode}"]').click()`);
    await waitFor(page,`({ok:window.veilleImmoRenderedMarkerLayers?.length===${items.length} && window.veilleImmoPriceFilterState?.totalCount===${items.length} && +document.querySelector('#priceFilterRange').max===${prices[0]}})`,30000);
    await page.evaluate("window.veilleImmoMap.invalidateSize({animate:false});window.scrollTo(0,0)");
    await new Promise(resolve=>setTimeout(resolve,700));
    const check = await page.evaluate(`(() => {
      const el = s => document.querySelector(s);
      const count = () => window.veilleImmoPriceFilterState.visibleCount;
      const initial = count();
      const price = el("#priceFilterInput");
      price.value = "${prices[1]}";
      price.dispatchEvent(new Event('change',{bubbles:true}));
      const reduced = count();
      const appliedPrice = window.veilleImmoPriceFilterState.maxPrice;
      el("#priceFilterReset").click();
      const reset = count();
      el("#optionFilterToggle").click();
      const all = count();
      el("#optionFilterToggle").click();
      el(".location-chip").click();
      const off = document.querySelectorAll(".location-chip.is-active").length;
      el("#locationSelectAll").click();
      const map = window.veilleImmoMap;
      el("#toggleAgencies").click();
      const agency = map.hasLayer(window.veilleImmoAgencyLayer) && window.veilleImmoAgencyLayer.getLayers().length;
      el("#toggleAgencies").click();
      const index = window.veilleImmoRenderedMarkerLayers.findIndex(m=>m._map && m.getElement()?.style.display!=="none");
      const marker = window.veilleImmoRenderedMarkerLayers[index];
      marker.openPopup();
      const popup = marker.getPopup().getElement();
      popup.querySelector(".external-link-button").click();
      const link = window.qaLink===window.veilleImmoRenderedMarkerListings[index].url;
      const routes = popup.querySelectorAll(".route-compact-toggle").length;
      marker.closePopup();
      return { mode:VeilleImmoPwa.searchMode(),width:innerWidth,version:VeilleImmoPwa.version,initial,reduced,appliedPrice,reset,all,agency,link,routes,off,
        restored:document.querySelectorAll(".location-chip.is-active").length,
        cards:document.querySelectorAll(".listing-card").length,markers:window.veilleImmoRenderedMarkerLayers.length,
        noOverflow:["#priceFilterPanel","#sourceFilterCount",".search-mode-switch",".location-filter-panel"].every(s=>el(s).getBoundingClientRect().right<=innerWidth+1),
        sources:window.veilleImmoPriceFilterState.sourceCounts,errors:window.qaErrors};
    })()`);
    console.log(JSON.stringify(check));
    assert.equal(check.mode,mode);
    assert.equal(check.width,width);
    assert.equal(check.version,"pwa-2026-12-18-01");
    assert.equal(check.initial,check.reset);
    assert.equal(check.appliedPrice,prices[1]);
    assert.ok(check.reduced<check.initial && check.reduced>0);
    assert.equal(check.all,items.length);
    assert.equal(check.cards,items.length);
    assert.equal(check.markers,items.length);
    assert.ok(check.link && check.routes===4 && check.agency>0 && check.off===67 && check.restored===68 && check.noOverflow);
    assert.deepEqual(check.errors,[]);
    checks.push(check);
    await page.evaluate("document.querySelector('#map').scrollIntoView({block:'center'});void window.veilleImmoMap.invalidateSize({animate:false})");
    await new Promise(resolve=>setTimeout(resolve,700));
    const shot = await page.send("Page.captureScreenshot",{format:"png"});
    await fs.writeFile(path.join(out,mode+"-"+width+"-map.png"),Buffer.from(shot.data,"base64"));
  }
  await fs.writeFile(path.join(out,"release-pwa.json"),JSON.stringify(checks,null,2));
} finally {
  if (browser) await browser.stop();
  server.close();
}
